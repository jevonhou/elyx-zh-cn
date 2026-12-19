import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { PlatformAdapter } from '../../src/core/contracts/index.js';
import { LocalizationApplication } from '../../src/application/index.js';
import { hashFileSha256 } from '../../src/archive/asar.js';
import { startGuiServer } from '../../src/gui/server.js';
import { GuiService } from '../../src/gui/service.js';
import { TransactionManager } from '../../src/transaction/coordinator.js';
import {
  createRealValidationPlatform,
  createSyntheticGuiBundle,
  setupGuiTestRepo,
  waitUntil,
} from './gui-fixtures.js';

function rawHttpRequest(
  port: number,
  reqPath: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method: opts.method ?? 'GET',
        headers: opts.headers ?? {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

test('GUI server enforces loopback host/origin/token security and completes apply -> open -> restore workflow', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'elyx-zh-gui-test-'));
  const srcApp = path.join(dir, 'SourceElyx.app');
  const outApp = path.join(dir, 'ChineseElyx.app');
  const { asarSha256, headerSha256 } = createSyntheticGuiBundle(srcApp);
  const repoDir = setupGuiTestRepo(dir, asarSha256, headerSha256);

  const openedPaths: string[] = [];
  const app = new LocalizationApplication({
    platform: createRealValidationPlatform(),
    txManager: new TransactionManager(path.join(dir, 'private-data')),
    repoRoot: repoDir,
  });
  const service = new GuiService({
    app,
    repoRoot: repoDir,
    desktop: {
      openApp(p) { openedPaths.push(p); },
      revealInFinder() {},
      quitApp() {},
    },
  });

  const server = await startGuiServer({ service });
  try {
    // 1. Rejects non-loopback Host and foreign Origin
    const badHost = await rawHttpRequest(server.port, '/api/state', {
      headers: { host: 'evil.example:8080', 'x-elyx-token': server.sessionToken },
    });
    assert.equal(badHost.status, 403);

    const badOrigin = await rawHttpRequest(server.port, '/api/state', {
      headers: { origin: 'https://evil.example', 'x-elyx-token': server.sessionToken },
    });
    assert.equal(badOrigin.status, 403);

    // 2. Rejects missing/wrong token AND rejects query ?token= on non-SSE endpoints
    const noToken = await fetch(`${server.url}api/state`);
    assert.equal(noToken.status, 401);
    const queryTokenState = await fetch(`${server.url}api/state?token=${encodeURIComponent(server.sessionToken)}`);
    assert.equal(queryTokenState.status, 401);

    // 3. Serves HTML with injected session token, X-Frame-Options: DENY, and CSP frame-ancestors 'none'
    const htmlRes = await fetch(server.url);
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get('x-frame-options'), 'DENY');
    const csp = htmlRes.headers.get('content-security-policy') ?? '';
    assert.ok(csp.includes("default-src 'self'"));
    assert.ok(csp.includes("frame-ancestors 'none'"));
    const html = await htmlRes.text();
    assert.ok(html.includes(server.sessionToken));

    // 4. Rejects oversized JSON body (> 16 KB) and malformed JSON (400)
    const bigRes = await fetch(`${server.url}api/apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Elyx-Token': server.sessionToken },
      body: JSON.stringify({ appPath: 'x'.repeat(20000) }),
    });
    assert.equal(bigRes.status, 413);

    const badJsonRes = await fetch(`${server.url}api/apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Elyx-Token': server.sessionToken },
      body: '{bad-json',
    });
    assert.equal(badJsonRes.status, 400);

    // 4b. SSE /api/events accepts query token, streams progress events, and closes cleanly on server.close()
    const sseChunks: string[] = [];
    const sseReq = http.get(`${server.url}api/events?token=${encodeURIComponent(server.sessionToken)}`, (res) => {
      assert.equal(res.statusCode, 200);
      res.on('data', (chunk: Buffer) => sseChunks.push(chunk.toString('utf8')));
    });

    // 5. Inspect dashboard state -> verify -> apply -> open -> quit-app guards -> restore -> recover
    const authHeaders = { 'Content-Type': 'application/json', 'X-Elyx-Token': server.sessionToken };
    const st1 = (await (
      await fetch(`${server.url}api/state?app=${encodeURIComponent(srcApp)}&out=${encodeURIComponent(outApp)}`, {
        headers: { 'X-Elyx-Token': server.sessionToken },
      })
    ).json()) as { sourceApp: { compatible: boolean }; managed: { liveState: string } };
    assert.equal(st1.sourceApp.compatible, true);
    assert.equal(st1.managed.liveState, 'none');

    const verifyRes = await fetch(`${server.url}api/verify`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ appPath: srcApp }),
    });
    assert.equal(verifyRes.status, 200);
    const verifyJson = (await verifyRes.json()) as { result: { ok: boolean; totalEdits: number } };
    assert.equal(verifyJson.result.ok, true);
    assert.equal(verifyJson.result.totalEdits, 1);

    const progressSteps: number[] = [];
    const unsub = service.subscribe((ev) => {
      if (ev.status === 'running') progressSteps.push(ev.step);
    });

    const applyRes = await fetch(`${server.url}api/apply`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ appPath: srcApp, destinationAppPath: outApp }),
    });
    unsub();
    assert.equal(applyRes.status, 200);
    assert.ok(progressSteps.includes(1) && progressSteps.includes(5));
    assert.ok(sseChunks.join('').includes('event: progress'));

    // Rejects quitting unknown/missing .app path
    const badQuitRes = await fetch(`${server.url}api/quit-app`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ target: 'source', appPath: path.join(dir, 'Missing.app') }),
    });
    assert.equal(badQuitRes.status, 400);

    const openRes = await fetch(`${server.url}api/open-app`, { method: 'POST', headers: authHeaders, body: '{}' });
    assert.equal(openRes.status, 200);
    assert.deepEqual(openedPaths, [fs.realpathSync(outApp)]);

    const stBeforeRestore = (await (
      await fetch(`${server.url}api/state?app=${encodeURIComponent(srcApp)}&out=${encodeURIComponent(outApp)}`, {
        headers: { 'X-Elyx-Token': server.sessionToken },
      })
    ).json()) as { managed: { lastTransactionId: string | null } };
    assert.ok(stBeforeRestore.managed.lastTransactionId);

    const restoreRes = await fetch(`${server.url}api/restore`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        destinationAppPath: outApp,
        expectedTransactionId: stBeforeRestore.managed.lastTransactionId,
      }),
    });
    assert.equal(restoreRes.status, 200);
    assert.equal(hashFileSha256(path.join(outApp, 'Contents', 'Resources', 'app.asar')), asarSha256);

    // 6. After restore, restored unmanaged app remains at outApp -> capabilities must block apply & require choose-dest
    const stAfterRestore = (await (
      await fetch(`${server.url}api/state?app=${encodeURIComponent(srcApp)}&out=${encodeURIComponent(outApp)}`, {
        headers: { 'X-Elyx-Token': server.sessionToken },
      })
    ).json()) as {
      managed: { liveState: string; destinationOccupiedByUnmanaged: boolean };
      capabilities: {
        canApply: boolean;
        primaryAction: { command: string };
      };
    };
    assert.equal(stAfterRestore.managed.liveState, 'none');
    assert.equal(stAfterRestore.managed.destinationOccupiedByUnmanaged, true);
    assert.equal(stAfterRestore.capabilities.canApply, false);
    assert.equal(stAfterRestore.capabilities.primaryAction.command, 'choose-dest');

    // 7. Recover returns structured resolution status
    const recRes = await fetch(`${server.url}api/recover`, { method: 'POST', headers: authHeaders, body: '{}' });
    assert.equal(recRes.status, 200);
    const recJson = (await recRes.json()) as {
      result: { logs: string[]; remainingIncompleteCount: number; allResolved: boolean };
    };
    assert.equal(recJson.result.remainingIncompleteCount, 0);
    assert.equal(recJson.result.allResolved, true);

    sseReq.destroy();
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('GUI server native mode disables HTML routes, aligns linked source running check, and drains shutdown cleanly', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'elyx-zh-gui-native-')));
  const srcAppA = path.join(dir, 'SourceA.app');
  const srcAppB = path.join(dir, 'SourceB.app');
  const outApp = path.join(dir, 'ChineseElyx.app');
  const { asarSha256, headerSha256 } = createSyntheticGuiBundle(srcAppA);
  createSyntheticGuiBundle(srcAppB);
  const repoDir = setupGuiTestRepo(dir, asarSha256, headerSha256);

  let runningPath: string | null = null;
  const platform: PlatformAdapter = createRealValidationPlatform({
    async isAppRunning(targetPath: string) {
      return runningPath !== null && path.resolve(targetPath) === path.resolve(runningPath);
    },
  });

  const app = new LocalizationApplication({
    platform,
    txManager: new TransactionManager(path.join(dir, 'private-data')),
    repoRoot: repoDir,
  });
  const quitPaths: string[] = [];
  const service = new GuiService({
    app,
    repoRoot: repoDir,
    desktop: {
      openApp() {},
      revealInFinder() {},
      quitApp(p) { quitPaths.push(p); runningPath = null; },
    },
  });

  const nativeToken = 'a'.repeat(64);
  const server = await startGuiServer({
    service,
    sessionToken: nativeToken,
    serveWebAssets: false,
  });
  try {
    // 1. Native mode never serves HTML/CSS/JS static assets
    const rootRes = await fetch(server.url);
    assert.equal(rootRes.status, 401);
    const rootAuthed = await fetch(server.url, { headers: { 'X-Elyx-Token': nativeToken } });
    assert.equal(rootAuthed.status, 404);

    // 2. Apply using SourceA, then inspect with SourceB while SourceA is still running
    const headers = { 'Content-Type': 'application/json', 'X-Elyx-Token': nativeToken };
    const applyRes = await fetch(`${server.url}api/apply`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ appPath: srcAppA, destinationAppPath: outApp }),
    });
    assert.equal(applyRes.status, 200);

    runningPath = srcAppA;
    const stateWithB = (await (
      await fetch(`${server.url}api/state?app=${encodeURIComponent(srcAppB)}&out=${encodeURIComponent(outApp)}`, {
        headers: { 'X-Elyx-Token': nativeToken },
      })
    ).json()) as {
      sourceApp: { running: boolean };
      managed: { linkedSourceRunning: boolean };
      capabilities: {
        sourceRunningConflict: boolean;
        sourceRunningToQuitPath: string | null;
        canOpen: boolean;
        primaryAction: { enabled: boolean };
      };
    };
    assert.equal(stateWithB.sourceApp.running, false);
    assert.equal(stateWithB.managed.linkedSourceRunning, true);
    assert.equal(stateWithB.capabilities.sourceRunningConflict, true);
    assert.equal(stateWithB.capabilities.canOpen, false);
    assert.equal(stateWithB.capabilities.primaryAction.enabled, false);
    assert.equal(stateWithB.capabilities.sourceRunningToQuitPath, path.resolve(srcAppA));

    // Quitting source while viewing SourceB resolves and quits SourceA
    const quitRes = await fetch(`${server.url}api/quit-app`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ target: 'source', appPath: srcAppB }),
    });
    assert.equal(quitRes.status, 200);
    assert.deepEqual(quitPaths, [path.resolve(srcAppA)]);

    // 3. Shutdown during an in-flight job drains cleanly and rejects concurrent jobs with 503
    let releaseVerify!: () => void;
    const verifyBlocked = new Promise<void>((resolve) => { releaseVerify = resolve; });
    const slowPlatform: PlatformAdapter = {
      ...platform,
      async verifyOfficialSignature() {
        await verifyBlocked;
        return { ok: true, detail: 'ok' };
      },
    };
    const slowApp = new LocalizationApplication({
      platform: slowPlatform,
      txManager: new TransactionManager(path.join(dir, 'private-data-slow')),
      repoRoot: repoDir,
    });
    const slowService = new GuiService({ app: slowApp, repoRoot: repoDir });
    const slowServer = await startGuiServer({
      service: slowService,
      sessionToken: nativeToken,
      serveWebAssets: false,
    });
    try {
      const inflightVerify = fetch(`${slowServer.url}api/verify`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ appPath: srcAppA }),
      });
      await waitUntil(() => slowService.hasActiveJob(), 5000, 'slow verify job did not start');
      let shutdownCompleted = false;
      const shutdownPromise = fetch(`${slowServer.url}api/shutdown`, {
        method: 'POST',
        headers,
        body: '{}',
      }).then((res) => {
        shutdownCompleted = true;
        return res;
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(shutdownCompleted, false, 'shutdown must wait for active job to drain');
      const rejectedDuringDrain = await fetch(`${slowServer.url}api/verify`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ appPath: srcAppA }),
      });
      assert.equal(rejectedDuringDrain.status, 503);

      releaseVerify();
      const [verifyRes, shutdownRes] = await Promise.all([inflightVerify, shutdownPromise]);
      assert.equal(verifyRes.status, 200);
      assert.equal(shutdownRes.status, 200);
      assert.equal(shutdownCompleted, true);
    } finally {
      await slowServer.close();
    }
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('GUI service detects unmanaged collision under missing state and checks running even when inspect fails', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'elyx-zh-gui-edge-')));
  const srcApp = path.join(dir, 'Source.app');
  const outApp = path.join(dir, 'Managed.app');
  const occupiedApp = path.join(dir, 'Occupied.app');
  const { asarSha256, headerSha256 } = createSyntheticGuiBundle(srcApp);
  createSyntheticGuiBundle(occupiedApp);
  const repoDir = setupGuiTestRepo(dir, asarSha256, headerSha256);

  let failInspect = false;
  let sourceRunning = false;
  const basePlatform = createRealValidationPlatform();
  const platform: PlatformAdapter = {
    ...basePlatform,
    async inspect(appPath: string) {
      if (failInspect && path.resolve(appPath) === path.resolve(srcApp)) {
        throw new Error('simulated inspect error');
      }
      return basePlatform.inspect(appPath);
    },
    async isAppRunning(targetPath: string) {
      return sourceRunning && path.resolve(targetPath) === path.resolve(srcApp);
    },
  };

  try {
    const app = new LocalizationApplication({
      platform,
      txManager: new TransactionManager(path.join(dir, 'private-data')),
      repoRoot: repoDir,
    });
    const service = new GuiService({ app, repoRoot: repoDir });
    await service.applyLocalization({ appPath: srcApp, destinationAppPath: outApp });

    // Case A: inspect fails while source is still running -> running conflict MUST still block open
    failInspect = true;
    sourceRunning = true;
    const stateOnInspectFail = await service.getDashboardState(srcApp, outApp);
    assert.equal(stateOnInspectFail.sourceApp.running, true);
    assert.equal(stateOnInspectFail.managed.linkedSourceRunning, true);
    assert.equal(stateOnInspectFail.capabilities.sourceRunningConflict, true);
    assert.equal(stateOnInspectFail.capabilities.canOpen, false);
    assert.equal(stateOnInspectFail.capabilities.primaryAction.enabled, false);

    // Case B: managed copy is deleted (liveState === 'missing') and user chooses an occupied unmanaged path
    failInspect = false;
    sourceRunning = false;
    fs.rmSync(outApp, { recursive: true, force: true });
    const stateOnMissingOccupied = await service.getDashboardState(srcApp, occupiedApp);
    assert.equal(stateOnMissingOccupied.managed.liveState, 'missing');
    assert.equal(stateOnMissingOccupied.managed.destinationOccupiedByUnmanaged, true);
    assert.equal(stateOnMissingOccupied.capabilities.canApply, false);
    assert.equal(stateOnMissingOccupied.capabilities.primaryAction.command, 'choose-dest');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
