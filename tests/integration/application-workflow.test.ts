import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type {
  AppIdentity,
  DestinationCheckResult,
  ManagedInstallRef,
  PlatformAdapter,
  RestoreTargetCheckResult,
  StagingBundleLayout,
} from '../../src/core/contracts/index.js';
import { LocalizationApplication } from '../../src/application/index.js';
import { AsarArchiveReader, hashFileSha256 } from '../../src/archive/asar.js';
import { runCli } from '../../src/cli/index.js';
import { TransactionManager } from '../../src/transaction/coordinator.js';

function createSyntheticBundle(appDir: string): { asarSha256: string; headerSha256: string } {
  const resDir = path.join(appDir, 'Contents', 'Resources');
  const macDir = path.join(appDir, 'Contents', 'MacOS');
  const sigDir = path.join(appDir, 'Contents', '_CodeSignature');
  fs.mkdirSync(resDir, { recursive: true });
  fs.mkdirSync(macDir, { recursive: true });
  fs.mkdirSync(sigDir, { recursive: true });

  const pkg = Buffer.from(JSON.stringify({ name: 'elyx', version: '1.0.1', main: './src/main/index.ts' }), 'utf8');
  const menuTs = Buffer.from("export const m = [{ label: 'File' }];\n", 'utf8');
  const html = Buffer.from('<!doctype html><html><head><title>Elyx</title></head><body></body></html>', 'utf8');

  const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
  const header = {
    files: {
      'package.json': { size: pkg.length, offset: '0', integrity: { algorithm: 'SHA256', hash: sha(pkg), blockSize: 4194304, blocks: [sha(pkg)] } },
      'src': {
        files: {
          'main': {
            files: {
              'application-menu': {
                files: {
                  'ApplicationMenuTemplate.ts': {
                    size: menuTs.length,
                    offset: String(pkg.length),
                    integrity: { algorithm: 'SHA256', hash: sha(menuTs), blockSize: 4194304, blocks: [sha(menuTs)] },
                  },
                },
              },
            },
          },
        },
      },
      'out': {
        files: {
          'renderer': {
            files: {
              'shell.html': {
                size: html.length,
                offset: String(pkg.length + menuTs.length),
                integrity: { algorithm: 'SHA256', hash: sha(html), blockSize: 4194304, blocks: [sha(html)] },
              },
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

  const asarPath = path.join(resDir, 'app.asar');
  fs.writeFileSync(asarPath, Buffer.concat([hdr, padded, pkg, menuTs, html]));
  fs.writeFileSync(path.join(macDir, 'Elyx'), 'FAKE_BINARY');
  fs.writeFileSync(path.join(appDir, 'Contents', 'Info.plist'), '<plist>1.0.1</plist>');
  fs.writeFileSync(path.join(sigDir, 'CodeResources'), 'SIG');

  const reader = new AsarArchiveReader(asarPath);
  return { asarSha256: hashFileSha256(asarPath), headerSha256: reader.headerSha256 };
}

function createFakePlatform(opts: { officialSigOk?: boolean } = {}): PlatformAdapter {
  return {
    os: 'darwin',
    async inspect(appPath: string): Promise<AppIdentity> {
      const resolved = path.resolve(appPath);
      const asarPath = path.join(resolved, 'Contents', 'Resources', 'app.asar');
      const executablePath = path.join(resolved, 'Contents', 'MacOS', 'Elyx');
      const plistPath = path.join(resolved, 'Contents', 'Info.plist');
      const reader = new AsarArchiveReader(asarPath);
      return {
        bundleId: 'design.elyx.app',
        version: '1.0.1',
        build: '1.0.1',
        os: 'darwin',
        arch: 'arm64',
        appPath: resolved,
        asarPath,
        executablePath,
        executableSha256: hashFileSha256(executablePath),
        plistSha256: hashFileSha256(plistPath),
        asarSha256: hashFileSha256(asarPath),
        headerSha256: reader.headerSha256,
        plistIntegrityHash: reader.headerSha256,
      };
    },
    async isAppRunning() { return false; },
    async verifyOfficialSignature() {
      return opts.officialSigOk === false
        ? { ok: false, detail: 'mock official signature invalid' }
        : { ok: true, detail: 'ok' };
    },
    async verifyPatchedBundle() { return { ok: true, detail: 'ok' }; },
    async validateDestinationPath(src: string, dst: string, managed: ManagedInstallRef | null): Promise<DestinationCheckResult> {
      const rDst = path.resolve(dst);
      if (rDst === path.resolve(src)) return { ok: false, existingManaged: false, reason: 'matches source' };
      if (fs.existsSync(rDst) && (!managed || path.resolve(managed.destinationAppPath) !== rDst)) {
        return { ok: false, existingManaged: false, reason: 'unmanaged existing path' };
      }
      return { ok: true, existingManaged: fs.existsSync(rDst), canonicalDestination: rDst };
    },
    async validateRestoreTarget(req: string | undefined, managed: ManagedInstallRef): Promise<RestoreTargetCheckResult> {
      const t = path.resolve(req ?? managed.destinationAppPath);
      if (t !== path.resolve(managed.destinationAppPath)) return { ok: false, reason: 'mismatch' };
      return { ok: true, canonicalDestination: t };
    },
    async validateRecoveryDestination(dst: string, src: string) {
      if (path.resolve(dst) === path.resolve(src)) return { ok: false, reason: 'matches source' };
      return { ok: true };
    },
    async createSnapshot(id: AppIdentity, snapDir: string) {
      fs.mkdirSync(snapDir, { recursive: true });
      fs.copyFileSync(id.asarPath, path.join(snapDir, 'app.asar'));
    },
    async verifySnapshot(snapDir: string) {
      return { ok: fs.existsSync(path.join(snapDir, 'app.asar')), detail: 'ok' };
    },
    async createStagingCopy(src: string, stagingDir: string, txId: string): Promise<StagingBundleLayout> {
      const stg = path.join(stagingDir, `${txId}.app`);
      fs.cpSync(src, stg, { recursive: true });
      return { stagingAppPath: stg, asarPath: path.join(stg, 'Contents', 'Resources', 'app.asar') };
    },
    async restoreSnapshotIntoStaging(target: string, snapDir: string, stagingDir: string, txId: string): Promise<StagingBundleLayout> {
      const stg = path.join(stagingDir, `${txId}.app`);
      fs.cpSync(target, stg, { recursive: true });
      fs.copyFileSync(path.join(snapDir, 'app.asar'), path.join(stg, 'Contents', 'Resources', 'app.asar'));
      return { stagingAppPath: stg, asarPath: path.join(stg, 'Contents', 'Resources', 'app.asar') };
    },
    async syncIntegrity() {},
    async finalizeSignature() {},
    async movePath(a: string, b: string) { fs.mkdirSync(path.dirname(b), { recursive: true }); fs.renameSync(a, b); },
    async removePath(t: string) { fs.rmSync(t, { recursive: true, force: true }); },
    pathExists(t: string) { return fs.existsSync(t); },
  };
}

test('end-to-end apply -> status -> restore workflow and read-only dry-run + CLI option guards', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'elyx-zh-e2e-'));
  try {
    const repoDir = path.join(dir, 'repo');
    fs.mkdirSync(path.join(repoDir, 'locales', 'zh-CN'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'profiles'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'glossary'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'schemas'), { recursive: true });
    fs.copyFileSync('schemas/locale.schema.json', path.join(repoDir, 'schemas', 'locale.schema.json'));
    fs.copyFileSync('schemas/profile.schema.json', path.join(repoDir, 'schemas', 'profile.schema.json'));
    fs.copyFileSync('glossary/protected.json', path.join(repoDir, 'glossary', 'protected.json'));
    fs.writeFileSync(path.join(repoDir, 'package.json'), '{}');

    const srcApp = path.join(dir, 'SourceElyx.app');
    const outApp = path.join(dir, 'ChineseElyx.app');
    const dataRoot = path.join(dir, 'private-data');
    const { asarSha256, headerSha256 } = createSyntheticBundle(srcApp);

    fs.writeFileSync(
      path.join(repoDir, 'locales', 'zh-CN', 'menu.json'),
      JSON.stringify({
        schemaVersion: 1,
        locale: 'zh-CN',
        domain: 'menu',
        messages: { 'menu.file': { text: '文件', status: 'approved' } },
      }),
    );
    fs.writeFileSync(
      path.join(repoDir, 'profiles', 'synth-1.0.1.json'),
      JSON.stringify({
        schemaVersion: 1,
        profileId: 'synth-1.0.1',
        target: { bundleId: 'design.elyx.app', version: '1.0.1', build: '1.0.1', os: 'darwin', arch: 'arm64', asarSha256, headerSha256 },
        rules: [{
          messageId: 'menu.file',
          surface: 'menu',
          astRole: 'menu-label',
          logicalTarget: 'main/application-menu/ApplicationMenuTemplate.ts',
          sourceDigest: createHash('sha256').update('File').digest('hex'),
          expectedMatches: 1,
        }],
      }),
    );

    const txManager = new TransactionManager(dataRoot);
    const app = new LocalizationApplication({
      platform: createFakePlatform(),
      txManager,
      repoRoot: repoDir,
    });

    // 1. Dry-run must NOT create dataRoot or lockfile, and must report null signature/header
    const dry = await app.apply({
      appPath: srcApp,
      destinationAppPath: outApp,
      mode: 'copy',
      locale: 'zh-CN',
      profileId: 'synth-1.0.1',
      dryRun: true,
    });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.signatureVerified, null);
    assert.equal(dry.newHeaderSha256, null);
    assert.equal(fs.existsSync(dataRoot), false);

    // 2. Real apply -> copy exists, Chinese applied, source untouched
    const applied = await app.apply({
      appPath: srcApp,
      destinationAppPath: outApp,
      mode: 'copy',
      locale: 'zh-CN',
      profileId: 'synth-1.0.1',
    });
    assert.equal(applied.totalEdits, 1);
    const patchedReader = new AsarArchiveReader(path.join(outApp, 'Contents', 'Resources', 'app.asar'));
    assert.ok(patchedReader.readFileUtf8('src/main/application-menu/ApplicationMenuTemplate.ts').includes("'文件'"));
    assert.equal(hashFileSha256(path.join(srcApp, 'Contents', 'Resources', 'app.asar')), asarSha256);

    // 3. Status reflects live state accurately
    const st = await app.status();
    assert.equal(st.liveState, 'ok');

    // 4. Transactional restore without passing --out restores exact managed copy back to English
    const restored = await app.restore();
    assert.equal(restored.restoredPath, path.resolve(outApp));
    assert.equal(hashFileSha256(path.join(outApp, 'Contents', 'Resources', 'app.asar')), asarSha256);

    // 5. CLI rejects --dry-run on restore/recover, rejects invalid --mode, rejects unmanaged existing --out, accepts fresh --mode copy --dry-run
    await assert.rejects(() => runCli(['restore', '--dry-run'], () => app), /Unknown option/);
    await assert.rejects(() => runCli(['recover', '--dry-run'], () => app), /Unknown option/);
    await assert.rejects(() => runCli(['apply', '--mode', 'in-place'], () => app), /仅支持 --mode copy/);
    await assert.rejects(
      () => runCli(['apply', '--mode', 'copy', '--app', srcApp, '--out', outApp, '--profile', 'synth-1.0.1', '--dry-run'], () => app),
      /unmanaged existing path/,
    );
    await runCli(
      ['apply', '--mode', 'copy', '--app', srcApp, '--out', path.join(dir, 'FreshDryRun.app'), '--profile', 'synth-1.0.1', '--dry-run'],
      () => app,
    );

    // 6. Commit fault injection:
    // (a) Swap fails -> physical rollback restores previous copy AND preserves ROLLED_BACK
    const faultApp = path.join(dir, 'FaultTarget.app');
    fs.mkdirSync(faultApp, { recursive: true });
    fs.writeFileSync(path.join(faultApp, 'marker.txt'), 'PREVIOUS_COPY');
    const faultTxMgr = new TransactionManager(path.join(dir, 'fault-data'));
    const faultTx = faultTxMgr.createTransaction({
      kind: 'apply',
      sourceAppPath: srcApp,
      destinationAppPath: faultApp,
      snapshotDir: path.join(dir, 'fault-data', 'snapshots', 's1'),
      locale: 'zh-CN',
      profileId: 'synth-1.0.1',
      sourceAsarSha256: asarSha256,
    });
    const fakeStg = path.join(faultTxMgr.stagingDir, faultTx.stagingName);
    fs.mkdirSync(fakeStg, { recursive: true });
    let t = faultTxMgr.updatePhase(faultTx, 'PREFLIGHT_PASSED');
    t = faultTxMgr.updatePhase(t, 'STAGING_READY');
    t = faultTxMgr.updatePhase(t, 'VERIFIED');
    const basePlatform = createFakePlatform();
    let moveCount = 0;
    const failingPlatform: PlatformAdapter = {
      ...basePlatform,
      async movePath(a: string, b: string) {
        moveCount++;
        if (moveCount === 2) throw new Error('simulated disk error during staging->dst move');
        return basePlatform.movePath(a, b);
      },
    };
    await assert.rejects(
      () =>
        faultTxMgr.commitBundleSwap({
          tx: t,
          platform: failingPlatform,
          stagingAppPath: fakeStg,
          allowReplaceExisting: true,
          expectedFinalAsarSha256: 'f'.repeat(64),
          nextManagedState: null,
        }),
      /simulated disk error/,
    );
    assert.equal(fs.readFileSync(path.join(faultApp, 'marker.txt'), 'utf8'), 'PREVIOUS_COPY');
    assert.equal(faultTxMgr.readTransaction(faultTx.id)?.phase, 'ROLLED_BACK');

    // (b) Double failure (swap fails AND rollback fails): must stay RECOVERY_REQUIRED even if abortBeforeCommit runs!
    const dblApp = path.join(dir, 'DoubleFault.app');
    fs.mkdirSync(dblApp, { recursive: true });
    const dblTx = faultTxMgr.createTransaction({
      kind: 'apply',
      sourceAppPath: srcApp,
      destinationAppPath: dblApp,
      snapshotDir: path.join(dir, 'fault-data', 'snapshots', 's2'),
      locale: 'zh-CN',
      profileId: 'synth-1.0.1',
      sourceAsarSha256: asarSha256,
    });
    const dblStg = path.join(faultTxMgr.stagingDir, dblTx.stagingName);
    fs.mkdirSync(dblStg, { recursive: true });
    let t2 = faultTxMgr.updatePhase(dblTx, 'PREFLIGHT_PASSED');
    t2 = faultTxMgr.updatePhase(t2, 'STAGING_READY');
    t2 = faultTxMgr.updatePhase(t2, 'VERIFIED');
    let dblMove = 0;
    const dblFailPlatform: PlatformAdapter = {
      ...basePlatform,
      async movePath(a: string, b: string) {
        dblMove++;
        if (dblMove >= 2) throw new Error('simulated double disk failure');
        return basePlatform.movePath(a, b);
      },
    };
    await assert.rejects(
      () =>
        faultTxMgr.commitBundleSwap({
          tx: t2,
          platform: dblFailPlatform,
          stagingAppPath: dblStg,
          allowReplaceExisting: true,
          expectedFinalAsarSha256: 'e'.repeat(64),
          nextManagedState: null,
        }),
      /double disk failure/,
    );
    // Calling abortBeforeCommit afterwards MUST NOT overwrite RECOVERY_REQUIRED -> ROLLED_BACK!
    await faultTxMgr.abortBeforeCommit(dblTx.id, basePlatform, 'outer catch');
    assert.equal(faultTxMgr.readTransaction(dblTx.id)?.phase, 'RECOVERY_REQUIRED');

    // Ambiguous disk state (backup exists AND unknown dir occupies destination) -> recover keeps RECOVERY_REQUIRED!
    const ambApp = path.join(dir, 'Ambiguous.app');
    fs.mkdirSync(ambApp, { recursive: true });
    const ambTxMgr = new TransactionManager(path.join(dir, 'amb-data'));
    const ambTx = ambTxMgr.createTransaction({
      kind: 'apply',
      sourceAppPath: srcApp,
      destinationAppPath: ambApp,
      snapshotDir: path.join(dir, 'amb-data', 'snapshots', 's1'),
      locale: 'zh-CN',
      profileId: 'synth-1.0.1',
      sourceAsarSha256: asarSha256,
    });
    fs.mkdirSync(path.join(ambTxMgr.backupsDir, `${ambTx.id}.prev.app`), { recursive: true });
    let ta = ambTxMgr.updatePhase(ambTx, 'PREFLIGHT_PASSED');
    ta = ambTxMgr.updatePhase(ta, 'STAGING_READY');
    ta = ambTxMgr.updatePhase(ta, 'VERIFIED');
    ambTxMgr.updatePhase(ta, 'COMMITTING', {
      backupName: `${ambTx.id}.prev.app`,
      expectedFinalAsarSha256: 'c'.repeat(64),
    });
    await ambTxMgr.recoverIncomplete(basePlatform);
    assert.equal(ambTxMgr.readTransaction(ambTx.id)?.phase, 'RECOVERY_REQUIRED');

    // Incomplete transaction blocks starting a new apply
    const blockedApp = new LocalizationApplication({
      platform: basePlatform,
      txManager: ambTxMgr,
      repoRoot: repoDir,
    });
    await assert.rejects(
      () =>
        blockedApp.apply({
          appPath: srcApp,
          destinationAppPath: path.join(dir, 'BlockedNew.app'),
          mode: 'copy',
          locale: 'zh-CN',
          profileId: 'synth-1.0.1',
        }),
      /incomplete transaction/,
    );

    // P1-03: Replacement tx (backupName set) where BOTH destination and backup are missing MUST preserve staging and stay RECOVERY_REQUIRED!
    const missingBothMgr = new TransactionManager(path.join(dir, 'missing-both-data'));
    const missingBothTx = missingBothMgr.createTransaction({
      kind: 'apply',
      sourceAppPath: srcApp,
      destinationAppPath: path.join(dir, 'MissingBothTarget.app'),
      snapshotDir: path.join(dir, 'missing-both-data', 'snapshots', 's1'),
      locale: 'zh-CN',
      profileId: 'synth-1.0.1',
      sourceAsarSha256: asarSha256,
    });
    const missingBothStg = path.join(missingBothMgr.stagingDir, missingBothTx.stagingName);
    fs.mkdirSync(missingBothStg, { recursive: true });
    let tmb = missingBothMgr.updatePhase(missingBothTx, 'PREFLIGHT_PASSED');
    tmb = missingBothMgr.updatePhase(tmb, 'STAGING_READY');
    tmb = missingBothMgr.updatePhase(tmb, 'VERIFIED');
    missingBothMgr.updatePhase(tmb, 'COMMITTING', {
      backupName: `${missingBothTx.id}.prev.app`,
      expectedFinalAsarSha256: 'b'.repeat(64),
    });
    await missingBothMgr.recoverIncomplete(basePlatform);
    assert.equal(missingBothMgr.readTransaction(missingBothTx.id)?.phase, 'RECOVERY_REQUIRED');
    assert.equal(fs.existsSync(missingBothStg), true);

    // Contrast: fresh-creation tx (no backupName) in COMMITTING with destination absent and staging present cleans staging -> ROLLED_BACK
    const freshCrashMgr = new TransactionManager(path.join(dir, 'fresh-crash-data'));
    const freshCrashTx = freshCrashMgr.createTransaction({
      kind: 'apply',
      sourceAppPath: srcApp,
      destinationAppPath: path.join(dir, 'FreshCrashTarget.app'),
      snapshotDir: path.join(dir, 'fresh-crash-data', 'snapshots', 's1'),
      locale: 'zh-CN',
      profileId: 'synth-1.0.1',
      sourceAsarSha256: asarSha256,
    });
    const freshCrashStg = path.join(freshCrashMgr.stagingDir, freshCrashTx.stagingName);
    fs.mkdirSync(freshCrashStg, { recursive: true });
    let tfc = freshCrashMgr.updatePhase(freshCrashTx, 'PREFLIGHT_PASSED');
    tfc = freshCrashMgr.updatePhase(tfc, 'STAGING_READY');
    tfc = freshCrashMgr.updatePhase(tfc, 'VERIFIED');
    freshCrashMgr.updatePhase(tfc, 'COMMITTING', {
      expectedFinalAsarSha256: 'a'.repeat(64),
    });
    await freshCrashMgr.recoverIncomplete(basePlatform);
    assert.equal(freshCrashMgr.readTransaction(freshCrashTx.id)?.phase, 'ROLLED_BACK');
    assert.equal(fs.existsSync(freshCrashStg), false);

    // P1-02 (Case 4b): Replacement tx crashed before moving dst->backup (or after restoring backup->dst):
    // when dst cryptographically matches previousDestinationAsarSha256 -> safely clean staging & ROLLED_BACK!
    const preSwapCrashApp = path.join(dir, 'PreSwapCrash.app');
    const preSwapHashes = createSyntheticBundle(preSwapCrashApp);
    const preSwapMgr = new TransactionManager(path.join(dir, 'preswap-crash-data'));
    const preSwapTx = preSwapMgr.createTransaction({
      kind: 'apply',
      sourceAppPath: srcApp,
      destinationAppPath: preSwapCrashApp,
      snapshotDir: path.join(dir, 'preswap-crash-data', 'snapshots', 's1'),
      locale: 'zh-CN',
      profileId: 'synth-1.0.1',
      sourceAsarSha256: asarSha256,
    });
    const preSwapStg = path.join(preSwapMgr.stagingDir, preSwapTx.stagingName);
    fs.mkdirSync(preSwapStg, { recursive: true });
    let tps = preSwapMgr.updatePhase(preSwapTx, 'PREFLIGHT_PASSED');
    tps = preSwapMgr.updatePhase(tps, 'STAGING_READY');
    tps = preSwapMgr.updatePhase(tps, 'VERIFIED');
    preSwapMgr.updatePhase(tps, 'COMMITTING', {
      backupName: `${preSwapTx.id}.prev.app`,
      previousDestinationAsarSha256: preSwapHashes.asarSha256,
      expectedFinalAsarSha256: '9'.repeat(64),
    });
    await preSwapMgr.recoverIncomplete(basePlatform);
    assert.equal(preSwapMgr.readTransaction(preSwapTx.id)?.phase, 'ROLLED_BACK');
    assert.equal(fs.existsSync(preSwapStg), false);

    // Case 2: Destination missing and backup still exists -> recover restores backup to destination & marks ROLLED_BACK
    const case2App = path.join(dir, 'Case2Restore.app');
    const case2Mgr = new TransactionManager(path.join(dir, 'case2-data'));
    const case2Tx = case2Mgr.createTransaction({
      kind: 'apply',
      sourceAppPath: srcApp,
      destinationAppPath: case2App,
      snapshotDir: path.join(dir, 'case2-data', 'snapshots', 's1'),
      locale: 'zh-CN',
      profileId: 'synth-1.0.1',
      sourceAsarSha256: asarSha256,
    });
    const case2Backup = path.join(case2Mgr.backupsDir, `${case2Tx.id}.prev.app`);
    const case2Stg = path.join(case2Mgr.stagingDir, case2Tx.stagingName);
    fs.mkdirSync(case2Backup, { recursive: true });
    fs.writeFileSync(path.join(case2Backup, 'marker.txt'), 'RECOVERED_BACKUP');
    fs.mkdirSync(case2Stg, { recursive: true });
    let tc2 = case2Mgr.updatePhase(case2Tx, 'PREFLIGHT_PASSED');
    tc2 = case2Mgr.updatePhase(tc2, 'STAGING_READY');
    tc2 = case2Mgr.updatePhase(tc2, 'VERIFIED');
    case2Mgr.updatePhase(tc2, 'COMMITTING', {
      backupName: `${case2Tx.id}.prev.app`,
      expectedFinalAsarSha256: '8'.repeat(64),
    });
    await case2Mgr.recoverIncomplete(basePlatform);
    assert.equal(case2Mgr.readTransaction(case2Tx.id)?.phase, 'ROLLED_BACK');
    assert.equal(fs.readFileSync(path.join(case2App, 'marker.txt'), 'utf8'), 'RECOVERED_BACKUP');
    assert.equal(fs.existsSync(case2Stg), false);

    // preSwapCheck rejection aborts BEFORE entering COMMITTING so abortBeforeCommit cleanly rolls back
    const preCheckApp = path.join(dir, 'PreCheckFail.app');
    fs.mkdirSync(preCheckApp, { recursive: true });
    const preCheckMgr = new TransactionManager(path.join(dir, 'precheck-data'));
    const preCheckTx = preCheckMgr.createTransaction({
      kind: 'apply',
      sourceAppPath: srcApp,
      destinationAppPath: preCheckApp,
      snapshotDir: path.join(dir, 'precheck-data', 'snapshots', 's1'),
      locale: 'zh-CN',
      profileId: 'synth-1.0.1',
      sourceAsarSha256: asarSha256,
    });
    const preCheckStg = path.join(preCheckMgr.stagingDir, preCheckTx.stagingName);
    fs.mkdirSync(preCheckStg, { recursive: true });
    let tpc = preCheckMgr.updatePhase(preCheckTx, 'STAGING_READY');
    tpc = preCheckMgr.updatePhase(tpc, 'VERIFIED');
    await assert.rejects(
      () =>
        preCheckMgr.commitBundleSwap({
          tx: tpc,
          platform: basePlatform,
          stagingAppPath: preCheckStg,
          allowReplaceExisting: true,
          expectedFinalAsarSha256: '7'.repeat(64),
          nextManagedState: null,
          preSwapCheck: async () => {
            throw new Error('pre-swap target tampered');
          },
        }),
      /pre-swap target tampered/,
    );
    assert.equal(preCheckMgr.readTransaction(preCheckTx.id)?.phase, 'VERIFIED');
    await preCheckMgr.abortBeforeCommit(preCheckTx.id, basePlatform, 'pre-swap target tampered');
    assert.equal(preCheckMgr.readTransaction(preCheckTx.id)?.phase, 'ROLLED_BACK');
    assert.equal(fs.existsSync(preCheckStg), false);

    // (c) TOCTOU guard: unexpected directory appears when allowReplaceExisting=false -> refused untouched
    const surpriseDir = path.join(dir, 'Surprise.app');
    fs.mkdirSync(surpriseDir, { recursive: true });
    fs.writeFileSync(path.join(surpriseDir, 'keep.txt'), 'DO_NOT_DELETE');
    const toctouTx = faultTxMgr.createTransaction({
      kind: 'apply',
      sourceAppPath: srcApp,
      destinationAppPath: surpriseDir,
      snapshotDir: path.join(dir, 'fault-data', 'snapshots', 's3'),
      locale: 'zh-CN',
      profileId: 'synth-1.0.1',
      sourceAsarSha256: asarSha256,
    });
    let t3 = faultTxMgr.updatePhase(toctouTx, 'PREFLIGHT_PASSED');
    t3 = faultTxMgr.updatePhase(t3, 'STAGING_READY');
    t3 = faultTxMgr.updatePhase(t3, 'VERIFIED');
    await assert.rejects(
      () =>
        faultTxMgr.commitBundleSwap({
          tx: t3,
          platform: basePlatform,
          stagingAppPath: path.join(faultTxMgr.stagingDir, toctouTx.stagingName),
          allowReplaceExisting: false,
          expectedFinalAsarSha256: 'd'.repeat(64),
          nextManagedState: null,
        }),
      /unexpected existing path/,
    );
    assert.equal(fs.readFileSync(path.join(surpriseDir, 'keep.txt'), 'utf8'), 'DO_NOT_DELETE');

    // (d) Roll-forward recovery: destination already holds final bundle during COMMITTING crash -> COMMITTED
    const rfApp = path.join(dir, 'RollForward.app');
    const rfHashes = createSyntheticBundle(rfApp);
    const rfTxMgr = new TransactionManager(path.join(dir, 'rf-data'));
    const rfTx = rfTxMgr.createTransaction({
      kind: 'apply',
      sourceAppPath: srcApp,
      destinationAppPath: rfApp,
      snapshotDir: path.join(dir, 'rf-data', 'snapshots', 's1'),
      locale: 'zh-CN',
      profileId: 'synth-1.0.1',
      sourceAsarSha256: asarSha256,
    });
    let t4 = rfTxMgr.updatePhase(rfTx, 'PREFLIGHT_PASSED');
    t4 = rfTxMgr.updatePhase(t4, 'STAGING_READY');
    t4 = rfTxMgr.updatePhase(t4, 'VERIFIED');
    rfTxMgr.updatePhase(t4, 'COMMITTING', {
      expectedFinalAsarSha256: rfHashes.asarSha256,
      nextManagedState: {
        schemaVersion: 1,
        lastTransactionId: rfTx.id,
        sourceAppPath: srcApp,
        destinationAppPath: rfApp,
        snapshotDir: rfTx.snapshotDir,
        locale: 'zh-CN',
        profileId: 'synth-1.0.1',
        sourceVersion: '1.0.1',
        sourceAsarSha256: asarSha256,
        patchedAsarSha256: rfHashes.asarSha256,
        appliedAt: new Date().toISOString(),
      },
    });
    await rfTxMgr.recoverIncomplete(basePlatform);
    assert.equal(rfTxMgr.readTransaction(rfTx.id)?.phase, 'COMMITTED');
    assert.equal(rfTxMgr.loadManagedState()?.patchedAsarSha256, rfHashes.asarSha256);

    // (e) Restore roll-forward recovery: nextManagedState=null clears managed.json, removes backup, marks COMMITTED
    const rfRestoreBackup = path.join(rfTxMgr.backupsDir, 'tx-restore-rf.prev.app');
    const rfRestoreTx = rfTxMgr.createTransaction({
      kind: 'restore',
      sourceAppPath: srcApp,
      destinationAppPath: rfApp,
      snapshotDir: rfTx.snapshotDir,
      locale: 'zh-CN',
      profileId: 'synth-1.0.1',
      sourceAsarSha256: asarSha256,
    });
    fs.mkdirSync(path.join(rfTxMgr.backupsDir, `${rfRestoreTx.id}.prev.app`), { recursive: true });
    let trf = rfTxMgr.updatePhase(rfRestoreTx, 'PREFLIGHT_PASSED');
    trf = rfTxMgr.updatePhase(trf, 'STAGING_READY');
    trf = rfTxMgr.updatePhase(trf, 'VERIFIED');
    rfTxMgr.updatePhase(trf, 'COMMITTING', {
      backupName: `${rfRestoreTx.id}.prev.app`,
      expectedFinalAsarSha256: rfHashes.asarSha256,
      nextManagedState: null,
    });
    await rfTxMgr.recoverIncomplete(basePlatform);
    assert.equal(rfTxMgr.readTransaction(rfRestoreTx.id)?.phase, 'COMMITTED');
    assert.equal(rfTxMgr.loadManagedState(), null);
    assert.equal(fs.existsSync(path.join(rfTxMgr.backupsDir, `${rfRestoreTx.id}.prev.app`)), false);
    assert.equal(fs.existsSync(rfRestoreBackup), false);

    // 7. Rejects source bundle with invalid official signature
    const badSigApp = new LocalizationApplication({
      platform: createFakePlatform({ officialSigOk: false }),
      txManager: new TransactionManager(path.join(dir, 'bad-sig-data')),
      repoRoot: repoDir,
    });
    const badVerify = await badSigApp.verify(srcApp, 'zh-CN', 'synth-1.0.1');
    assert.equal(badVerify.ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
