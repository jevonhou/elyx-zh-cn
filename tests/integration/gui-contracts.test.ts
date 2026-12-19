import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { PlatformAdapter } from '../../src/core/contracts/index.js';
import { LocalizationApplication } from '../../src/application/index.js';
import { hashFileSha256 } from '../../src/archive/asar.js';
import { startGuiServer } from '../../src/gui/server.js';
import { DEFAULT_PROFILE_ID, GuiService } from '../../src/gui/service.js';
import { TransactionManager } from '../../src/transaction/coordinator.js';
import {
  buildInfoPlistXml,
  createRealValidationPlatform,
  createSyntheticGuiBundle,
  setupGuiTestRepo,
  waitUntil,
} from './gui-fixtures.js';

test('GUI restore enforces destinationAppPath and expectedTransactionId snapshot binding', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'elyx-zh-restore-bind-'));
  const srcApp = path.join(dir, 'SourceElyx.app');
  const outAppA = path.join(dir, 'ManagedA.app');
  const outAppB = path.join(dir, 'ManagedB.app');
  const { asarSha256, headerSha256 } = createSyntheticGuiBundle(srcApp);
  const repoDir = setupGuiTestRepo(dir, asarSha256, headerSha256);

  const app = new LocalizationApplication({
    platform: createRealValidationPlatform(),
    txManager: new TransactionManager(path.join(dir, 'private-data')),
    repoRoot: repoDir,
  });
  const service = new GuiService({ app, repoRoot: repoDir });
  const server = await startGuiServer({ service, serveWebAssets: false });
  const headers = { 'Content-Type': 'application/json', 'X-Elyx-Token': server.sessionToken };

  try {
    const apply1 = await fetch(`${server.url}api/apply`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ appPath: srcApp, destinationAppPath: outAppA }),
    });
    assert.equal(apply1.status, 200);
    const state1 = (await (
      await fetch(`${server.url}api/state?app=${encodeURIComponent(srcApp)}&out=${encodeURIComponent(outAppA)}`, {
        headers: { 'X-Elyx-Token': server.sessionToken },
      })
    ).json()) as { managed: { lastTransactionId: string | null } };
    const tx1 = state1.managed.lastTransactionId;
    assert.ok(tx1 && tx1.startsWith('tx-'));
    const localizedHash = hashFileSha256(path.join(outAppA, 'Contents', 'Resources', 'app.asar'));
    assert.notEqual(localizedHash, asarSha256);

    for (const badBody of [
      {},
      { destinationAppPath: outAppA },
      { expectedTransactionId: tx1 },
      { destinationAppPath: outAppA, expectedTransactionId: '   ' },
      { destinationAppPath: '   ', expectedTransactionId: tx1 },
    ]) {
      const missingFieldRes = await fetch(`${server.url}api/restore`, {
        method: 'POST',
        headers,
        body: JSON.stringify(badBody),
      });
      assert.equal(missingFieldRes.status, 400);
      assert.equal(hashFileSha256(path.join(outAppA, 'Contents', 'Resources', 'app.asar')), localizedHash);
    }

    const badDest = await fetch(`${server.url}api/restore`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ destinationAppPath: outAppB, expectedTransactionId: tx1 }),
    });
    assert.ok(badDest.status >= 400);
    assert.equal(hashFileSha256(path.join(outAppA, 'Contents', 'Resources', 'app.asar')), localizedHash);

    const badTx = await fetch(`${server.url}api/restore`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ destinationAppPath: outAppA, expectedTransactionId: 'tx-0-0-00000000' }),
    });
    assert.ok(badTx.status >= 400);
    assert.equal(hashFileSha256(path.join(outAppA, 'Contents', 'Resources', 'app.asar')), localizedHash);

    const apply2 = await fetch(`${server.url}api/apply`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ appPath: srcApp, destinationAppPath: outAppA }),
    });
    assert.equal(apply2.status, 200);
    const state2 = (await (
      await fetch(`${server.url}api/state?app=${encodeURIComponent(srcApp)}&out=${encodeURIComponent(outAppA)}`, {
        headers: { 'X-Elyx-Token': server.sessionToken },
      })
    ).json()) as { managed: { lastTransactionId: string | null } };
    const tx2 = state2.managed.lastTransactionId;
    assert.ok(tx2 && tx2 !== tx1);

    const staleTx = await fetch(`${server.url}api/restore`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ destinationAppPath: outAppA, expectedTransactionId: tx1 }),
    });
    assert.ok(staleTx.status >= 400);
    assert.equal(hashFileSha256(path.join(outAppA, 'Contents', 'Resources', 'app.asar')), localizedHash);

    const okRestore = await fetch(`${server.url}api/restore`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ destinationAppPath: outAppA, expectedTransactionId: tx2 }),
    });
    assert.equal(okRestore.status, 200);
    assert.equal(hashFileSha256(path.join(outAppA, 'Contents', 'Resources', 'app.asar')), asarSha256);
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('GUI destination admittance, tilde/relative normalization, incomplete/shutdown guards, and icon routing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'elyx-zh-admittance-'));
  const srcApp = path.join(dir, 'SourceElyx.app');
  const outApp = path.join(dir, 'ManagedElyx.app');
  const { asarSha256, headerSha256 } = createSyntheticGuiBundle(srcApp);
  const repoDir = setupGuiTestRepo(dir, asarSha256, headerSha256);
  const txManager = new TransactionManager(path.join(dir, 'private-data'));

  let holdVerify!: () => void;
  let blockVerify = false;
  const verifyGate = new Promise<void>((resolve) => {
    holdVerify = resolve;
  });

  const app = new LocalizationApplication({
    platform: createRealValidationPlatform({
      async verifyOfficialSignature() {
        if (blockVerify) {
          await verifyGate;
        }
        return { ok: true, detail: 'ok' };
      },
    }),
    txManager,
    repoRoot: repoDir,
  });
  const service = new GuiService({
    app,
    repoRoot: repoDir,
    desktop: { openApp() {}, revealInFinder() {}, quitApp() {} },
  });

  const webServer = await startGuiServer({ service, serveWebAssets: true });
  const nativeServer = await startGuiServer({ service, serveWebAssets: false });
  const headers = { 'Content-Type': 'application/json', 'X-Elyx-Token': webServer.sessionToken };

  try {
    // 1. /icon.png served in web mode (PNG bytes) and 404 in native mode
    const webIcon = await fetch(`${webServer.url}icon.png`);
    assert.equal(webIcon.status, 200);
    assert.equal(webIcon.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await webIcon.arrayBuffer()).subarray(0, 4), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const nativeIcon = await fetch(`${nativeServer.url}icon.png`, {
      headers: { 'X-Elyx-Token': nativeServer.sessionToken },
    });
    assert.equal(nativeIcon.status, 404);

    // 2. Non-existent path inside source .app, non-.app, and ENOTDIR parent
    const nestedOut = path.join(srcApp, 'Contents', 'Elyx-zh.app');
    const nestedState = (await (
      await fetch(`${webServer.url}api/state?app=${encodeURIComponent(srcApp)}&out=${encodeURIComponent(nestedOut)}`, {
        headers: { 'X-Elyx-Token': webServer.sessionToken },
      })
    ).json()) as {
      managed: { destinationBlockedReason: string | null };
      capabilities: { canApply: boolean; primaryAction: { command: string } };
    };
    assert.ok(nestedState.managed.destinationBlockedReason);
    assert.ok(!nestedState.managed.destinationBlockedReason.includes('overlap with source app path'));
    assert.equal(nestedState.capabilities.canApply, false);
    assert.equal(nestedState.capabilities.primaryAction.command, 'choose-dest');

    const nonBundleOut = path.join(dir, 'NotABundle');
    const nonBundleState = (await (
      await fetch(`${webServer.url}api/state?app=${encodeURIComponent(srcApp)}&out=${encodeURIComponent(nonBundleOut)}`, {
        headers: { 'X-Elyx-Token': webServer.sessionToken },
      })
    ).json()) as {
      managed: { destinationBlockedReason: string | null };
      capabilities: { canApply: boolean; primaryAction: { command: string } };
    };
    assert.ok(nonBundleState.managed.destinationBlockedReason);
    assert.equal(nonBundleState.capabilities.canApply, false);
    assert.equal(nonBundleState.capabilities.primaryAction.command, 'choose-dest');

    const fileParent = path.join(dir, 'plain-file');
    fs.writeFileSync(fileParent, 'not a dir');
    const enotdirRes = await fetch(
      `${webServer.url}api/state?app=${encodeURIComponent(srcApp)}&out=${encodeURIComponent(path.join(fileParent, 'Elyx-zh.app'))}`,
      { headers: { 'X-Elyx-Token': webServer.sessionToken } },
    );
    assert.equal(enotdirRes.status, 200);
    const enotdirState = (await enotdirRes.json()) as {
      managed: { destinationBlockedReason: string | null };
      capabilities: { canApply: boolean; primaryAction: { command: string } };
    };
    assert.ok(enotdirState.managed.destinationBlockedReason && !enotdirState.managed.destinationBlockedReason.includes('ENOTDIR'));
    assert.equal(enotdirState.capabilities.canApply, false);

    // 3. Paths with ~/, '+', spaces, and CJK expand cleanly; relative paths rejected with 400
    const tildeOut = '~/Applications/Elyx-zh+中文 副本.app';
    const tildeRes = await fetch(
      `${webServer.url}api/state?app=${encodeURIComponent(srcApp)}&out=${encodeURIComponent(tildeOut)}`,
      { headers: { 'X-Elyx-Token': webServer.sessionToken } },
    );
    assert.equal(tildeRes.status, 200);
    const tildeState = (await tildeRes.json()) as { managed: { destinationAppPath: string } };
    assert.equal(
      tildeState.managed.destinationAppPath,
      path.resolve(path.join(os.homedir(), 'Applications', 'Elyx-zh+中文 副本.app')),
    );

    const relStateRes = await fetch(
      `${webServer.url}api/state?app=${encodeURIComponent(srcApp)}&out=${encodeURIComponent('relative/Elyx-zh.app')}`,
      { headers: { 'X-Elyx-Token': webServer.sessionToken } },
    );
    assert.equal(relStateRes.status, 400);
    const relApplyRes = await fetch(`${webServer.url}api/apply`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ appPath: 'relative/Elyx.app', destinationAppPath: outApp }),
    });
    assert.equal(relApplyRes.status, 400);

    // 4. Overlong filename (>255B) and deep path length boundary (863B ok; 864B & 996B blocked)
    const overlongMissingParentOut = path.join(dir, 'non-existent-parent', `${'a'.repeat(270)}.app`);
    const overlongState = (await (
      await fetch(`${webServer.url}api/state?app=${encodeURIComponent(srcApp)}&out=${encodeURIComponent(overlongMissingParentOut)}`, {
        headers: { 'X-Elyx-Token': webServer.sessionToken },
      })
    ).json()) as {
      managed: { destinationBlockedReason: string | null };
      capabilities: { canApply: boolean; primaryAction: { command: string } };
    };
    assert.ok(overlongState.managed.destinationBlockedReason?.includes('过长'));
    assert.equal(overlongState.capabilities.canApply, false);

    const realDir = fs.realpathSync(dir);
    const makeExactTotalAppPath = (targetBytes: number): string => {
      const segs: string[] = [];
      let cur = realDir;
      while (Buffer.byteLength(cur, 'utf8') + 1 + 100 + 1 + 12 < targetBytes) {
        segs.push('d'.repeat(100));
        cur = path.join(realDir, ...segs);
      }
      const remaining = targetBytes - Buffer.byteLength(cur, 'utf8') - 1 - 4;
      assert.ok(remaining > 0 && remaining <= 251, `unexpected remaining=${remaining}`);
      const full = path.join(cur, `${'p'.repeat(remaining)}.app`);
      assert.equal(Buffer.byteLength(full, 'utf8'), targetBytes);
      return full;
    };
    const exactOkState = (await (
      await fetch(`${webServer.url}api/state?app=${encodeURIComponent(srcApp)}&out=${encodeURIComponent(makeExactTotalAppPath(863))}`, {
        headers: { 'X-Elyx-Token': webServer.sessionToken },
      })
    ).json()) as { managed: { destinationBlockedReason: string | null }; capabilities: { canApply: boolean } };
    assert.equal(exactOkState.managed.destinationBlockedReason, null);
    assert.equal(exactOkState.capabilities.canApply, true);

    for (const tooLongBytes of [864, 996]) {
      const st = (await (
        await fetch(`${webServer.url}api/state?app=${encodeURIComponent(srcApp)}&out=${encodeURIComponent(makeExactTotalAppPath(tooLongBytes))}`, {
          headers: { 'X-Elyx-Token': webServer.sessionToken },
        })
      ).json()) as { managed: { destinationBlockedReason: string | null }; capabilities: { canApply: boolean } };
      assert.ok(st.managed.destinationBlockedReason?.includes('过长'));
      assert.equal(st.capabilities.canApply, false);
    }

    // 5. Incomplete transaction blocks open-app with 409; draining blocks desktop actions with 503
    const applyRes = await fetch(`${webServer.url}api/apply`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ appPath: srcApp, destinationAppPath: outApp }),
    });
    assert.equal(applyRes.status, 200);

    txManager.createTransaction({
      kind: 'apply',
      sourceAppPath: srcApp,
      destinationAppPath: outApp,
      snapshotDir: path.join(dir, 'private-data', 'snapshots', 'fake'),
      locale: 'zh-CN',
      profileId: DEFAULT_PROFILE_ID,
      sourceAsarSha256: asarSha256,
    });
    const openBlockedByTx = await fetch(`${webServer.url}api/open-app`, { method: 'POST', headers, body: '{}' });
    assert.equal(openBlockedByTx.status, 409);

    blockVerify = true;
    const inflightVerify = fetch(`${webServer.url}api/verify`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ appPath: srcApp }),
    });
    await waitUntil(() => service.hasActiveJob(), 5000, 'verify job did not start');
    const shutdownPromise = service.beginShutdown();

    assert.equal((await fetch(`${webServer.url}api/open-app`, { method: 'POST', headers, body: '{}' })).status, 503);
    assert.equal((await fetch(`${webServer.url}api/reveal`, { method: 'POST', headers, body: '{}' })).status, 503);
    assert.equal(
      (
        await fetch(`${webServer.url}api/quit-app`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ target: 'source', appPath: srcApp }),
        })
      ).status,
      503,
    );

    holdVerify();
    await Promise.all([inflightVerify, shutdownPromise]);
  } finally {
    holdVerify();
    await nativeServer.close();
    await webServer.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('apply and restore re-check isAppRunning and bundle signature inside preSwapCheck', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'elyx-zh-preswap-run-')));
  const srcApp = path.join(dir, 'SourceElyx.app');
  const outApp = path.join(dir, 'ManagedElyx.app');
  const { asarSha256, headerSha256 } = createSyntheticGuiBundle(srcApp);
  const repoDir = setupGuiTestRepo(dir, asarSha256, headerSha256);

  let simulateLateLaunchDuringApply = true;
  let simulateLateLaunchDuringRestore = false;
  let simulateLaunchDuringFinalSigCheck = false;
  let simulateLateSigDamageDuringApply = false;
  let simulateLateSigDamageDuringRestore = false;
  let outRunningNow = false;
  let outSignatureValid = true;
  let sigCheckCount = 0;
  const base = createRealValidationPlatform();
  const platform: PlatformAdapter = {
    ...base,
    async isAppRunning(targetPath: string) {
      return path.resolve(targetPath) === path.resolve(outApp) ? outRunningNow : false;
    },
    async verifyPatchedBundle(targetPath: string) {
      if (path.resolve(targetPath) === path.resolve(outApp)) {
        sigCheckCount += 1;
        if (simulateLaunchDuringFinalSigCheck && sigCheckCount >= 2) {
          outRunningNow = true;
        }
        if (!outSignatureValid) {
          return { ok: false, detail: 'modified non-ASAR resource' };
        }
      }
      return { ok: true, detail: 'ok' };
    },
    async createStagingCopy(src: string, stagingDir: string, txId: string) {
      const res = await base.createStagingCopy(src, stagingDir, txId);
      if (simulateLateLaunchDuringApply) outRunningNow = true;
      if (simulateLateSigDamageDuringApply) outSignatureValid = false;
      return res;
    },
    async restoreSnapshotIntoStaging(target: string, snapDir: string, stagingDir: string, txId: string) {
      const res = await base.restoreSnapshotIntoStaging(target, snapDir, stagingDir, txId);
      if (simulateLateLaunchDuringRestore) outRunningNow = true;
      if (simulateLateSigDamageDuringRestore) outSignatureValid = false;
      return res;
    },
  };

  try {
    const app = new LocalizationApplication({
      platform,
      txManager: new TransactionManager(path.join(dir, 'private-data')),
      repoRoot: repoDir,
    });

    await assert.rejects(
      () =>
        app.apply({
          appPath: srcApp,
          destinationAppPath: outApp,
          mode: 'copy',
          locale: 'zh-CN',
          profileId: DEFAULT_PROFILE_ID,
        }),
      /started running before final swap/,
    );
    assert.equal(fs.existsSync(outApp), false);

    simulateLateLaunchDuringApply = false;
    outRunningNow = false;
    await app.apply({
      appPath: srcApp,
      destinationAppPath: outApp,
      mode: 'copy',
      locale: 'zh-CN',
      profileId: DEFAULT_PROFILE_ID,
    });
    const localizedHash = hashFileSha256(path.join(outApp, 'Contents', 'Resources', 'app.asar'));
    assert.notEqual(localizedHash, asarSha256);

    // Late launch before restore swap aborts cleanly
    simulateLateLaunchDuringRestore = true;
    outRunningNow = false;
    await assert.rejects(() => app.restore(outApp), /started running before final restore swap/);
    assert.equal(hashFileSha256(path.join(outApp, 'Contents', 'Resources', 'app.asar')), localizedHash);

    // Late non-ASAR signature damage before re-apply swap aborts cleanly
    simulateLateLaunchDuringRestore = false;
    simulateLateSigDamageDuringApply = true;
    outRunningNow = false;
    outSignatureValid = true;
    await assert.rejects(
      () =>
        app.apply({
          appPath: srcApp,
          destinationAppPath: outApp,
          mode: 'copy',
          locale: 'zh-CN',
          profileId: DEFAULT_PROFILE_ID,
        }),
      /受管副本完整性或签名校验未通过/,
    );

    // Late non-ASAR signature damage before restore swap aborts cleanly
    simulateLateSigDamageDuringApply = false;
    simulateLateSigDamageDuringRestore = true;
    outSignatureValid = true;
    await assert.rejects(() => app.restore(outApp), /受管副本完整性或签名校验未通过/);
    assert.equal(hashFileSha256(path.join(outApp, 'Contents', 'Resources', 'app.asar')), localizedHash);

    // Launch occurring INSIDE final async verifyPatchedBundle() during preSwapCheck must still abort swap
    simulateLateSigDamageDuringRestore = false;
    simulateLaunchDuringFinalSigCheck = true;
    sigCheckCount = 0;
    outRunningNow = false;
    outSignatureValid = true;
    await assert.rejects(() => app.restore(outApp), /started running before final restore swap/);
    assert.equal(hashFileSha256(path.join(outApp, 'Contents', 'Resources', 'app.asar')), localizedHash);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('source identity, managed integrity write blocks, and fallback quit identity verification', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'elyx-zh-identity-guard-')));
  const srcApp = path.join(dir, 'OfficialElyx.app');
  const srcAppB = path.join(dir, 'OfficialElyxB.app');
  const outApp = path.join(dir, 'ManagedElyx.app');
  const foreignApp = path.join(dir, 'OtherEditor.app');
  const { asarSha256, headerSha256 } = createSyntheticGuiBundle(srcApp);
  createSyntheticGuiBundle(srcAppB);
  createSyntheticGuiBundle(foreignApp, { bundleId: 'com.example.other' });
  const repoDir = setupGuiTestRepo(dir, asarSha256, headerSha256);

  const runningSet = new Set<string>();
  let patchedBundleValid = true;
  let linkedSourceReplacedByForeign = false;
  let failInspectOnSrc = false;
  const quitPaths: string[] = [];
  const openedPaths: string[] = [];
  const base = createRealValidationPlatform();
  const platform: PlatformAdapter = {
    ...base,
    async inspect(appPath: string) {
      if (failInspectOnSrc && path.resolve(appPath) === path.resolve(srcApp)) {
        throw new Error('app.asar not found inside bundle');
      }
      const id = await base.inspect(appPath);
      if (
        path.resolve(appPath) === path.resolve(foreignApp)
        || (linkedSourceReplacedByForeign && path.resolve(appPath) === path.resolve(srcApp))
      ) {
        return { ...id, bundleId: 'com.example.other' };
      }
      return id;
    },
    async isAppRunning(targetPath: string) {
      return runningSet.has(path.resolve(targetPath));
    },
    async verifyPatchedBundle() {
      return patchedBundleValid
        ? { ok: true, detail: 'ok' }
        : { ok: false, detail: 'modified non-ASAR code resource' };
    },
  };

  try {
    const app = new LocalizationApplication({
      platform,
      txManager: new TransactionManager(path.join(dir, 'private-data')),
      repoRoot: repoDir,
    });
    const service = new GuiService({
      app,
      repoRoot: repoDir,
      desktop: {
        openApp(p) { openedPaths.push(p); },
        revealInFinder() {},
        quitApp(p) { quitPaths.push(p); runningSet.delete(path.resolve(p)); },
      },
    });

    const applied = await service.applyLocalization({ appPath: srcApp, destinationAppPath: outApp });

    // 1. Misselecting managed copy or foreign app must not trigger sourceRunningConflict
    runningSet.add(path.resolve(outApp));
    const misselectedState = await service.getDashboardState(outApp, outApp);
    assert.equal(misselectedState.capabilities.sourceRunningConflict, false);
    assert.equal(misselectedState.capabilities.canQuitManaged, true);
    await assert.rejects(() => service.quitKnownApp('source', outApp), /拒绝通过「退出原版」关闭中文副本/);

    runningSet.clear();
    runningSet.add(path.resolve(foreignApp));
    const foreignState = await service.getDashboardState(foreignApp, outApp);
    assert.equal(foreignState.capabilities.sourceRunningConflict, false);
    assert.equal(foreignState.capabilities.canOpen, true);

    // 2. Damaged managed signature downgrades status AND blocks open, re-apply, and restore under lock
    runningSet.clear();
    patchedBundleValid = false;
    const damagedState = await service.getDashboardState(srcApp, outApp);
    assert.equal(damagedState.managed.liveState, 'modified');
    assert.equal(damagedState.capabilities.canOpen, false);
    await assert.rejects(() => service.openLocalizedApp(srcApp), /没有可打开的正常中文副本/);
    await assert.rejects(
      () => service.applyLocalization({ appPath: srcApp, destinationAppPath: outApp }),
      /受管副本完整性或签名校验未通过/,
    );
    await assert.rejects(
      () =>
        service.restoreOriginal({
          destinationAppPath: outApp,
          expectedTransactionId: applied.result.transactionId,
        }),
      /受管副本完整性或签名校验未通过/,
    );
    assert.deepEqual(openedPaths, []);

    // 3. Consistent single-source conflict derivation under 'modified' + explicit invalid quit path rejection
    runningSet.add(path.resolve(srcApp));
    const modifiedConflictState = await service.getDashboardState(srcAppB, outApp);
    assert.equal(modifiedConflictState.capabilities.sourceRunningConflict, true);
    assert.equal(modifiedConflictState.capabilities.sourceRunningToQuitPath, path.resolve(srcApp));

    patchedBundleValid = true;
    await assert.rejects(
      () => service.quitKnownApp('source', path.join(dir, 'Missing.app')),
      (err: Error & { statusCode?: number }) => err.statusCode === 400,
    );
    await assert.rejects(
      () => service.quitKnownApp('source', outApp),
      (err: Error & { statusCode?: number }) => err.statusCode === 403,
    );
    await assert.rejects(
      () => service.quitKnownApp('source', foreignApp),
      (err: Error & { statusCode?: number }) => err.statusCode === 403,
    );
    assert.deepEqual(quitPaths, []);

    const quitViaValidB = await service.quitKnownApp('source', srcAppB);
    assert.equal(quitViaValidB.quitPath, path.resolve(srcApp));
    assert.deepEqual(quitPaths, [path.resolve(srcApp)]);

    // 4. Fallback quit identity check when app.asar is missing/broken on linked source
    quitPaths.length = 0;
    runningSet.add(path.resolve(srcApp));
    failInspectOnSrc = true;
    // Valid Info.plist (design.elyx.app) -> safely allows quitting running linked source
    const quitFallbackOk = await service.quitKnownApp('source', srcApp);
    assert.equal(quitFallbackOk.quitPath, path.resolve(srcApp));
    assert.deepEqual(quitPaths, [path.resolve(srcApp)]);

    // Foreign Info.plist -> rejects with 403
    quitPaths.length = 0;
    runningSet.add(path.resolve(srcApp));
    fs.writeFileSync(path.join(srcApp, 'Contents', 'Info.plist'), buildInfoPlistXml('com.example.other'));
    await assert.rejects(
      () => service.quitKnownApp('source', srcApp),
      (err: Error & { statusCode?: number }) => err.statusCode === 403 && /拒绝退出非 Elyx 应用/.test(err.message),
    );
    assert.deepEqual(quitPaths, []);

    // Missing Info.plist -> fails safely with 409 asking user to quit manually
    fs.rmSync(path.join(srcApp, 'Contents', 'Info.plist'));
    await assert.rejects(
      () => service.quitKnownApp('source', srcApp),
      (err: Error & { statusCode?: number }) => err.statusCode === 409 && /请手动退出 Elyx/.test(err.message),
    );

    // 5. Linked source replaced on disk by non-Elyx app (with OR without app.asar) must NOT trigger sourceRunningConflict
    fs.writeFileSync(path.join(srcApp, 'Contents', 'Info.plist'), buildInfoPlistXml('com.example.other'));
    failInspectOnSrc = false;
    linkedSourceReplacedByForeign = true;
    const replacedLinkedState = await service.getDashboardState(srcAppB, outApp);
    assert.equal(replacedLinkedState.managed.linkedSourceRunning, false);
    assert.equal(replacedLinkedState.capabilities.sourceRunningConflict, false);
    assert.equal(replacedLinkedState.capabilities.sourceRunningToQuitPath, null);

    // Non-Elyx macOS app without app.asar (inspect fails, Info.plist proves non-Elyx) must NOT falsely block open
    failInspectOnSrc = true;
    const nonAsarForeignState = await service.getDashboardState(srcApp, outApp);
    assert.equal(nonAsarForeignState.capabilities.sourceRunningConflict, false);
    assert.equal(nonAsarForeignState.capabilities.canOpen, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('GUI service serializes desktop ops with jobs, drains them on shutdown, and retries torn dashboard reads', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'elyx-zh-desktop-sync-')));
  const srcApp = path.join(dir, 'OfficialElyx.app');
  const outApp = path.join(dir, 'ManagedElyx.app');
  const { asarSha256, headerSha256 } = createSyntheticGuiBundle(srcApp);
  const repoDir = setupGuiTestRepo(dir, asarSha256, headerSha256);

  let releaseOpenInspect!: () => void;
  let holdInspectOnce = false;
  let inspectHeldEntered!: () => void;
  const inspectHeldReady = new Promise<void>((r) => { inspectHeldEntered = r; });
  const openInspectGate = new Promise<void>((r) => { releaseOpenInspect = r; });
  const events: string[] = [];

  const base = createRealValidationPlatform();
  const platform: PlatformAdapter = {
    ...base,
    async inspect(appPath: string) {
      if (holdInspectOnce && path.resolve(appPath) === path.resolve(srcApp)) {
        holdInspectOnce = false;
        inspectHeldEntered();
        await openInspectGate;
      }
      return base.inspect(appPath);
    },
  };

  try {
    const app = new LocalizationApplication({
      platform,
      txManager: new TransactionManager(path.join(dir, 'private-data')),
      repoRoot: repoDir,
    });
    const service = new GuiService({
      app,
      repoRoot: repoDir,
      desktop: {
        openApp() { events.push('open'); },
        revealInFinder() {},
        quitApp() {},
      },
    });

    const applied = await service.applyLocalization({ appPath: srcApp, destinationAppPath: outApp });

    // 1. In-flight openLocalizedApp blocks concurrent restore (409) and delays beginShutdown() until drained
    holdInspectOnce = true;
    const openPromise = service.openLocalizedApp(srcApp);
    await inspectHeldReady;

    await assert.rejects(
      () =>
        service.restoreOriginal({
          destinationAppPath: outApp,
          expectedTransactionId: applied.result.transactionId,
        }),
      (err: Error & { statusCode?: number }) => err.statusCode === 409,
    );

    const shutdownPromise = service.beginShutdown().then(() => {
      events.push('drained');
    });
    await new Promise((r) => setTimeout(r, 25));
    assert.deepEqual(events, [], 'shutdown must wait for in-flight desktop op');

    releaseOpenInspect();
    await assert.rejects(() => openPromise, (err: Error & { statusCode?: number }) => err.statusCode === 503);
    await shutdownPromise;
    assert.deepEqual(events, ['drained'], 'openApp must NOT run after shutdown began');

    // 2. Torn getDashboardState() caused by concurrent external restore retries to return a consistent snapshot
    const service2 = new GuiService({ app, repoRoot: repoDir });
    let restoreTriggered = false;
    const origCheckRunning = platform.isAppRunning;
    platform.isAppRunning = async (targetPath: string) => {
      if (!restoreTriggered && path.resolve(targetPath) === path.resolve(outApp)) {
        restoreTriggered = true;
        await app.restore(outApp, undefined, applied.result.transactionId);
      }
      return origCheckRunning.call(platform, targetPath);
    };
    const consistentState = await service2.getDashboardState(srcApp, outApp);
    assert.equal(consistentState.managed.liveState, 'none');
    assert.equal(consistentState.capabilities.canOpen, false);
    assert.equal(consistentState.capabilities.canRestore, false);

    // 3. Continuous state mutation across all 3 dashboard attempts must fail with 409 instead of returning torn data
    let txCounter = 0;
    const origTxReader = app.currentManagedTransactionId.bind(app);
    app.currentManagedTransactionId = () => `tx-mutating-${++txCounter}`;
    try {
      await assert.rejects(
        () => service2.getDashboardState(srcApp, outApp),
        (err: Error & { statusCode?: number }) => err.statusCode === 409 && /读取状态时事务持续变化/.test(err.message),
      );
    } finally {
      app.currentManagedTransactionId = origTxReader;
    }
  } finally {
    releaseOpenInspect();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
