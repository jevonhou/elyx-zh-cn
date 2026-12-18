import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ManagedInstallRef, PlatformAdapter } from '../core/contracts/index.js';
import { acquireDirectoryLock } from './lock.js';

export type TransactionPhase =
  | 'INITIAL'
  | 'PREFLIGHT_PASSED'
  | 'SNAPSHOT_VERIFIED'
  | 'STAGING_READY'
  | 'PATCHED'
  | 'ARCHIVE_VERIFIED'
  | 'INTEGRITY_UPDATED'
  | 'SIGNED'
  | 'VERIFIED'
  | 'COMMITTING'
  | 'COMMITTED'
  | 'FAILED'
  | 'RECOVERY_REQUIRED'
  | 'ROLLED_BACK';

const ALLOWED_TRANSITIONS: Readonly<Record<TransactionPhase, readonly TransactionPhase[]>> = {
  INITIAL: ['PREFLIGHT_PASSED', 'STAGING_READY', 'FAILED', 'ROLLED_BACK'],
  PREFLIGHT_PASSED: ['SNAPSHOT_VERIFIED', 'STAGING_READY', 'FAILED', 'ROLLED_BACK'],
  SNAPSHOT_VERIFIED: ['STAGING_READY', 'PATCHED', 'FAILED', 'ROLLED_BACK'],
  STAGING_READY: ['SNAPSHOT_VERIFIED', 'PATCHED', 'VERIFIED', 'FAILED', 'ROLLED_BACK'],
  PATCHED: ['ARCHIVE_VERIFIED', 'FAILED', 'ROLLED_BACK'],
  ARCHIVE_VERIFIED: ['INTEGRITY_UPDATED', 'FAILED', 'ROLLED_BACK'],
  INTEGRITY_UPDATED: ['SIGNED', 'FAILED', 'ROLLED_BACK'],
  SIGNED: ['VERIFIED', 'FAILED', 'ROLLED_BACK'],
  VERIFIED: ['COMMITTING', 'FAILED', 'ROLLED_BACK'],
  COMMITTING: ['COMMITTED', 'ROLLED_BACK', 'RECOVERY_REQUIRED'],
  COMMITTED: [],
  FAILED: ['ROLLED_BACK', 'RECOVERY_REQUIRED'],
  RECOVERY_REQUIRED: ['ROLLED_BACK', 'COMMITTED'],
  ROLLED_BACK: [],
};

export interface TransactionRecord {
  readonly id: string;
  readonly kind: 'apply' | 'restore';
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly phase: TransactionPhase;
  readonly mode: 'copy';
  readonly sourceAppPath: string;
  readonly destinationAppPath: string;
  readonly snapshotDir: string;
  readonly stagingName: string;
  readonly backupName?: string;
  readonly locale: string;
  readonly profileId: string;
  readonly sourceAsarSha256: string;
  readonly previousDestinationAsarSha256?: string;
  readonly expectedFinalAsarSha256?: string;
  readonly nextManagedState?: ManagedInstallState | null;
  readonly error?: string;
}

export interface ManagedInstallState extends ManagedInstallRef {
  readonly schemaVersion: 1;
  readonly lastTransactionId: string;
  readonly locale: string;
  readonly profileId: string;
  readonly appliedAt: string;
}

const VALID_TX_ID = /^tx-\d+-\d+-[a-f0-9]{8}$/;

function atomicWriteJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  const fd = fs.openSync(tmpPath, 'w');
  try {
    fs.writeFileSync(fd, JSON.stringify(data, null, 2), 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, filePath);
}

function assertContainedPath(rootDir: string, candidatePath: string): string {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(candidatePath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Path escapes trusted root "${resolvedRoot}": ${candidatePath}`);
  }
  return resolvedTarget;
}

export function getPrivateDataRoot(): string {
  if (process.env.ELYX_ZH_HOME) {
    return path.resolve(process.env.ELYX_ZH_HOME);
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'ElyxZh');
  }
  return path.join(os.homedir(), '.elyx-zh');
}

export class TransactionManager {
  readonly rootDir: string;
  readonly stateDir: string;
  readonly snapshotsDir: string;
  readonly transactionsDir: string;
  readonly indexesDir: string;
  readonly reportsDir: string;
  readonly stagingDir: string;
  readonly backupsDir: string;

  constructor(rootDir = getPrivateDataRoot()) {
    this.rootDir = rootDir;
    this.stateDir = path.join(rootDir, 'state');
    this.snapshotsDir = path.join(rootDir, 'snapshots');
    this.transactionsDir = path.join(rootDir, 'transactions');
    this.indexesDir = path.join(rootDir, 'indexes');
    this.reportsDir = path.join(rootDir, 'reports');
    this.stagingDir = path.join(rootDir, 'staging');
    this.backupsDir = path.join(rootDir, 'backups');
  }

  ensureDirs(): void {
    for (const dir of [
      this.stateDir,
      this.snapshotsDir,
      this.transactionsDir,
      this.indexesDir,
      this.reportsDir,
      this.stagingDir,
      this.backupsDir,
    ]) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  acquireLock(): () => void {
    this.ensureDirs();
    return acquireDirectoryLock(this.stateDir);
  }

  stagingPathFor(txId: string): string {
    if (!VALID_TX_ID.test(txId)) {
      throw new Error(`Invalid transaction id format: ${txId}`);
    }
    return assertContainedPath(this.stagingDir, path.join(this.stagingDir, `${txId}.app`));
  }

  snapshotPathFor(
    version: string,
    asarSha256: string,
    executableSha256: string,
    plistSha256: string,
  ): string {
    const safeVersion = version.trim();
    if (!safeVersion || !/^[A-Za-z0-9._-]+$/.test(safeVersion) || safeVersion === '.' || safeVersion === '..') {
      throw new Error(`Invalid version string for snapshot directory: ${version}`);
    }
    const composite = createHash('sha256')
      .update(`${asarSha256}:${executableSha256}:${plistSha256}`)
      .digest('hex')
      .slice(0, 16);
    return assertContainedPath(this.snapshotsDir, path.join(this.snapshotsDir, `${safeVersion}-${composite}`));
  }

  listIncompleteTransactionIds(): readonly string[] {
    if (!fs.existsSync(this.transactionsDir)) return [];
    const incomplete: string[] = [];
    for (const file of fs.readdirSync(this.transactionsDir).filter((f) => f.endsWith('.json')).sort()) {
      const id = file.slice(0, -'.json'.length);
      if (!VALID_TX_ID.test(id)) continue;
      const tx = this.readTransaction(id);
      if (tx && tx.phase !== 'COMMITTED' && tx.phase !== 'ROLLED_BACK') {
        incomplete.push(id);
      }
    }
    return incomplete;
  }

  createTransaction(input: {
    readonly kind: 'apply' | 'restore';
    readonly sourceAppPath: string;
    readonly destinationAppPath: string;
    readonly snapshotDir: string;
    readonly locale: string;
    readonly profileId: string;
    readonly sourceAsarSha256: string;
  }): TransactionRecord {
    this.ensureDirs();
    const id = `tx-${Date.now()}-${process.pid}-${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    const record: TransactionRecord = {
      id,
      kind: input.kind,
      startedAt: now,
      updatedAt: now,
      phase: 'INITIAL',
      mode: 'copy',
      sourceAppPath: input.sourceAppPath,
      destinationAppPath: input.destinationAppPath,
      snapshotDir: input.snapshotDir,
      stagingName: `${id}.app`,
      locale: input.locale,
      profileId: input.profileId,
      sourceAsarSha256: input.sourceAsarSha256,
    };
    this.writeTransaction(record);
    return record;
  }

  readTransaction(txId: string): TransactionRecord | null {
    if (!VALID_TX_ID.test(txId)) return null;
    const filePath = path.join(this.transactionsDir, `${txId}.json`);
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as TransactionRecord;
  }

  updatePhase(
    record: TransactionRecord,
    phase: TransactionPhase,
    extras?: {
      readonly error?: string;
      readonly backupName?: string;
      readonly snapshotDir?: string;
      readonly sourceAsarSha256?: string;
      readonly previousDestinationAsarSha256?: string;
      readonly expectedFinalAsarSha256?: string;
      readonly nextManagedState?: ManagedInstallState | null;
    },
  ): TransactionRecord {
    const latest = this.readTransaction(record.id) ?? record;
    const allowed = ALLOWED_TRANSITIONS[latest.phase];
    if (!allowed.includes(phase)) {
      throw new Error(`Illegal transaction transition for ${latest.id}: ${latest.phase} -> ${phase}`);
    }
    const next: TransactionRecord = {
      ...latest,
      phase,
      updatedAt: new Date().toISOString(),
      ...(extras?.backupName !== undefined ? { backupName: extras.backupName } : {}),
      ...(extras?.snapshotDir !== undefined ? { snapshotDir: extras.snapshotDir } : {}),
      ...(extras?.sourceAsarSha256 !== undefined ? { sourceAsarSha256: extras.sourceAsarSha256 } : {}),
      ...(extras?.previousDestinationAsarSha256 !== undefined
        ? { previousDestinationAsarSha256: extras.previousDestinationAsarSha256 }
        : {}),
      ...(extras?.expectedFinalAsarSha256 !== undefined
        ? { expectedFinalAsarSha256: extras.expectedFinalAsarSha256 }
        : {}),
      ...(extras?.nextManagedState !== undefined ? { nextManagedState: extras.nextManagedState } : {}),
      ...(extras?.error !== undefined ? { error: extras.error } : {}),
    };
    this.writeTransaction(next);
    return next;
  }

  private writeTransaction(record: TransactionRecord): void {
    const filePath = path.join(this.transactionsDir, `${record.id}.json`);
    atomicWriteJson(filePath, record);
  }

  async commitBundleSwap(options: {
    readonly tx: TransactionRecord;
    readonly platform: PlatformAdapter;
    readonly stagingAppPath: string;
    readonly allowReplaceExisting: boolean;
    readonly previousDestinationAsarSha256?: string;
    readonly expectedFinalAsarSha256: string;
    readonly nextManagedState: ManagedInstallState | null;
    readonly preSwapCheck?: () => Promise<void>;
  }): Promise<TransactionRecord> {
    const {
      platform,
      stagingAppPath,
      nextManagedState,
      allowReplaceExisting,
      previousDestinationAsarSha256,
      expectedFinalAsarSha256,
      preSwapCheck,
    } = options;
    const dst = options.tx.destinationAppPath;

    // Run final destination identity check BEFORE entering COMMITTING so slow hash checks never leave a spurious COMMITTING record on interrupt
    if (preSwapCheck) {
      await preSwapCheck();
    }

    const replacing = platform.pathExists(dst);
    if (replacing && !allowReplaceExisting) {
      throw new Error(`Refusing commit: unexpected existing path appeared at destination "${dst}"`);
    }

    const previousManagedState = this.loadManagedState();
    const backupName = replacing ? `${options.tx.id}.prev.app` : undefined;
    const backupPath = backupName
      ? assertContainedPath(this.backupsDir, path.join(this.backupsDir, backupName))
      : undefined;

    let tx = this.updatePhase(options.tx, 'COMMITTING', {
      ...(backupName ? { backupName } : {}),
      ...(replacing && previousDestinationAsarSha256 ? { previousDestinationAsarSha256 } : {}),
      expectedFinalAsarSha256,
      nextManagedState,
    });

    let movedExistingToBackup = false;
    let movedStagingToDst = false;
    let mutatedManagedState = false;

    try {
      if (replacing && backupPath) {
        await platform.movePath(dst, backupPath);
        movedExistingToBackup = true;
      }

      await platform.movePath(stagingAppPath, dst);
      movedStagingToDst = true;

      if (nextManagedState !== null) {
        this.saveManagedState(nextManagedState);
      } else {
        this.clearManagedState();
      }
      mutatedManagedState = true;

      tx = this.updatePhase(tx, 'COMMITTED');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      let rollbackOk = true;

      try {
        if (mutatedManagedState) {
          if (previousManagedState !== null) {
            this.saveManagedState(previousManagedState);
          } else {
            this.clearManagedState();
          }
        }
        if (movedStagingToDst && platform.pathExists(dst)) {
          await platform.removePath(dst);
        }
        if (movedExistingToBackup && backupPath && platform.pathExists(backupPath)) {
          await platform.movePath(backupPath, dst);
        }
        if (platform.pathExists(stagingAppPath)) {
          await platform.removePath(stagingAppPath);
        }
      } catch {
        rollbackOk = false;
      }

      this.updatePhase(tx, rollbackOk ? 'ROLLED_BACK' : 'RECOVERY_REQUIRED', { error: msg });
      throw err;
    }

    if (backupPath && platform.pathExists(backupPath)) {
      try {
        await platform.removePath(backupPath);
      } catch {
        // Non-fatal after durable COMMITTED state
      }
    }

    return tx;
  }

  async abortBeforeCommit(
    txId: string,
    platform: PlatformAdapter,
    error: string,
  ): Promise<TransactionRecord | null> {
    const latest = this.readTransaction(txId);
    if (!latest) return null;
    if (
      latest.phase === 'COMMITTING' ||
      latest.phase === 'COMMITTED' ||
      latest.phase === 'ROLLED_BACK' ||
      latest.phase === 'RECOVERY_REQUIRED'
    ) {
      return latest;
    }

    let failedTx = latest;
    if (ALLOWED_TRANSITIONS[latest.phase].includes('FAILED')) {
      failedTx = this.updatePhase(latest, 'FAILED', { error });
    }
    const safeStaging = this.stagingPathFor(latest.id);
    let cleanedOk = true;
    if (platform.pathExists(safeStaging)) {
      try {
        await platform.removePath(safeStaging);
      } catch {
        cleanedOk = false;
      }
    }
    const targetPhase: TransactionPhase = cleanedOk ? 'ROLLED_BACK' : 'RECOVERY_REQUIRED';
    if (ALLOWED_TRANSITIONS[failedTx.phase].includes(targetPhase)) {
      return this.updatePhase(failedTx, targetPhase, { error });
    }
    return failedTx;
  }

  saveManagedState(state: ManagedInstallState): void {
    this.ensureDirs();
    atomicWriteJson(path.join(this.stateDir, 'managed.json'), state);
  }

  loadManagedState(): ManagedInstallState | null {
    const filePath = path.join(this.stateDir, 'managed.json');
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as ManagedInstallState;
  }

  clearManagedState(): void {
    fs.rmSync(path.join(this.stateDir, 'managed.json'), { force: true });
  }

  async recoverIncomplete(platform: PlatformAdapter): Promise<readonly string[]> {
    this.ensureDirs();
    const logs: string[] = [];
    const files = fs.readdirSync(this.transactionsDir).filter((f) => f.endsWith('.json')).sort();

    for (const file of files) {
      const expectedId = file.slice(0, -'.json'.length);
      if (!VALID_TX_ID.test(expectedId)) {
        logs.push(`Skipped unrecognized transaction file: ${file}`);
        continue;
      }
      const tx = this.readTransaction(expectedId);
      if (!tx || tx.id !== expectedId) {
        logs.push(`Skipped mismatched transaction record: ${file}`);
        continue;
      }
      if (tx.stagingName !== `${tx.id}.app`) {
        logs.push(`Skipped transaction ${tx.id}: unexpected stagingName "${tx.stagingName}"`);
        continue;
      }
      if (tx.backupName !== undefined && tx.backupName !== `${tx.id}.prev.app`) {
        logs.push(`Skipped transaction ${tx.id}: unexpected backupName "${tx.backupName}"`);
        continue;
      }
      if (tx.phase === 'COMMITTED' || tx.phase === 'ROLLED_BACK') {
        continue;
      }

      const safeStaging = this.stagingPathFor(tx.id);
      const safeBackup = tx.backupName
        ? assertContainedPath(this.backupsDir, path.join(this.backupsDir, `${tx.id}.prev.app`))
        : undefined;

      if (tx.phase === 'COMMITTING' || tx.phase === 'RECOVERY_REQUIRED') {
        const dstGuard = await platform.validateRecoveryDestination(
          tx.destinationAppPath,
          tx.sourceAppPath,
        );
        if (!dstGuard.ok) {
          logs.push(`Refused unsafe recovery destination for ${tx.id}: ${dstGuard.reason ?? tx.destinationAppPath}`);
          continue;
        }

        const stagingExists = platform.pathExists(safeStaging);
        const dstExists = platform.pathExists(tx.destinationAppPath);
        const backupExists = Boolean(safeBackup && platform.pathExists(safeBackup));

        // Case 1: Staging was moved out AND destination holds the exact expected final ASAR -> roll forward
        if (!stagingExists && dstExists && tx.expectedFinalAsarSha256) {
          let liveAsar: string | null = null;
          try {
            const live = await platform.inspect(tx.destinationAppPath);
            liveAsar = live.asarSha256;
          } catch {
            // Ambiguous / unreadable destination -> keep RECOVERY_REQUIRED, NEVER falsely mark ROLLED_BACK!
            if (tx.phase !== 'RECOVERY_REQUIRED' && ALLOWED_TRANSITIONS[tx.phase].includes('RECOVERY_REQUIRED')) {
              this.updatePhase(tx, 'RECOVERY_REQUIRED', { error: 'Destination unreadable during recovery' });
            }
            logs.push(`Preserved RECOVERY_REQUIRED for ${tx.id}: destination could not be inspected`);
            continue;
          }

          if (liveAsar === tx.expectedFinalAsarSha256) {
            const currentManaged = this.loadManagedState();
            const isStaleRelativeToManaged =
              currentManaged !== null &&
              currentManaged.lastTransactionId !== tx.id &&
              currentManaged.appliedAt > tx.startedAt;

            if (!isStaleRelativeToManaged && tx.nextManagedState !== undefined) {
              if (tx.nextManagedState !== null) {
                this.saveManagedState(tx.nextManagedState);
              } else {
                this.clearManagedState();
              }
            }
            if (backupExists && safeBackup) {
              await platform.removePath(safeBackup);
            }
            this.updatePhase(tx, 'COMMITTED');
            logs.push(`Rolled forward committed transaction ${tx.id}`);
            continue;
          }
        }

        // Case 2: Destination missing and backup exists -> roll back backup to destination
        if (!dstExists && backupExists && safeBackup) {
          await platform.movePath(safeBackup, tx.destinationAppPath);
          if (stagingExists) await platform.removePath(safeStaging);
          this.updatePhase(tx, 'ROLLED_BACK', { error: tx.error ?? 'Recovered backup to destination' });
          logs.push(`Restored interrupted backup to ${tx.destinationAppPath} and marked ${tx.id} ROLLED_BACK`);
          continue;
        }

        // Case 3: Backup still exists AND destination is occupied by an unknown/different bundle -> keep RECOVERY_REQUIRED!
        if (dstExists && backupExists) {
          if (tx.phase !== 'RECOVERY_REQUIRED' && ALLOWED_TRANSITIONS[tx.phase].includes('RECOVERY_REQUIRED')) {
            this.updatePhase(tx, 'RECOVERY_REQUIRED', {
              error: 'Destination occupied while backup still exists; manual resolution required',
            });
          }
          logs.push(`Preserved RECOVERY_REQUIRED for ${tx.id}: destination occupied while backup exists`);
          continue;
        }

        // Case 4a: Fresh creation (no backup planned), destination still absent, staging still intact -> swap never happened
        if (stagingExists && !backupExists && !dstExists && tx.backupName === undefined) {
          await platform.removePath(safeStaging);
          this.updatePhase(tx, 'ROLLED_BACK', { error: tx.error ?? 'Cleaned staging before swap' });
          logs.push(`Cleaned unswapped staging for ${tx.id} and marked ROLLED_BACK`);
          continue;
        }

        // Case 4b: Replacement tx crashed before moving dst->backup OR after restoring backup->dst before removing staging;
        // verify destination cryptographically still holds the pre-swap managed ASAR before cleaning staging.
        if (
          stagingExists &&
          !backupExists &&
          dstExists &&
          tx.backupName !== undefined &&
          tx.previousDestinationAsarSha256
        ) {
          let liveAsar: string | null = null;
          try {
            const live = await platform.inspect(tx.destinationAppPath);
            liveAsar = live.asarSha256;
          } catch {
            liveAsar = null;
          }
          if (liveAsar === tx.previousDestinationAsarSha256) {
            await platform.removePath(safeStaging);
            this.updatePhase(tx, 'ROLLED_BACK', {
              error: tx.error ?? 'Verified pre-swap destination intact and cleaned staging',
            });
            logs.push(`Verified pre-swap destination for ${tx.id}, cleaned staging, and marked ROLLED_BACK`);
            continue;
          }
        }

        // Any other ambiguous state -> preserve RECOVERY_REQUIRED
        if (tx.phase !== 'RECOVERY_REQUIRED' && ALLOWED_TRANSITIONS[tx.phase].includes('RECOVERY_REQUIRED')) {
          this.updatePhase(tx, 'RECOVERY_REQUIRED', { error: 'Ambiguous disk state during recovery' });
        }
        logs.push(`Preserved RECOVERY_REQUIRED for ${tx.id}: ambiguous disk state`);
        continue;
      }

      if (platform.pathExists(safeStaging)) {
        await platform.removePath(safeStaging);
        logs.push(`Removed staging bundle: ${safeStaging}`);
      }

      if (ALLOWED_TRANSITIONS[tx.phase].includes('ROLLED_BACK')) {
        this.updatePhase(tx, 'ROLLED_BACK', {
          error: tx.error ?? 'Recovered incomplete transaction',
        });
        logs.push(`Marked transaction ${tx.id} (was ${tx.phase}) as ROLLED_BACK`);
      }
    }

    return logs;
  }
}
