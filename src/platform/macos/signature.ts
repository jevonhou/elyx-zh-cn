import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { StagingBundleLayout } from '../../core/contracts/index.js';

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

export function readInfoPlist(appPath: string): ParsedInfoPlist {
  const plistPath = path.join(appPath, 'Contents', 'Info.plist');
  const raw = execFileSync('plutil', ['-convert', 'json', '-o', '-', plistPath], {
    encoding: 'utf8',
  });
  return JSON.parse(raw) as ParsedInfoPlist;
}

export function detectBinaryArch(executablePath: string): string {
  const out = execFileSync('lipo', ['-archs', executablePath], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  const archs = out.split(/\s+/).filter(Boolean);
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

export function readEntitlementsXmlStrict(appPath: string): string | null {
  const xml = execFileSync('codesign', ['-d', '--entitlements', '-', '--xml', appPath], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const trimmed = xml.trim();
  if (trimmed.length === 0) return null;
  if (!trimmed.includes('<plist') || !trimmed.includes('</plist>')) {
    throw new Error(`Malformed entitlements XML returned for ${appPath}`);
  }
  return trimmed;
}

export function verifyOfficialBundleSignature(
  appPath: string,
): { readonly ok: boolean; readonly detail: string } {
  try {
    execFileSync('codesign', ['--verify', '--deep', '--strict', '--verbose=2', appPath], {
      stdio: 'pipe',
    });
    const infoOut = execFileSync('/bin/sh', ['-c', 'codesign -dvv "$1" 2>&1', '_', appPath], {
      encoding: 'utf8',
    });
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

export function verifyPatchedBundleSignature(
  appPath: string,
): { readonly ok: boolean; readonly detail: string } {
  try {
    execFileSync('codesign', ['--verify', '--deep', '--strict', appPath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, detail: 'codesign --verify --deep --strict passed' };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

export function syncPlistAsarIntegrity(layout: StagingBundleLayout, newHeaderSha256: string): void {
  const plistPath = path.join(layout.stagingAppPath, 'Contents', 'Info.plist');
  const current = readInfoPlist(layout.stagingAppPath);
  if (!current.ElectronAsarIntegrity?.['Resources/app.asar']) {
    return;
  }

  execFileSync(
    '/usr/libexec/PlistBuddy',
    ['-c', `Set :ElectronAsarIntegrity:Resources/app.asar:hash ${newHeaderSha256}`, plistPath],
    { stdio: 'pipe' },
  );

  const verified = readInfoPlist(layout.stagingAppPath);
  const actual = verified.ElectronAsarIntegrity?.['Resources/app.asar']?.hash;
  if (actual !== newHeaderSha256) {
    throw new Error(
      `Info.plist ElectronAsarIntegrity sync failed: expected ${newHeaderSha256}, got ${String(actual)}`,
    );
  }
}

export function resignOuterBundlePreservingEntitlements(layout: StagingBundleLayout): void {
  // Read original entitlements directly from the frozen staging bundle BEFORE re-signing it
  const originalXml = readEntitlementsXmlStrict(layout.stagingAppPath);
  const tmpEntPath = path.join(os.tmpdir(), `elyx-zh-ent-${process.pid}-${Date.now()}.plist`);
  try {
    const args = ['--force', '--sign', '-'];
    if (originalXml !== null) {
      fs.writeFileSync(tmpEntPath, originalXml, 'utf8');
      args.push('--entitlements', tmpEntPath);
    }
    args.push(layout.stagingAppPath);
    execFileSync('codesign', args, { stdio: 'pipe' });

    const signedXml = readEntitlementsXmlStrict(layout.stagingAppPath);
    const beforeNorm = originalXml ? normalizeEntitlementsXml(originalXml) : '';
    const afterNorm = signedXml ? normalizeEntitlementsXml(signedXml) : '';
    if (beforeNorm !== afterNorm) {
      throw new Error('Re-signed bundle entitlements do not match original entitlements');
    }
  } finally {
    fs.rmSync(tmpEntPath, { force: true });
  }
}
