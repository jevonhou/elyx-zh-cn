import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { LocalizationApplication } from '../../src/application/index.js';
import { GuiService } from '../../src/gui/service.js';
import { MacOsPlatformAdapter } from '../../src/platform/macos/index.js';
import { TransactionManager } from '../../src/transaction/coordinator.js';
import { createSyntheticGuiBundle, setupGuiTestRepo } from './gui-fixtures.js';

test('real CLI --native stdin handshake disables web routes and exits cleanly on SIGTERM', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'elyx-zh-cli-native-'));
  const token = 'b'.repeat(64);
  const cliEntry = path.resolve('dist/src/cli/index.js');
  const child = spawn(process.execPath, [cliEntry, 'gui', '--no-open', '--native'], {
    cwd: process.cwd(),
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  try {
    child.stdin.write(`${JSON.stringify({ sessionToken: token })}\n`);
    child.stdin.end();

    const ready = await new Promise<{ url: string; port: number }>((resolve, reject) => {
      let stdoutBuf = '';
      let stderrBuf = '';
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for ELYX_ZH_NATIVE_READY. stderr=${stderrBuf}`));
      }, 10000);
      child.stderr.on('data', (chunk: Buffer) => {
        stderrBuf += chunk.toString('utf8');
      });
      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8');
        const match = stdoutBuf.match(/ELYX_ZH_NATIVE_READY=(\{[^\n]+\})/);
        if (match?.[1]) {
          clearTimeout(timer);
          resolve(JSON.parse(match[1]) as { url: string; port: number });
        }
      });
      child.once('exit', (code, sig) => {
        clearTimeout(timer);
        reject(new Error(`CLI exited early (code=${code}, sig=${sig}). stderr=${stderrBuf}`));
      });
    });

    assert.ok(ready.url.startsWith('http://127.0.0.1:'));
    assert.ok(ready.port > 0);

    const noTokenRoot = await fetch(ready.url);
    assert.equal(noTokenRoot.status, 401);
    const authedRoot = await fetch(ready.url, { headers: { 'X-Elyx-Token': token } });
    assert.equal(authedRoot.status, 404);
    const authedIcon = await fetch(`${ready.url}icon.png`, { headers: { 'X-Elyx-Token': token } });
    assert.equal(authedIcon.status, 404);

    const missingSrc = path.join(dir, 'MissingElyx.app');
    const tempOut = path.join(dir, 'OutElyx.app');
    const stateRes = await fetch(
      `${ready.url}api/state?app=${encodeURIComponent(missingSrc)}&out=${encodeURIComponent(tempOut)}`,
      { headers: { 'X-Elyx-Token': token } },
    );
    assert.equal(stateRes.status, 200);
    const stateJson = (await stateRes.json()) as { capabilities: { primaryAction: { command: string } } };
    assert.ok(typeof stateJson.capabilities.primaryAction.command === 'string');

    const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for CLI exit after SIGTERM')), 10000);
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    });
    child.kill('SIGTERM');
    const exitResult = await exitPromise;
    assert.equal(exitResult.signal, null);
    assert.equal(exitResult.code, 0);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('real CLI --native process drains active job cleanly across duplicate SIGTERM signals', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'elyx-zh-cli-drain-'));
  const srcApp = path.join(dir, 'SourceElyx.app');
  const { asarSha256, headerSha256 } = createSyntheticGuiBundle(srcApp);
  const repoDir = setupGuiTestRepo(dir, asarSha256, headerSha256);
  const token = 'c'.repeat(64);
  const runnerScript = path.join(dir, 'run-native.mjs');
  const cliUrl = `file://${path.resolve('dist/src/cli/index.js')}`;
  const appUrl = `file://${path.resolve('dist/src/application/index.js')}`;
  const asarUrl = `file://${path.resolve('dist/src/archive/asar.js')}`;
  const txUrl = `file://${path.resolve('dist/src/transaction/coordinator.js')}`;

  fs.writeFileSync(
    runnerScript,
    `
import path from 'node:path';
import { runCli } from ${JSON.stringify(cliUrl)};
import { LocalizationApplication } from ${JSON.stringify(appUrl)};
import { AsarArchiveReader, hashFileSha256 } from ${JSON.stringify(asarUrl)};
import { TransactionManager } from ${JSON.stringify(txUrl)};

const platform = {
  os: 'darwin',
  async inspect(appPath) {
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
    process.stdout.write('ELYX_ZH_TEST_VERIFY_ENTERED\\n');
    await new Promise((r) => setTimeout(r, 250));
    return { ok: true, detail: 'ok' };
  },
  async verifyPatchedBundle() { return { ok: true, detail: 'ok' }; },
  async validateDestinationPath(_s, d) { return { ok: true, existingManaged: false, canonicalDestination: path.resolve(d) }; },
  async validateRestoreTarget(r, m) { return { ok: true, canonicalDestination: path.resolve(r ?? m.destinationAppPath) }; },
  async validateRecoveryDestination() { return { ok: true }; },
  async createSnapshot() {},
  async verifySnapshot() { return { ok: true, detail: 'ok' }; },
  async createStagingCopy() { throw new Error('unused'); },
  async restoreSnapshotIntoStaging() { throw new Error('unused'); },
  async syncIntegrity() {},
  async finalizeSignature() {},
  async movePath() {},
  async removePath() {},
  pathExists() { return false; },
};

await runCli(['gui', '--no-open', '--native'], () => new LocalizationApplication({
  platform,
  txManager: new TransactionManager(${JSON.stringify(path.join(dir, 'private-data'))}),
  repoRoot: ${JSON.stringify(repoDir)},
}));
`,
  );

  const child = spawn(process.execPath, [runnerScript], {
    cwd: process.cwd(),
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  try {
    child.stdin.write(`${JSON.stringify({ sessionToken: token })}\n`);
    child.stdin.end();

    let verifyEntered!: () => void;
    const verifyEnteredPromise = new Promise<void>((resolve) => {
      verifyEntered = resolve;
    });

    const ready = await new Promise<{ url: string; port: number }>((resolve, reject) => {
      let stdoutBuf = '';
      let stderrBuf = '';
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for ready. stderr=${stderrBuf}`)), 10000);
      child.stderr.on('data', (chunk: Buffer) => {
        stderrBuf += chunk.toString('utf8');
      });
      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8');
        if (stdoutBuf.includes('ELYX_ZH_TEST_VERIFY_ENTERED')) {
          verifyEntered();
        }
        const match = stdoutBuf.match(/ELYX_ZH_NATIVE_READY=(\{[^\n]+\})/);
        if (match?.[1]) {
          clearTimeout(timer);
          resolve(JSON.parse(match[1]) as { url: string; port: number });
        }
      });
      child.once('exit', (code, sig) => {
        clearTimeout(timer);
        reject(new Error(`Runner exited early (code=${code}, sig=${sig}). stderr=${stderrBuf}`));
      });
    });

    const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for draining CLI exit')), 10000);
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    });

    const headers = { 'Content-Type': 'application/json', 'X-Elyx-Token': token };
    const inflightVerify = fetch(`${ready.url}api/verify`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ appPath: srcApp }),
    });

    // Deterministic readiness wait: wait until verify actually enters verifyOfficialSignature
    await Promise.race([
      verifyEnteredPromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Timed out waiting for verify job to enter execution')), 5000),
      ),
    ]);
    child.kill('SIGTERM');
    child.kill('SIGTERM');

    const rejectedDuringDrain = await fetch(`${ready.url}api/verify`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ appPath: srcApp }),
    });
    assert.equal(rejectedDuringDrain.status, 503);

    const verifyRes = await inflightVerify;
    assert.equal(verifyRes.status, 200);
    const exitResult = await exitPromise;
    assert.equal(exitResult.signal, null);
    assert.equal(exitResult.code, 0);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('real MacOsPlatformAdapter yields to event loop during verifyOnly so concurrent calls receive 409', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'elyx-zh-real-async-'));
  const srcApp = path.join(dir, 'RealSubprocElyx.app');
  const { asarSha256, headerSha256 } = createSyntheticGuiBundle(srcApp);
  // Copy a real Mach-O binary so lipo succeeds and execution reaches async codesign --verify
  fs.copyFileSync('/usr/bin/true', path.join(srcApp, 'Contents', 'MacOS', 'Elyx'));
  const repoDir = setupGuiTestRepo(dir, asarSha256, headerSha256);

  try {
    const app = new LocalizationApplication({
      platform: new MacOsPlatformAdapter(),
      txManager: new TransactionManager(path.join(dir, 'private-data')),
      repoRoot: repoDir,
    });
    const service = new GuiService({ app, repoRoot: repoDir });

    let observedActiveInsideLoop = false;
    let concurrentStatus: number | null = null;
    const unsub = service.subscribe((ev) => {
      if (ev.status === 'running' && ev.step === 1) {
        setImmediate(() => {
          if (service.hasActiveJob()) {
            observedActiveInsideLoop = true;
            void service.verifyOnly(srcApp).catch((err: Error & { statusCode?: number }) => {
              concurrentStatus = err.statusCode ?? null;
            });
          }
        });
      }
    });

    await service.verifyOnly(srcApp);
    unsub();
    assert.equal(observedActiveInsideLoop, true, 'real MacOsPlatformAdapter must yield to the event loop while activeJob is set');
    assert.equal(concurrentStatus, 409, 'concurrent job during real async platform work must receive 409');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
