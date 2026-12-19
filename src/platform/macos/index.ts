import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  AppIdentity,
  DestinationCheckResult,
  ManagedInstallRef,
  PlatformAdapter,
  RestoreTargetCheckResult,
  StagingBundleLayout,
} from '../../core/contracts/index.js';
import { AsarArchiveReader, hashFileSha256 } from '../../archive/asar.js';
import {
  detectBinaryArch,
  readInfoPlist,
  resignOuterBundlePreservingEntitlements,
  syncPlistAsarIntegrity,
  verifyOfficialBundleSignature,
  verifyPatchedBundleSignature,
} from './signature.js';
import {
  copyTreeApfsAware,
  createMacOsSnapshot,
  restoreMacOsSnapshotIntoStaging,
  verifyMacOsSnapshot,
} from './snapshot.js';

const execFileAsync = promisify(execFile);

function lstatIfExists(targetPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

function isSymlinkPath(targetPath: string): boolean {
  return lstatIfExists(targetPath)?.isSymbolicLink() ?? false;
}

function findDanglingAncestorSymlink(targetPath: string): string | null {
  const resolved = path.resolve(targetPath);
  let curr = path.dirname(resolved);
  while (true) {
    const st = lstatIfExists(curr);
    if (st?.isSymbolicLink() && !fs.existsSync(curr)) {
      return curr;
    }
    const parent = path.dirname(curr);
    if (parent === curr) break;
    curr = parent;
  }
  return null;
}

function isSafeSingleFilename(name: string): boolean {
  return (
    name.length > 0 &&
    name !== '.' &&
    name !== '..' &&
    name === path.basename(name) &&
    !name.includes('/') &&
    !name.includes('\\')
  );
}

function canonicalizePath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  if (fs.existsSync(resolved)) {
    return fs.realpathSync(resolved);
  }
  const missingParts: string[] = [];
  let curr = resolved;
  while (!fs.existsSync(curr)) {
    const parent = path.dirname(curr);
    if (parent === curr) break;
    missingParts.unshift(path.basename(curr));
    curr = parent;
  }
  const realBase = fs.existsSync(curr) ? fs.realpathSync(curr) : curr;
  return path.join(realBase, ...missingParts);
}

function sameFileIdentity(pathA: string, pathB: string): boolean {
  const canonA = canonicalizePath(pathA);
  const canonB = canonicalizePath(pathB);
  if (canonA === canonB) return true;
  if (fs.existsSync(canonA) && fs.existsSync(canonB)) {
    const statA = fs.statSync(canonA);
    const statB = fs.statSync(canonB);
    return statA.dev === statB.dev && statA.ino === statB.ino;
  }
  return canonA.toLowerCase() === canonB.toLowerCase();
}

function isSubpath(parentPath: string, childPath: string): boolean {
  const rel = path.relative(parentPath, childPath);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function isAncestorOrDescendant(pathA: string, pathB: string): boolean {
  const a = canonicalizePath(pathA).toLowerCase();
  const b = canonicalizePath(pathB).toLowerCase();
  return isSubpath(a, b) || isSubpath(b, a);
}

const MACOS_PATH_MAX_BYTES = 1023; // macOS PATH_MAX is 1024 including trailing NUL byte
const MACOS_NAME_MAX_BYTES = 255; // macOS APFS NAME_MAX
const MACOS_BUNDLE_SUBPATH_RESERVE_BYTES = 160; // covers /Contents/Resources/app.asar, _CodeSignature & Electron unpacked modules (115B+)
const MACOS_MAX_BUNDLE_ROOT_BYTES = MACOS_PATH_MAX_BYTES - MACOS_BUNDLE_SUBPATH_RESERVE_BYTES;

function validateMacOsBundlePathLength(candidatePath: string): string | null {
  if (candidatePath.includes('\0')) {
    return 'Destination path contains invalid NUL byte';
  }
  if (candidatePath.split(path.sep).some((seg) => Buffer.byteLength(seg, 'utf8') > MACOS_NAME_MAX_BYTES)) {
    return 'Destination path or filename component exceeds macOS filesystem length limit';
  }
  const rootBytes = Buffer.byteLength(candidatePath, 'utf8');
  const asarBytes = Buffer.byteLength(path.join(candidatePath, 'Contents', 'Resources', 'app.asar'), 'utf8');
  if (rootBytes > MACOS_MAX_BUNDLE_ROOT_BYTES || asarBytes > MACOS_PATH_MAX_BYTES) {
    return 'Destination path or filename component exceeds macOS filesystem length limit';
  }
  return null;
}

export class MacOsPlatformAdapter implements PlatformAdapter {
  readonly os = 'darwin' as const;

  async inspect(appPath: string): Promise<AppIdentity> {
    const resolvedApp = canonicalizePath(appPath);
    if (!fs.existsSync(resolvedApp)) {
      throw new Error(`Application bundle not found: ${resolvedApp}`);
    }
    const asarPath = path.join(resolvedApp, 'Contents', 'Resources', 'app.asar');
    if (!fs.existsSync(asarPath)) {
      throw new Error(`app.asar not found inside bundle: ${asarPath}`);
    }
    const plistPath = path.join(resolvedApp, 'Contents', 'Info.plist');
    const plist = await readInfoPlist(resolvedApp);
    const executableName = plist.CFBundleExecutable ?? 'Elyx';
    if (!isSafeSingleFilename(executableName)) {
      throw new Error(`Invalid CFBundleExecutable in Info.plist: ${executableName}`);
    }
    const executablePath = path.join(resolvedApp, 'Contents', 'MacOS', executableName);
    if (!fs.existsSync(executablePath)) {
      throw new Error(`Main executable not found inside bundle: ${executablePath}`);
    }

    const reader = new AsarArchiveReader(asarPath);
    const plistIntegrityHash = plist.ElectronAsarIntegrity?.['Resources/app.asar']?.hash;
    const arch = await detectBinaryArch(executablePath);

    return {
      bundleId: plist.CFBundleIdentifier ?? 'unknown',
      version: plist.CFBundleShortVersionString ?? 'unknown',
      build: plist.CFBundleVersion ?? 'unknown',
      os: 'darwin',
      arch,
      appPath: resolvedApp,
      asarPath,
      executablePath,
      executableSha256: hashFileSha256(executablePath),
      plistSha256: hashFileSha256(plistPath),
      asarSha256: hashFileSha256(asarPath),
      headerSha256: reader.headerSha256,
      ...(plistIntegrityHash ? { plistIntegrityHash } : {}),
    };
  }

  async readBundleId(appPath: string): Promise<string | null> {
    try {
      const plist = await readInfoPlist(canonicalizePath(appPath));
      return typeof plist.CFBundleIdentifier === 'string' && plist.CFBundleIdentifier.length > 0
        ? plist.CFBundleIdentifier
        : null;
    } catch {
      return null;
    }
  }

  async isAppRunning(appPath: string): Promise<boolean> {
    const bundleContentsPrefix = `${canonicalizePath(appPath)}/Contents/`;
    const { stdout } = await execFileAsync('ps', ['-ax', '-o', 'command='], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    return stdout
      .split(/\r?\n/)
      .some((line) => line.trimStart().startsWith(bundleContentsPrefix));
  }

  async verifyOfficialSignature(appPath: string) {
    return verifyOfficialBundleSignature(appPath);
  }

  async verifyPatchedBundle(appPath: string) {
    return verifyPatchedBundleSignature(appPath);
  }

  async validateDestinationPath(
    sourceAppPath: string,
    destinationAppPath: string,
    managed: ManagedInstallRef | null,
  ): Promise<DestinationCheckResult> {
    const rawLengthError = destinationAppPath.includes('\0')
      ? 'Destination path contains invalid NUL byte'
      : null;
    if (rawLengthError) {
      return { ok: false, existingManaged: false, reason: rawLengthError };
    }
    const lexicalDst = path.resolve(destinationAppPath);
    const lexicalLengthError = validateMacOsBundlePathLength(lexicalDst);
    if (lexicalLengthError) {
      return { ok: false, existingManaged: false, reason: lexicalLengthError };
    }
    const danglingAncestor = findDanglingAncestorSymlink(lexicalDst);
    if (danglingAncestor) {
      return {
        ok: false,
        existingManaged: false,
        reason: `Refusing destination under dangling symlink parent: ${danglingAncestor}`,
      };
    }
    if (isSymlinkPath(lexicalDst)) {
      return {
        ok: false,
        existingManaged: false,
        reason: `Refusing symlink destination path: ${lexicalDst}`,
      };
    }

    const canonDst = canonicalizePath(destinationAppPath);
    const canonLengthError = validateMacOsBundlePathLength(canonDst);
    if (canonLengthError) {
      return { ok: false, existingManaged: false, reason: canonLengthError };
    }
    if (isSymlinkPath(canonDst)) {
      return {
        ok: false,
        existingManaged: false,
        reason: `Refusing symlink destination path: ${canonDst}`,
      };
    }
    if (!canonDst.endsWith('.app')) {
      return {
        ok: false,
        existingManaged: false,
        reason: `Destination path must be a macOS .app bundle path: ${canonDst}`,
      };
    }
    if (isAncestorOrDescendant('/Applications/Elyx.app', canonDst)) {
      return {
        ok: false,
        existingManaged: false,
        reason: 'Copy mode refuses to target or overlap official /Applications/Elyx.app',
      };
    }
    if (isAncestorOrDescendant(sourceAppPath, canonDst)) {
      return {
        ok: false,
        existingManaged: false,
        reason: `Destination path cannot overlap with source app path (${sourceAppPath})`,
      };
    }

    if (!fs.existsSync(canonDst)) {
      return { ok: true, existingManaged: false, canonicalDestination: canonDst };
    }

    if (!managed || !sameFileIdentity(canonDst, managed.destinationAppPath)) {
      return {
        ok: false,
        existingManaged: false,
        reason: `Refusing to overwrite existing unmanaged path: ${canonDst}`,
      };
    }

    const asarPath = path.join(canonDst, 'Contents', 'Resources', 'app.asar');
    if (!fs.existsSync(asarPath)) {
      return {
        ok: false,
        existingManaged: false,
        reason: `Existing managed path no longer looks like a valid Elyx bundle: ${canonDst}`,
      };
    }
    // Verify persistent cryptographic identity of the existing managed copy
    const actualAsarHash = hashFileSha256(asarPath);
    if (actualAsarHash !== managed.patchedAsarSha256) {
      return {
        ok: false,
        existingManaged: false,
        reason: `Existing destination ASAR (${actualAsarHash.slice(0, 12)}) does not match managed copy (${managed.patchedAsarSha256.slice(0, 12)}); refusing overwrite`,
      };
    }

    return { ok: true, existingManaged: true, canonicalDestination: canonDst };
  }

  async validateRestoreTarget(
    requestedTargetPath: string | undefined,
    managed: ManagedInstallRef,
  ): Promise<RestoreTargetCheckResult> {
    const rawTarget = path.resolve(requestedTargetPath ?? managed.destinationAppPath);
    const danglingAncestor = findDanglingAncestorSymlink(rawTarget);
    if (danglingAncestor) {
      return { ok: false, reason: `Refusing restore target under dangling symlink parent: ${danglingAncestor}` };
    }
    if (isSymlinkPath(rawTarget)) {
      return { ok: false, reason: `Refusing symlink restore target: ${rawTarget}` };
    }
    const target = canonicalizePath(rawTarget);
    if (isSymlinkPath(target)) {
      return { ok: false, reason: `Refusing symlink restore target: ${target}` };
    }
    if (isAncestorOrDescendant('/Applications/Elyx.app', target)) {
      return { ok: false, reason: 'Refusing to restore into or under official /Applications/Elyx.app' };
    }
    if (isAncestorOrDescendant(managed.sourceAppPath, target)) {
      return { ok: false, reason: 'Refusing to restore into original source application path' };
    }
    if (target !== path.resolve(managed.destinationAppPath) && !sameFileIdentity(target, managed.destinationAppPath)) {
      return {
        ok: false,
        reason: `Target path "${target}" does not match managed copy "${managed.destinationAppPath}"`,
      };
    }
    if (!fs.existsSync(target)) {
      return { ok: false, reason: `Managed copy does not exist on disk: ${target}` };
    }
    const asarPath = path.join(target, 'Contents', 'Resources', 'app.asar');
    if (!fs.existsSync(asarPath)) {
      return { ok: false, reason: `Target is not a valid Elyx bundle: ${target}` };
    }
    const actualAsarHash = hashFileSha256(asarPath);
    if (actualAsarHash !== managed.patchedAsarSha256) {
      return {
        ok: false,
        reason: `Target ASAR (${actualAsarHash.slice(0, 12)}) does not match recorded managed copy (${managed.patchedAsarSha256.slice(0, 12)}); refusing restore`,
      };
    }
    return { ok: true, canonicalDestination: target };
  }

  async validateRecoveryDestination(
    destinationAppPath: string,
    sourceAppPath: string,
  ): Promise<{ readonly ok: boolean; readonly reason?: string }> {
    const rawDst = path.resolve(destinationAppPath);
    const danglingAncestor = findDanglingAncestorSymlink(rawDst);
    if (danglingAncestor) {
      return { ok: false, reason: `Refusing recovery destination under dangling symlink parent: ${danglingAncestor}` };
    }
    if (isSymlinkPath(rawDst)) {
      return { ok: false, reason: `Refusing symlink recovery destination: ${rawDst}` };
    }
    const canonDst = canonicalizePath(rawDst);
    if (isSymlinkPath(canonDst)) {
      return { ok: false, reason: `Refusing symlink recovery destination: ${canonDst}` };
    }
    if (!canonDst.endsWith('.app')) {
      return { ok: false, reason: `Recovery destination must end with .app: ${canonDst}` };
    }
    if (isAncestorOrDescendant('/Applications/Elyx.app', canonDst)) {
      return { ok: false, reason: `Refusing recovery destination overlapping /Applications/Elyx.app: ${canonDst}` };
    }
    if (isAncestorOrDescendant(sourceAppPath, canonDst)) {
      return { ok: false, reason: `Refusing recovery destination overlapping source app: ${canonDst}` };
    }
    return { ok: true };
  }

  async verifySnapshot(snapshotDir: string) {
    return verifyMacOsSnapshot(snapshotDir);
  }

  async createSnapshot(identity: AppIdentity, snapshotDir: string): Promise<void> {
    await createMacOsSnapshot(identity, snapshotDir);
  }

  async createStagingCopy(
    sourceAppPath: string,
    stagingDir: string,
    txId: string,
  ): Promise<StagingBundleLayout> {
    const realSrc = fs.realpathSync(sourceAppPath);
    const stagingAppPath = path.join(stagingDir, `${txId}.app`);
    fs.rmSync(stagingAppPath, { recursive: true, force: true });
    try {
      await copyTreeApfsAware(realSrc, stagingAppPath);
      const srcAsar = path.join(realSrc, 'Contents', 'Resources', 'app.asar');
      const stgAsar = path.join(stagingAppPath, 'Contents', 'Resources', 'app.asar');
      if (fs.existsSync(srcAsar) && fs.existsSync(stgAsar)) {
        const s1 = fs.statSync(srcAsar);
        const s2 = fs.statSync(stgAsar);
        if (s1.dev === s2.dev && s1.ino === s2.ino) {
          throw new Error('Staged app.asar shares inode with source app.asar');
        }
      }
      return { stagingAppPath, asarPath: stgAsar };
    } catch (err) {
      fs.rmSync(stagingAppPath, { recursive: true, force: true });
      throw err;
    }
  }

  async restoreSnapshotIntoStaging(
    targetAppPath: string,
    snapshotDir: string,
    stagingDir: string,
    txId: string,
  ): Promise<StagingBundleLayout> {
    return restoreMacOsSnapshotIntoStaging(targetAppPath, snapshotDir, stagingDir, txId);
  }

  async syncIntegrity(layout: StagingBundleLayout, newHeaderSha256: string): Promise<void> {
    await syncPlistAsarIntegrity(layout, newHeaderSha256);
  }

  async finalizeSignature(layout: StagingBundleLayout): Promise<void> {
    await resignOuterBundlePreservingEntitlements(layout);
  }

  async movePath(fromPath: string, toPath: string): Promise<void> {
    fs.mkdirSync(path.dirname(toPath), { recursive: true });
    fs.renameSync(fromPath, toPath);
  }

  async removePath(targetPath: string): Promise<void> {
    fs.rmSync(targetPath, { recursive: true, force: true });
  }

  pathExists(targetPath: string): boolean {
    return lstatIfExists(targetPath) !== null;
  }
}
