import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { StagingBundleLayout } from '../../core/contracts/index.js';

const execFileAsync = promisify(execFile);
const EXEC_OPTS = { encoding: 'utf8' as const, maxBuffer: 16 * 1024 * 1024 };

export interface PlistIntegrityEntry {
  algorithm?: string;
  hash?: string;
}

export interface ParsedInfoPlist {
  CFBundleIdentifier?: string;
  CFBundleShortVersionString?: string;
  CFBundleVersion?: string;
  CFBundleExecutable?: string;
  ElectronAsarIntegrity?: Record<string, PlistIntegrityEntry>;
}

export async function readInfoPlist(appPath: string): Promise<ParsedInfoPlist> {
  const plistPath = path.join(appPath, 'Contents', 'Info.plist');
  const { stdout } = await execFileAsync('plutil', ['-convert', 'json', '-o', '-', plistPath], EXEC_OPTS);
  return JSON.parse(stdout) as ParsedInfoPlist;
}

export async function detectBinaryArch(executablePath: string): Promise<string> {
  const { stdout } = await execFileAsync('lipo', ['-archs', executablePath], EXEC_OPTS);
  const archs = stdout.trim().split(/\s+/).filter(Boolean);
  if (archs.length === 0) {
    throw new Error(`lipo returned empty architecture list for ${executablePath}`);
  }
  if (archs.length === 1) return archs[0]!;
  if (archs.includes(process.arch)) return process.arch;
  return archs.join('+');
}

function normalizeEntitlementsXml(xml: string): string {
  return xml.replace(/\r\n/g, '\n').replace(/>\s+</g, '><').trim();
}

export async function readEntitlementsXmlStrict(appPath: string): Promise<string | null> {
  const { stdout } = await execFileAsync('codesign', ['-d', '--entitlements', '-', '--xml', appPath], EXEC_OPTS);
  const trimmed = stdout.trim();
  if (trimmed.length === 0) return null;
  if (!trimmed.includes('<plist') || !trimmed.includes('</plist>')) {
    throw new Error(`Malformed entitlements XML returned for ${appPath}`);
  }
  return trimmed;
}

export async function verifyOfficialBundleSignature(
  appPath: string,
): Promise<{ readonly ok: boolean; readonly detail: string }> {
  try {
    await execFileAsync('codesign', ['--verify', '--deep', '--strict', '--verbose=2', appPath], EXEC_OPTS);
    const { stdout, stderr } = await execFileAsync('codesign', ['-dvv', appPath], EXEC_OPTS);
    const infoOut = `${stdout}\n${stderr}`;
    if (/^Signature=adhoc$/im.test(infoOut) || !/^Authority=Developer ID Application:/m.test(infoOut)) {
      return { ok: false, detail: 'Source bundle is not signed with an official Developer ID Application certificate' };
    }
    if (!/^TeamIdentifier=9K8D889JNZ$/m.test(infoOut) || !/^Identifier=design\.elyx\.app$/m.test(infoOut)) {
      return { ok: false, detail: 'Source bundle signer identity does not match official Elyx publisher (9K8D889JNZ / design.elyx.app)' };
    }
    return { ok: true, detail: 'Official Elyx Apple Developer ID signature verified' };
  } catch (err) {
    return {
      ok: false,
      detail: `Official signature verification failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export async function verifyPatchedBundleSignature(
  appPath: string,
): Promise<{ readonly ok: boolean; readonly detail: string }> {
  try {
    await execFileAsync('codesign', ['--verify', '--deep', '--strict', appPath], EXEC_OPTS);
    return { ok: true, detail: 'codesign --verify --deep --strict passed' };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

export async function syncPlistAsarIntegrity(layout: StagingBundleLayout, newHeaderSha256: string): Promise<void> {
  const plistPath = path.join(layout.stagingAppPath, 'Contents', 'Info.plist');
  const current = await readInfoPlist(layout.stagingAppPath);
  if (!current.ElectronAsarIntegrity?.['Resources/app.asar']) {
    return;
  }

  await execFileAsync(
    '/usr/libexec/PlistBuddy',
    ['-c', `Set :ElectronAsarIntegrity:Resources/app.asar:hash ${newHeaderSha256}`, plistPath],
    EXEC_OPTS,
  );

  const verified = await readInfoPlist(layout.stagingAppPath);
  const actual = verified.ElectronAsarIntegrity?.['Resources/app.asar']?.hash;
  if (actual !== newHeaderSha256) {
    throw new Error(
      `Info.plist ElectronAsarIntegrity sync failed: expected ${newHeaderSha256}, got ${String(actual)}`,
    );
  }
}

export async function resignOuterBundlePreservingEntitlements(layout: StagingBundleLayout): Promise<void> {
  // Read original entitlements directly from the frozen staging bundle BEFORE re-signing it
  const originalXml = await readEntitlementsXmlStrict(layout.stagingAppPath);
  const tmpEntPath = path.join(os.tmpdir(), `elyx-zh-ent-${process.pid}-${Date.now()}.plist`);
  try {
    const args = ['--force', '--sign', '-'];
    if (originalXml !== null) {
      fs.writeFileSync(tmpEntPath, originalXml, 'utf8');
      args.push('--entitlements', tmpEntPath);
    }
    args.push(layout.stagingAppPath);
    await execFileAsync('codesign', args, EXEC_OPTS);

    const signedXml = await readEntitlementsXmlStrict(layout.stagingAppPath);
    const beforeNorm = originalXml ? normalizeEntitlementsXml(originalXml) : '';
    const afterNorm = signedXml ? normalizeEntitlementsXml(signedXml) : '';
    if (beforeNorm !== afterNorm) {
      throw new Error('Re-signed bundle entitlements do not match original entitlements');
    }
  } finally {
    fs.rmSync(tmpEntPath, { force: true });
  }
}
