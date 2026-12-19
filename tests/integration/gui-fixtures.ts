import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AppIdentity,
  DestinationCheckResult,
  ManagedInstallRef,
  PlatformAdapter,
  RestoreTargetCheckResult,
  StagingBundleLayout,
} from '../../src/core/contracts/index.js';
import { AsarArchiveReader, hashFileSha256 } from '../../src/archive/asar.js';
import { DEFAULT_PROFILE_ID } from '../../src/gui/service.js';
import { MacOsPlatformAdapter } from '../../src/platform/macos/index.js';

export function buildInfoPlistXml(bundleId = 'design.elyx.app', version = '1.0.1'): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>${bundleId}</string>
  <key>CFBundleShortVersionString</key>
  <string>${version}</string>
  <key>CFBundleVersion</key>
  <string>${version}</string>
  <key>CFBundleExecutable</key>
  <string>Elyx</string>
</dict>
</plist>
`;
}

export function createSyntheticGuiBundle(
  appDir: string,
  options?: { readonly bundleId?: string },
): { asarSha256: string; headerSha256: string } {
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
      'package.json': {
        size: pkg.length,
        offset: '0',
        integrity: { algorithm: 'SHA256', hash: sha(pkg), blockSize: 4194304, blocks: [sha(pkg)] },
      },
      src: {
        files: {
          main: {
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
      out: {
        files: {
          renderer: {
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
  fs.writeFileSync(path.join(appDir, 'Contents', 'Info.plist'), buildInfoPlistXml(options?.bundleId));
  fs.writeFileSync(path.join(sigDir, 'CodeResources'), 'SIG');

  const reader = new AsarArchiveReader(asarPath);
  return { asarSha256: hashFileSha256(asarPath), headerSha256: reader.headerSha256 };
}

export function setupGuiTestRepo(dir: string, asarSha256: string, headerSha256: string): string {
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(path.join(repoDir, 'locales', 'zh-CN'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'profiles'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'glossary'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'schemas'), { recursive: true });
  fs.copyFileSync('schemas/locale.schema.json', path.join(repoDir, 'schemas', 'locale.schema.json'));
  fs.copyFileSync('schemas/profile.schema.json', path.join(repoDir, 'schemas', 'profile.schema.json'));
  fs.copyFileSync('glossary/protected.json', path.join(repoDir, 'glossary', 'protected.json'));
  fs.writeFileSync(path.join(repoDir, 'package.json'), '{}');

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
    path.join(repoDir, 'profiles', `${DEFAULT_PROFILE_ID}.json`),
    JSON.stringify({
      schemaVersion: 1,
      profileId: DEFAULT_PROFILE_ID,
      target: {
        bundleId: 'design.elyx.app',
        version: '1.0.1',
        build: '1.0.1',
        os: 'darwin',
        arch: 'arm64',
        asarSha256,
        headerSha256,
      },
      rules: [
        {
          messageId: 'menu.file',
          surface: 'menu',
          astRole: 'menu-label',
          logicalTarget: 'main/application-menu/ApplicationMenuTemplate.ts',
          sourceDigest: createHash('sha256').update('File').digest('hex'),
          expectedMatches: 1,
        },
      ],
    }),
  );
  return repoDir;
}

export function createRealValidationPlatform(overrides: Partial<PlatformAdapter> = {}): PlatformAdapter {
  const realMac = new MacOsPlatformAdapter();
  return {
    os: 'darwin',
    async inspect(appPath: string): Promise<AppIdentity> {
      const resolved = path.resolve(appPath);
      const asarPath = path.join(resolved, 'Contents', 'Resources', 'app.asar');
      const executablePath = path.join(resolved, 'Contents', 'MacOS', 'Elyx');
      const plistPath = path.join(resolved, 'Contents', 'Info.plist');
      const reader = new AsarArchiveReader(asarPath);
      const bundleId = (await realMac.readBundleId(resolved)) ?? 'design.elyx.app';
      return {
        bundleId,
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
    async readBundleId(appPath: string): Promise<string | null> {
      return realMac.readBundleId(appPath);
    },
    async isAppRunning() {
      return false;
    },
    async verifyOfficialSignature() {
      return { ok: true, detail: 'ok' };
    },
    async verifyPatchedBundle() {
      return { ok: true, detail: 'ok' };
    },
    async validateDestinationPath(
      src: string,
      dst: string,
      managed: ManagedInstallRef | null,
    ): Promise<DestinationCheckResult> {
      return realMac.validateDestinationPath(src, dst, managed);
    },
    async validateRestoreTarget(req: string | undefined, managed: ManagedInstallRef): Promise<RestoreTargetCheckResult> {
      return realMac.validateRestoreTarget(req, managed);
    },
    async validateRecoveryDestination(dst: string, src: string) {
      return realMac.validateRecoveryDestination(dst, src);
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
    async restoreSnapshotIntoStaging(
      target: string,
      snapDir: string,
      stagingDir: string,
      txId: string,
    ): Promise<StagingBundleLayout> {
      const stg = path.join(stagingDir, `${txId}.app`);
      fs.cpSync(target, stg, { recursive: true });
      fs.copyFileSync(path.join(snapDir, 'app.asar'), path.join(stg, 'Contents', 'Resources', 'app.asar'));
      return { stagingAppPath: stg, asarPath: path.join(stg, 'Contents', 'Resources', 'app.asar') };
    },
    async syncIntegrity() {},
    async finalizeSignature() {},
    async movePath(a: string, b: string) {
      fs.mkdirSync(path.dirname(b), { recursive: true });
      fs.renameSync(a, b);
    },
    async removePath(t: string) {
      fs.rmSync(t, { recursive: true, force: true });
    },
    pathExists(t: string) {
      return fs.existsSync(t);
    },
    ...overrides,
  };
}

export async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 5000,
  message = 'Timed out waiting for condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(message);
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}
