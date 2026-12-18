import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

interface LockOwnerRecord {
  readonly pid: number;
  readonly token: string;
  readonly startedAt: string;
}

const INIT_GRACE_MS = 3000;

function writeOwnerAtomic(lockDir: string, record: LockOwnerRecord): void {
  const ownerPath = path.join(lockDir, 'owner.json');
  const tmpPath = path.join(lockDir, `.owner-${process.pid}-${randomUUID().slice(0, 8)}.tmp`);
  const fd = fs.openSync(tmpPath, 'w');
  try {
    fs.writeFileSync(fd, JSON.stringify(record, null, 2), 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, ownerPath);
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

export function acquireDirectoryLock(stateDir: string): () => void {
  fs.mkdirSync(stateDir, { recursive: true });
  const lockDir = path.join(stateDir, 'lock.dir');
  const reclaimDir = path.join(stateDir, 'lock.reclaim');
  const ownerPath = path.join(lockDir, 'owner.json');
  const token = randomUUID();
  const record: LockOwnerRecord = {
    pid: process.pid,
    token,
    startedAt: new Date().toISOString(),
  };

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.mkdirSync(lockDir);
      try {
        writeOwnerAtomic(lockDir, record);
      } catch (writeErr) {
        fs.rmSync(lockDir, { recursive: true, force: true });
        throw writeErr;
      }

      return () => {
        if (!fs.existsSync(ownerPath)) return;
        try {
          const current = JSON.parse(fs.readFileSync(ownerPath, 'utf8')) as Partial<LockOwnerRecord>;
          if (current.token === token) {
            fs.rmSync(lockDir, { recursive: true, force: true });
          }
        } catch {
          // Never delete a lock whose ownership cannot be verified
        }
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;

      // Serialize stale-lock inspection & reclamation under a dedicated reclaim mutex
      let gotReclaim = false;
      try {
        fs.mkdirSync(reclaimDir);
        gotReclaim = true;
      } catch (reclaimErr) {
        if ((reclaimErr as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new Error(`Another elyx-zh operation is currently acquiring or reclaiming lock at ${lockDir}`);
        }
        throw reclaimErr;
      }

      try {
        if (!fs.existsSync(lockDir)) {
          continue; // Holder released cleanly before we entered reclaim
        }
        if (!fs.existsSync(ownerPath)) {
          const ageMs = Date.now() - fs.statSync(lockDir).mtimeMs;
          if (ageMs < INIT_GRACE_MS) {
            throw new Error(`Another elyx-zh operation is initializing lock at ${lockDir}`);
          }
          throw new Error(`Incomplete lock directory at ${lockDir}; inspect before retrying`);
        }

        let existing: Partial<LockOwnerRecord>;
        try {
          existing = JSON.parse(fs.readFileSync(ownerPath, 'utf8')) as Partial<LockOwnerRecord>;
        } catch {
          throw new Error(`Corrupted lock metadata at ${ownerPath}; inspect before retrying`);
        }
        if (typeof existing.pid !== 'number' || typeof existing.token !== 'string') {
          throw new Error(`Invalid lock metadata at ${ownerPath}; inspect before retrying`);
        }

        if (isProcessAlive(existing.pid)) {
          throw new Error(`Another elyx-zh operation is currently running (pid=${existing.pid})`);
        }

        // Re-verify owner token inside the serialized reclaim mutex right before removal
        const confirm = JSON.parse(fs.readFileSync(ownerPath, 'utf8')) as Partial<LockOwnerRecord>;
        if (confirm.token !== existing.token) {
          throw new Error(`Lock ownership changed during reclaim at ${lockDir}`);
        }
        fs.rmSync(lockDir, { recursive: true, force: true });
      } finally {
        if (gotReclaim) {
          fs.rmSync(reclaimDir, { recursive: true, force: true });
        }
      }
    }
  }

  throw new Error(`Failed to acquire exclusive lock at ${lockDir}`);
}
