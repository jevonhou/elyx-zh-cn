import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AsarArchiveReader, hashFileSha256, rebuildAsarArchive } from '../../src/archive/asar.js';
import { MacOsPlatformAdapter } from '../../src/platform/macos/index.js';
import {
  createMacOsSnapshot,
  restoreMacOsSnapshotIntoStaging,
  verifyMacOsSnapshot,
} from '../../src/platform/macos/snapshot.js';
import { TransactionManager } from '../../src/transaction/coordinator.js';

function createSyntheticAsar(targetPath: string): void {
  const fileA = Buffer.from("export const label = 'File';\n", 'utf8');
  const fileB = Buffer.from('', 'utf8');
  const fileC = Buffer.from('#!/bin/sh\necho ok\n', 'utf8');

  const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
  const header = {
    files: {
      'src': {
        files: {
          'menu.ts': {
            size: fileA.length,
            offset: '0',
            integrity: { algorithm: 'SHA256', hash: sha(fileA), blockSize: 4194304, blocks: [sha(fileA)] },
          },
          'empty.txt': {
            size: 0,
            offset: String(fileA.length),
            integrity: { algorithm: 'SHA256', hash: sha(fileB), blockSize: 4194304, blocks: [sha(fileB)] },
          },
        },
      },
      'bin': {
        files: {
          'tool.sh': {
            size: fileC.length,
            offset: String(fileA.length),
            executable: true,
            integrity: { algorithm: 'SHA256', hash: sha(fileC), blockSize: 4194304, blocks: [sha(fileC)] },
          },
        },
      },
      'native': {
        files: {
          'signed.node': {
            size: 99999,
            unpacked: true,
            integrity: {
              algorithm: 'SHA256',
              hash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              blockSize: 4194304,
              blocks: ['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'],
            },
          },
        },
      },
    },
  };

  const jsonBuf = Buffer.from(JSON.stringify(header), 'utf8');
  const padLen = (4 - (jsonBuf.length % 4)) % 4;
  const padded = Buffer.concat([jsonBuf, Buffer.alloc(padLen)]);
  const hdr = Buffer.alloc(16);
  hdr.writeUInt32LE(4, 0);
  hdr.writeUInt32LE(8 + padded.length, 4);
  hdr.writeUInt32LE(4 + padded.length, 8);
  hdr.writeUInt32LE(jsonBuf.length, 12);

  fs.writeFileSync(targetPath, Buffer.concat([hdr, padded, fileA, fileB, fileC]));
}

test('rebuildAsarArchive verifies full archive, preserves unpacked files, and supports consecutive rebuilds', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'elyx-zh-asar-test-'));
  try {
    const srcAsar = path.join(dir, 'orig.asar');
    const dstAsar = path.join(dir, 'rebuilt.asar');
    createSyntheticAsar(srcAsar);
    // Create actual on-disk unpacked file beside ASAR to ensure it stays untouched
    const unpackedFile = path.join(dir, 'rebuilt.asar.unpacked', 'native', 'signed.node');
    fs.mkdirSync(path.dirname(unpackedFile), { recursive: true });
    fs.writeFileSync(unpackedFile, 'ORIGINAL_SIGNED_NATIVE_BYTES');

    const origReader = new AsarArchiveReader(srcAsar);
    const patchedBuf1 = Buffer.from("export const label = '文件（第一轮）';\n", 'utf8');
    const res1 = rebuildAsarArchive(srcAsar, dstAsar, new Map([['src/menu.ts', patchedBuf1]]));

    assert.notEqual(res1.newHeaderSha256, origReader.headerSha256);
    assert.deepEqual(res1.modifiedFiles, ['src/menu.ts']);
    assert.equal(res1.totalUnpackedFiles, 1);

    // Consecutive rebuild to the exact same path with different size (tests @electron/asar cache invalidation)
    const patchedBuf2 = Buffer.from("export const label = '文件（第二轮更长内容验证）';\n", 'utf8');
    const res2 = rebuildAsarArchive(dstAsar, dstAsar, new Map([['src/menu.ts', patchedBuf2]]));
    assert.notEqual(res2.newHeaderSha256, res1.newHeaderSha256);

    const newReader = new AsarArchiveReader(dstAsar);
    assert.equal(newReader.readFileUtf8('src/menu.ts'), patchedBuf2.toString('utf8'));
    assert.equal(newReader.readFileUtf8('bin/tool.sh'), '#!/bin/sh\necho ok\n');
    assert.equal(newReader.readFileBuffer('src/empty.txt').length, 0);
    assert.equal(newReader.getRecord('bin/tool.sh')?.executable, true);
    assert.equal(newReader.getRecord('native/signed.node')?.unpacked, true);
    assert.equal(newReader.getRecord('native/signed.node')?.size, 99999);
    assert.equal(fs.readFileSync(unpackedFile, 'utf8'), 'ORIGINAL_SIGNED_NATIVE_BYTES');

    assert.throws(
      () => rebuildAsarArchive(srcAsar, dstAsar, new Map([['native/signed.node', Buffer.from('bad')]])),
      /protected unpacked resource/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('TransactionManager enforces exclusive lock, valid transitions, and isolated recover', async () => {
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'elyx-zh-tx-a-'));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'elyx-zh-tx-b-'));
  try {
    const txA = new TransactionManager(dirA);
    const txB = new TransactionManager(dirB);
    const platform = new MacOsPlatformAdapter();

    // Exclusive lock blocks concurrent acquisition
    const release = txA.acquireLock();
    assert.throws(() => txA.acquireLock(), /currently running/);
    release();

    // Illegal transition from COMMITTED -> FAILED must throw
    const rec = txA.createTransaction({
      kind: 'apply',
      sourceAppPath: '/Applications/Elyx.app',
      destinationAppPath: path.join(dirA, 'Elyx-zh.app'),
      snapshotDir: path.join(dirA, 'snapshots', 's1'),
      locale: 'zh-CN',
      profileId: 'macos-arm64-1.0.1',
      sourceAsarSha256: '0'.repeat(64),
    });
    const stagingPathA = path.join(txA.stagingDir, rec.stagingName);
    fs.mkdirSync(stagingPathA, { recursive: true });
    txA.updatePhase(rec, 'PREFLIGHT_PASSED');

    // Copying a tx file into dirB must NOT delete dirA's staging directory!
    txB.ensureDirs();
    fs.copyFileSync(
      path.join(txA.transactionsDir, `${rec.id}.json`),
      path.join(txB.transactionsDir, `${rec.id}.json`),
    );
    await txB.recoverIncomplete(platform);
    assert.equal(fs.existsSync(stagingPathA), true);

    // Recovering in dirA cleans up dirA's own staging directory
    const logsA = await txA.recoverIncomplete(platform);
    assert.ok(logsA.length >= 2);
    assert.equal(fs.existsSync(stagingPathA), false);

    // Illegal state transition (ROLLED_BACK -> FAILED and COMMITTED -> FAILED) MUST throw
    const rolledBack = txA.readTransaction(rec.id)!;
    assert.equal(rolledBack.phase, 'ROLLED_BACK');
    assert.throws(() => txA.updatePhase(rolledBack, 'FAILED'), /Illegal transaction transition/);
    const commitRec = txA.createTransaction({
      kind: 'apply',
      sourceAppPath: '/Applications/Elyx.app',
      destinationAppPath: path.join(dirA, 'Committed.app'),
      snapshotDir: path.join(dirA, 'snapshots', 's2'),
      locale: 'zh-CN',
      profileId: 'macos-arm64-1.0.1',
      sourceAsarSha256: '0'.repeat(64),
    });
    let ct = txA.updatePhase(commitRec, 'STAGING_READY');
    ct = txA.updatePhase(ct, 'VERIFIED');
    ct = txA.updatePhase(ct, 'COMMITTING');
    ct = txA.updatePhase(ct, 'COMMITTED');
    assert.throws(() => txA.updatePhase(ct, 'FAILED'), /Illegal transaction transition/);
  } finally {
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test('MacOsPlatformAdapter refuses unmanaged existing folders, source overlaps, and official restore targets', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'elyx-zh-path-guard-'));
  try {
    const platform = new MacOsPlatformAdapter();
    const userFolder = path.join(dir, 'MyProject.app');
    fs.mkdirSync(userFolder, { recursive: true });
    fs.writeFileSync(path.join(userFolder, 'project.elyx'), 'screen = frame {}');

    // Unmanaged existing folder MUST be rejected even if ending in .app
    const check1 = await platform.validateDestinationPath('/Applications/Elyx.app', userFolder, null);
    assert.equal(check1.ok, false);
    assert.equal(fs.existsSync(path.join(userFolder, 'project.elyx')), true);

    // Non-.app path rejected
    const check2 = await platform.validateDestinationPath('/Applications/Elyx.app', path.join(dir, 'plain'), null);
    assert.equal(check2.ok, false);

    // Official app and its subpaths rejected
    const check3 = await platform.validateDestinationPath('/Applications/Elyx.app', '/Applications/Elyx.app', null);
    assert.equal(check3.ok, false);
    const check3b = await platform.validateDestinationPath(
      path.join(dir, 'OtherSource.app'),
      '/Applications/Elyx.app/Contents/Sub.app',
      null,
    );
    assert.equal(check3b.ok, false);
    // Double-dot-prefixed directory name inside official app must also be rejected!
    const check3c = await platform.validateDestinationPath(
      path.join(dir, 'OtherSource.app'),
      '/Applications/Elyx.app/..sub.app',
      null,
    );
    assert.equal(check3c.ok, false);

    // P0-03: Symlinked source bundle must copy as an independent real bundle (distinct inode)
    const realSrcBundle = path.join(dir, 'RealSource.app');
    fs.mkdirSync(path.join(realSrcBundle, 'Contents', 'Resources'), { recursive: true });
    fs.writeFileSync(path.join(realSrcBundle, 'Contents', 'Resources', 'app.asar'), 'ORIGINAL_ASAR');
    const symSrcBundle = path.join(dir, 'SymSource.app');
    fs.symlinkSync(realSrcBundle, symSrcBundle);
    const stagingDir = path.join(dir, 'staging');
    const stgLayout = await platform.createStagingCopy(symSrcBundle, stagingDir, 'tx-1-1-abcdef01');
    assert.equal(fs.lstatSync(stgLayout.stagingAppPath).isSymbolicLink(), false);
    assert.notEqual(
      fs.statSync(stgLayout.asarPath).ino,
      fs.statSync(path.join(realSrcBundle, 'Contents', 'Resources', 'app.asar')).ino,
    );

    // Symlink destination (both live AND dangling symlinks) rejected across all 3 path validators
    const realDir = path.join(dir, 'RealOther.app');
    const symDst = path.join(dir, 'LinkDst.app');
    fs.mkdirSync(realDir, { recursive: true });
    fs.symlinkSync(realDir, symDst);
    assert.equal((await platform.validateDestinationPath('/Applications/Elyx.app', symDst, null)).ok, false);

    const danglingDst = path.join(dir, 'DanglingDst.app');
    fs.symlinkSync(path.join(dir, 'DoesNotExistTarget.app'), danglingDst);
    assert.equal(fs.existsSync(danglingDst), false);
    assert.equal(platform.pathExists(danglingDst), true);
    assert.equal((await platform.validateDestinationPath('/Applications/Elyx.app', danglingDst, null)).ok, false);
    assert.equal((await platform.validateRecoveryDestination(danglingDst, '/Applications/Elyx.app')).ok, false);

    // Restore rejects official / source / mismatched / ASAR-tampered / symlink (including dangling) targets
    const managed = {
      sourceAppPath: path.join(dir, 'Source.app'),
      destinationAppPath: path.join(dir, 'ManagedCopy.app'),
      snapshotDir: path.join(dir, 'snap'),
      sourceVersion: '1.0.1',
      sourceAsarSha256: '0'.repeat(64),
      patchedAsarSha256: '1'.repeat(64),
    };
    fs.mkdirSync(managed.sourceAppPath, { recursive: true });
    const managedAsar = path.join(managed.destinationAppPath, 'Contents', 'Resources', 'app.asar');
    fs.mkdirSync(path.dirname(managedAsar), { recursive: true });
    fs.writeFileSync(managedAsar, 'DIFFERENT_APP_BYTES');

    assert.equal((await platform.validateRestoreTarget(managed.sourceAppPath, managed)).ok, false);
    assert.equal((await platform.validateRestoreTarget('/Applications/Elyx.app', managed)).ok, false);
    assert.equal((await platform.validateRestoreTarget(danglingDst, { ...managed, destinationAppPath: danglingDst })).ok, false);
    // Different ASAR bytes -> persistent identity mismatch MUST be rejected!
    assert.equal((await platform.validateRestoreTarget(undefined, managed)).ok, false);
    // Matching patched ASAR hash -> accepted
    const matchingHash = createHash('sha256').update('DIFFERENT_APP_BYTES').digest('hex');
    assert.equal(
      (await platform.validateRestoreTarget(undefined, { ...managed, patchedAsarSha256: matchingHash })).ok,
      true,
    );

    // Dangling ancestor symlink rejected upfront
    const danglingParent = path.join(dir, 'DanglingParent');
    fs.symlinkSync(path.join(dir, 'MissingDir'), danglingParent);
    assert.equal(
      (await platform.validateDestinationPath('/Applications/Elyx.app', path.join(danglingParent, 'Child.app'), null))
        .ok,
      false,
    );

    // isAppRunning handles regex metacharacters in bundle path safely without throwing or false-matching
    assert.equal(await platform.isAppRunning(path.join(dir, 'Elyx (zh)+[1].app')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('restoreMacOsSnapshotIntoStaging blocks internal symlinks and protects external files', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'elyx-zh-restore-sym-'));
  try {
    // 1. Build a clean synthetic source bundle and snapshot it
    const origApp = path.join(dir, 'Orig.app');
    const origRes = path.join(origApp, 'Contents', 'Resources');
    const origMac = path.join(origApp, 'Contents', 'MacOS');
    const origSig = path.join(origApp, 'Contents', '_CodeSignature');
    fs.mkdirSync(origRes, { recursive: true });
    fs.mkdirSync(origMac, { recursive: true });
    fs.mkdirSync(origSig, { recursive: true });
    const origAsar = path.join(origRes, 'app.asar');
    createSyntheticAsar(origAsar);
    const origExec = path.join(origMac, 'Elyx');
    const origPlist = path.join(origApp, 'Contents', 'Info.plist');
    fs.writeFileSync(origExec, 'ORIG_EXEC_BYTES');
    fs.chmodSync(origExec, 0o755);
    fs.writeFileSync(origPlist, '<plist>orig</plist>');
    fs.writeFileSync(path.join(origSig, 'CodeResources'), 'ORIG_SIG');

    const reader = new AsarArchiveReader(origAsar);
    const snapDir = path.join(dir, 'snapshot');
    await createMacOsSnapshot(
      {
        bundleId: 'design.elyx.app',
        version: '1.0.1',
        build: '1.0.1',
        os: 'darwin',
        arch: 'arm64',
        appPath: origApp,
        asarPath: origAsar,
        executablePath: origExec,
        executableSha256: hashFileSha256(origExec),
        plistSha256: hashFileSha256(origPlist),
        asarSha256: hashFileSha256(origAsar),
        headerSha256: reader.headerSha256,
        plistIntegrityHash: reader.headerSha256,
      },
      snapDir,
    );

    // 2. External victim directory simulating protected /Applications/Elyx.app/Contents/MacOS
    const victimDir = path.join(dir, 'VictimMacOS');
    fs.mkdirSync(victimDir, { recursive: true });
    const victimExec = path.join(victimDir, 'Elyx');
    fs.writeFileSync(victimExec, 'PROTECTED_OFFICIAL_BINARY');
    fs.chmodSync(victimExec, 0o600);

    // Case A: Tampered managed copy whose Contents/MacOS is a symlink pointing to victimDir
    const tamperedDirApp = path.join(dir, 'TamperedDir.app');
    fs.mkdirSync(path.join(tamperedDirApp, 'Contents', 'Resources'), { recursive: true });
    fs.mkdirSync(path.join(tamperedDirApp, 'Contents', '_CodeSignature'), { recursive: true });
    fs.copyFileSync(origAsar, path.join(tamperedDirApp, 'Contents', 'Resources', 'app.asar'));
    fs.writeFileSync(path.join(tamperedDirApp, 'Contents', 'Info.plist'), '<plist>patched</plist>');
    fs.symlinkSync(victimDir, path.join(tamperedDirApp, 'Contents', 'MacOS'));

    const stagingDir = path.join(dir, 'staging');
    await assert.rejects(
      () => restoreMacOsSnapshotIntoStaging(tamperedDirApp, snapDir, stagingDir, 'tx-sym-dir'),
      /internal symlink/,
    );
    assert.equal(fs.readFileSync(victimExec, 'utf8'), 'PROTECTED_OFFICIAL_BINARY');
    assert.equal(fs.statSync(victimExec).mode & 0o777, 0o600);
    assert.equal(fs.existsSync(path.join(stagingDir, 'tx-sym-dir.app')), false);

    // Case B: Tampered managed copy whose Contents/Resources/app.asar itself is a symlink
    const victimAsar = path.join(dir, 'victim.asar');
    fs.writeFileSync(victimAsar, 'PROTECTED_ASAR');
    const tamperedFileApp = path.join(dir, 'TamperedFile.app');
    fs.mkdirSync(path.join(tamperedFileApp, 'Contents', 'Resources'), { recursive: true });
    fs.mkdirSync(path.join(tamperedFileApp, 'Contents', 'MacOS'), { recursive: true });
    fs.mkdirSync(path.join(tamperedFileApp, 'Contents', '_CodeSignature'), { recursive: true });
    fs.symlinkSync(victimAsar, path.join(tamperedFileApp, 'Contents', 'Resources', 'app.asar'));
    fs.writeFileSync(path.join(tamperedFileApp, 'Contents', 'MacOS', 'Elyx'), 'PATCHED_EXEC');
    fs.writeFileSync(path.join(tamperedFileApp, 'Contents', 'Info.plist'), '<plist>patched</plist>');

    await assert.rejects(
      () => restoreMacOsSnapshotIntoStaging(tamperedFileApp, snapDir, stagingDir, 'tx-sym-file'),
      /internal symlink/,
    );
    assert.equal(fs.readFileSync(victimAsar, 'utf8'), 'PROTECTED_ASAR');
    assert.equal(fs.existsSync(path.join(stagingDir, 'tx-sym-file.app')), false);

    // Case C: External hardlink into Contents/MacOS/Elyx must NOT be mutated on restore (unlink + fresh inode)
    const hardlinkVictim = path.join(dir, 'hardlink-victim-exec');
    fs.writeFileSync(hardlinkVictim, 'PROTECTED_HARDLINK_BYTES');
    const hardlinkApp = path.join(dir, 'HardlinkApp.app');
    fs.mkdirSync(path.join(hardlinkApp, 'Contents', 'Resources'), { recursive: true });
    fs.mkdirSync(path.join(hardlinkApp, 'Contents', 'MacOS'), { recursive: true });
    fs.mkdirSync(path.join(hardlinkApp, 'Contents', '_CodeSignature'), { recursive: true });
    fs.copyFileSync(origAsar, path.join(hardlinkApp, 'Contents', 'Resources', 'app.asar'));
    fs.linkSync(hardlinkVictim, path.join(hardlinkApp, 'Contents', 'MacOS', 'Elyx'));
    fs.writeFileSync(path.join(hardlinkApp, 'Contents', 'Info.plist'), '<plist>patched</plist>');
    const restoredLayout = await restoreMacOsSnapshotIntoStaging(hardlinkApp, snapDir, stagingDir, 'tx-hardlink');
    assert.equal(fs.readFileSync(hardlinkVictim, 'utf8'), 'PROTECTED_HARDLINK_BYTES');
    assert.equal(
      fs.readFileSync(path.join(restoredLayout.stagingAppPath, 'Contents', 'MacOS', 'Elyx'), 'utf8'),
      'ORIG_EXEC_BYTES',
    );
    fs.rmSync(restoredLayout.stagingAppPath, { recursive: true, force: true });

    // Case D: verifyMacOsSnapshot cleanly returns { ok: false } on malformed JSON, path traversal, or symlink in _CodeSignature
    const badJsonSnap = path.join(dir, 'bad-json-snap');
    fs.mkdirSync(badJsonSnap, { recursive: true });
    fs.writeFileSync(path.join(badJsonSnap, 'manifest.json'), '{not-json');
    assert.equal(verifyMacOsSnapshot(badJsonSnap).ok, false);

    const traversalSnap = path.join(dir, 'traversal-snap');
    fs.cpSync(snapDir, traversalSnap, { recursive: true });
    const travManifest = JSON.parse(fs.readFileSync(path.join(traversalSnap, 'manifest.json'), 'utf8'));
    travManifest.executableName = '../outside';
    fs.writeFileSync(path.join(traversalSnap, 'manifest.json'), JSON.stringify(travManifest));
    assert.equal(verifyMacOsSnapshot(traversalSnap).ok, false);

    const symSigSnap = path.join(dir, 'sym-sig-snap');
    fs.cpSync(snapDir, symSigSnap, { recursive: true });
    fs.symlinkSync(victimAsar, path.join(symSigSnap, '_CodeSignature', 'sneaky-link'));
    assert.equal(verifyMacOsSnapshot(symSigSnap).ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
