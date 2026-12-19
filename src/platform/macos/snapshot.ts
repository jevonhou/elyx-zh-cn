import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { AppIdentity, StagingBundleLayout } from '../../core/contracts/index.js';
import { hashFileSha256 } from '../../archive/asar.js';

const execFileAsync = promisify(execFile);

export interface SnapshotManifest {
  readonly schemaVersion: 1;
  readonly createdAt: string;
  readonly bundleId: string;
  readonly version: string;
  readonly build: string;
  readonly executableName: string;
  readonly executableSha256: string;
  readonly asarSha256: string;
  readonly headerSha256: string;
  readonly plistSha256: string;
  readonly signatureFiles: Readonly<Record<string, string>>;
}

function isSafeSingleFilename(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name !== '.' &&
    name !== '..' &&
    name === path.basename(name) &&
    !name.includes('/') &&
    !name.includes('\\')
  );
}

export async function copyTreeApfsAware(src: string, dst: string): Promise<void> {
  // Always dereference the root source path so a symlinked .app is copied as a real independent bundle
  const realSrc = fs.realpathSync(src);
  if (fs.lstatSync(realSrc).isSymbolicLink()) {
    throw new Error(`Refusing to copy unresolved symlink source: ${src}`);
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  try {
    await execFileAsync('cp', ['-c', '-R', realSrc, dst], { maxBuffer: 16 * 1024 * 1024 });
  } catch {
    fs.rmSync(dst, { recursive: true, force: true });
    await execFileAsync('cp', ['-R', realSrc, dst], { maxBuffer: 16 * 1024 * 1024 });
  }
  if (fs.lstatSync(dst).isSymbolicLink()) {
    fs.rmSync(dst, { recursive: true, force: true });
    throw new Error(`Copied staging target is a symlink, refusing non-independent copy: ${dst}`);
  }
  const srcStat = fs.statSync(realSrc);
  const dstStat = fs.statSync(dst);
  if (srcStat.dev === dstStat.dev && srcStat.ino === dstStat.ino) {
    throw new Error(`Copied staging target shares inode with source: ${dst}`);
  }
}

export function hashDirectoryFiles(rootDir: string): Record<string, string> {
  const result: Record<string, string> = {};
  if (!fs.existsSync(rootDir)) return result;
  if (fs.lstatSync(rootDir).isSymbolicLink()) {
    throw new Error(`Refusing symlink directory: ${rootDir}`);
  }

  function walk(curr: string, prefix: string): void {
    const entries = fs.readdirSync(curr, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const full = path.join(curr, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        throw new Error(`Refusing symlink inside hashed directory: ${full}`);
      }
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        result[rel] = hashFileSha256(full);
      } else {
        throw new Error(`Refusing unsupported entry inside hashed directory: ${full}`);
      }
    }
  }

  walk(rootDir, '');
  return result;
}

export function verifyMacOsSnapshot(snapshotDir: string): { readonly ok: boolean; readonly detail: string } {
  const manifestPath = path.join(snapshotDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    return { ok: false, detail: `Snapshot manifest missing: ${manifestPath}` };
  }
  let manifest: SnapshotManifest;
  try {
    const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, detail: 'Snapshot manifest is not a JSON object' };
    }
    manifest = raw as SnapshotManifest;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, detail: `Snapshot manifest JSON parse failed: ${msg}` };
  }

  if (!isSafeSingleFilename(manifest.executableName)) {
    return { ok: false, detail: `Snapshot manifest has invalid executableName: ${String(manifest.executableName)}` };
  }
  if (
    !manifest.signatureFiles ||
    typeof manifest.signatureFiles !== 'object' ||
    Array.isArray(manifest.signatureFiles)
  ) {
    return { ok: false, detail: 'Snapshot manifest signatureFiles is invalid' };
  }

  const snapAsar = path.join(snapshotDir, 'app.asar');
  const snapExec = path.join(snapshotDir, manifest.executableName);
  const snapPlist = path.join(snapshotDir, 'Info.plist');
  const snapSigDir = path.join(snapshotDir, '_CodeSignature');

  if (!fs.existsSync(snapAsar) || hashFileSha256(snapAsar) !== manifest.asarSha256) {
    return { ok: false, detail: 'Snapshot app.asar missing or SHA-256 mismatch' };
  }
  if (!fs.existsSync(snapExec) || hashFileSha256(snapExec) !== manifest.executableSha256) {
    return { ok: false, detail: 'Snapshot main executable missing or SHA-256 mismatch' };
  }
  if (!fs.existsSync(snapPlist) || hashFileSha256(snapPlist) !== manifest.plistSha256) {
    return { ok: false, detail: 'Snapshot Info.plist missing or SHA-256 mismatch' };
  }
  const sigEntries = Object.entries(manifest.signatureFiles);
  if (sigEntries.length === 0 || !fs.existsSync(snapSigDir)) {
    return { ok: false, detail: 'Snapshot _CodeSignature directory missing or empty' };
  }
  let actualSigHashes: Record<string, string>;
  try {
    actualSigHashes = hashDirectoryFiles(snapSigDir);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, detail: `Snapshot _CodeSignature verification failed: ${msg}` };
  }
  if (Object.keys(actualSigHashes).length !== sigEntries.length) {
    return { ok: false, detail: 'Snapshot _CodeSignature file count mismatch' };
  }
  for (const [rel, expectedHash] of sigEntries) {
    if (typeof expectedHash !== 'string' || actualSigHashes[rel] !== expectedHash) {
      return { ok: false, detail: `Snapshot _CodeSignature/${rel} hash mismatch` };
    }
  }
  return { ok: true, detail: 'Snapshot verified' };
}

export async function createMacOsSnapshot(identity: AppIdentity, snapshotDir: string): Promise<void> {
  const manifestPath = path.join(snapshotDir, 'manifest.json');
  if (fs.existsSync(manifestPath)) {
    const check = verifyMacOsSnapshot(snapshotDir);
    if (!check.ok) {
      throw new Error(`Existing snapshot is corrupted (${check.detail}); refusing reuse`);
    }
    const existing = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as SnapshotManifest;
    if (
      existing.asarSha256 === identity.asarSha256 &&
      existing.executableSha256 === identity.executableSha256 &&
      existing.plistSha256 === identity.plistSha256
    ) {
      return;
    }
    throw new Error(`Snapshot directory holds a different build identity: ${snapshotDir}`);
  }

  const tmpSnapDir = `${snapshotDir}.tmp-${process.pid}-${Date.now()}`;
  fs.rmSync(tmpSnapDir, { recursive: true, force: true });
  fs.mkdirSync(tmpSnapDir, { recursive: true });

  try {
    const executableName = path.basename(identity.executablePath);
    const plistSrc = path.join(identity.appPath, 'Contents', 'Info.plist');
    const sigSrc = path.join(identity.appPath, 'Contents', '_CodeSignature');
    if (!fs.existsSync(sigSrc)) {
      throw new Error(`Source bundle is missing _CodeSignature: ${sigSrc}`);
    }

    const sourceSigHashes = hashDirectoryFiles(sigSrc);
    if (Object.keys(sourceSigHashes).length === 0) {
      throw new Error(`Source _CodeSignature directory is empty: ${sigSrc}`);
    }

    const dstAsar = path.join(tmpSnapDir, 'app.asar');
    const dstExec = path.join(tmpSnapDir, executableName);
    const dstPlist = path.join(tmpSnapDir, 'Info.plist');
    const dstSig = path.join(tmpSnapDir, '_CodeSignature');

    await copyTreeApfsAware(identity.asarPath, dstAsar);
    fs.copyFileSync(identity.executablePath, dstExec);
    fs.chmodSync(dstExec, fs.statSync(identity.executablePath).mode);
    fs.copyFileSync(plistSrc, dstPlist);
    await copyTreeApfsAware(sigSrc, dstSig);

    const copiedAsarHash = hashFileSha256(dstAsar);
    const copiedExecHash = hashFileSha256(dstExec);
    const copiedPlistHash = hashFileSha256(dstPlist);
    if (
      copiedAsarHash !== identity.asarSha256 ||
      copiedExecHash !== identity.executableSha256 ||
      copiedPlistHash !== identity.plistSha256
    ) {
      throw new Error('Copied snapshot hashes do not match verified source identity');
    }

    const signatureFiles = hashDirectoryFiles(dstSig);
    const srcSigEntries = Object.entries(sourceSigHashes);
    if (Object.keys(signatureFiles).length !== srcSigEntries.length) {
      throw new Error('Copied _CodeSignature file count does not match source');
    }
    for (const [rel, expectedHash] of srcSigEntries) {
      if (signatureFiles[rel] !== expectedHash) {
        throw new Error(`Copied _CodeSignature/${rel} hash does not match source`);
      }
    }

    const manifest: SnapshotManifest = {
      schemaVersion: 1,
      createdAt: new Date().toISOString(),
      bundleId: identity.bundleId,
      version: identity.version,
      build: identity.build,
      executableName,
      executableSha256: copiedExecHash,
      asarSha256: copiedAsarHash,
      headerSha256: identity.headerSha256,
      plistSha256: copiedPlistHash,
      signatureFiles,
    };
    fs.writeFileSync(path.join(tmpSnapDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

    const verifyCopied = verifyMacOsSnapshot(tmpSnapDir);
    if (!verifyCopied.ok) {
      throw new Error(`Newly created snapshot failed verification: ${verifyCopied.detail}`);
    }

    fs.mkdirSync(path.dirname(snapshotDir), { recursive: true });
    fs.renameSync(tmpSnapDir, snapshotDir);
  } catch (err) {
    fs.rmSync(tmpSnapDir, { recursive: true, force: true });
    throw err;
  }
}

function assertContainedNonSymlinkPath(
  rootRealDir: string,
  targetPath: string,
  kind: 'file' | 'dir',
): void {
  const rel = path.relative(rootRealDir, targetPath);
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Staging path escapes staging root: ${targetPath}`);
  }
  const segments = rel.split(path.sep);
  let curr = rootRealDir;
  for (let i = 0; i < segments.length; i++) {
    curr = path.join(curr, segments[i]!);
    const isLast = i === segments.length - 1;
    let st: fs.Stats | null = null;
    try {
      st = fs.lstatSync(curr);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        if (!isLast) {
          throw new Error(`Expected staging bundle directory missing: ${curr}`);
        }
        return;
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing internal symlink inside staging bundle: ${curr}`);
    }
    if (!isLast && !st.isDirectory()) {
      throw new Error(`Expected directory inside staging bundle: ${curr}`);
    }
    if (isLast && kind === 'file' && st.isDirectory()) {
      throw new Error(`Expected file inside staging bundle, found directory: ${curr}`);
    }
    if (isLast && kind === 'dir' && !st.isDirectory()) {
      throw new Error(`Expected directory inside staging bundle, found file: ${curr}`);
    }
    const realCurr = fs.realpathSync(curr);
    const realRel = path.relative(rootRealDir, realCurr);
    if (realRel === '..' || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) {
      throw new Error(`Resolved staging path escapes staging root: ${curr} -> ${realCurr}`);
    }
  }
}

export async function restoreMacOsSnapshotIntoStaging(
  targetAppPath: string,
  snapshotDir: string,
  stagingDir: string,
  txId: string,
): Promise<StagingBundleLayout> {
  const snapCheck = verifyMacOsSnapshot(snapshotDir);
  if (!snapCheck.ok) {
    throw new Error(`Snapshot integrity verification failed: ${snapCheck.detail}`);
  }
  const stagingAppPath = path.join(stagingDir, `${txId}.app`);
  fs.rmSync(stagingAppPath, { recursive: true, force: true });
  try {
    await copyTreeApfsAware(targetAppPath, stagingAppPath);

    const manifest = JSON.parse(
      fs.readFileSync(path.join(snapshotDir, 'manifest.json'), 'utf8'),
    ) as SnapshotManifest;
    if (!isSafeSingleFilename(manifest.executableName)) {
      throw new Error(`Invalid executable name in snapshot manifest: ${String(manifest.executableName)}`);
    }

    const stagingRealRoot = fs.realpathSync(stagingAppPath);
    const snapAsar = path.join(snapshotDir, 'app.asar');
    const snapExec = path.join(snapshotDir, manifest.executableName);
    const snapPlist = path.join(snapshotDir, 'Info.plist');
    const snapSig = path.join(snapshotDir, '_CodeSignature');

    const dstAsar = path.join(stagingRealRoot, 'Contents', 'Resources', 'app.asar');
    const dstExec = path.join(stagingRealRoot, 'Contents', 'MacOS', manifest.executableName);
    const dstPlist = path.join(stagingRealRoot, 'Contents', 'Info.plist');
    const dstSig = path.join(stagingRealRoot, 'Contents', '_CodeSignature');

    assertContainedNonSymlinkPath(stagingRealRoot, dstAsar, 'file');
    assertContainedNonSymlinkPath(stagingRealRoot, dstExec, 'file');
    assertContainedNonSymlinkPath(stagingRealRoot, dstPlist, 'file');
    assertContainedNonSymlinkPath(stagingRealRoot, dstSig, 'dir');

    // Unlink before COPYFILE_EXCL so neither internal symlinks nor external hardlinks can redirect writes
    fs.rmSync(dstAsar, { force: true });
    fs.copyFileSync(snapAsar, dstAsar, fs.constants.COPYFILE_EXCL);

    fs.rmSync(dstExec, { force: true });
    fs.copyFileSync(snapExec, dstExec, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(dstExec, fs.statSync(snapExec).mode);

    fs.rmSync(dstPlist, { force: true });
    fs.copyFileSync(snapPlist, dstPlist, fs.constants.COPYFILE_EXCL);

    fs.rmSync(dstSig, { recursive: true, force: true });
    await copyTreeApfsAware(snapSig, dstSig);

    return { stagingAppPath, asarPath: path.join(stagingAppPath, 'Contents', 'Resources', 'app.asar') };
  } catch (err) {
    fs.rmSync(stagingAppPath, { recursive: true, force: true });
    throw err;
  }
}
