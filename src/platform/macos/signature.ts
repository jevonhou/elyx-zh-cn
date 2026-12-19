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

const CPU_TYPE_X86_64 = 0x01000007;
const CPU_TYPE_ARM64 = 0x0100000c;

function cpuTypeToArch(cpuType: number): string | null {
  if (cpuType === CPU_TYPE_ARM64) return 'arm64';
  if (cpuType === CPU_TYPE_X86_64) return 'x86_64';
  return null;
}

export function parseMachOArchs(header: Buffer): string[] {
  if (header.length < 8) {
    throw new Error('Binary header too small to be a valid Mach-O executable');
  }
  const magicBE = header.readUInt32BE(0);
  const magicLE = header.readUInt32LE(0);

  // Thin Mach-O (32-bit or 64-bit)
  if (magicLE === 0xfeedface || magicLE === 0xfeedfacf) {
    const arch = cpuTypeToArch(header.readUInt32LE(4));
    if (!arch) throw new Error(`Unsupported Mach-O CPU type: 0x${header.readUInt32LE(4).toString(16)}`);
    return [arch];
  }
  if (magicBE === 0xfeedface || magicBE === 0xfeedfacf) {
    const arch = cpuTypeToArch(header.readUInt32BE(4));
    if (!arch) throw new Error(`Unsupported Mach-O CPU type: 0x${header.readUInt32BE(4).toString(16)}`);
    return [arch];
  }

  // Universal / Fat Mach-O (32-bit 0xcafebabe or 64-bit 0xcafebabf)
  const isFat32BE = magicBE === 0xcafebabe;
  const isFat32LE = magicLE === 0xcafebabe;
  const isFat64BE = magicBE === 0xcafebabf;
  const isFat64LE = magicLE === 0xcafebabf;
  if (isFat32BE || isFat32LE || isFat64BE || isFat64LE) {
    const isBE = isFat32BE || isFat64BE;
    const entrySize = (isFat64BE || isFat64LE) ? 32 : 20;
    const nArch = isBE ? header.readUInt32BE(4) : header.readUInt32LE(4);
    if (nArch === 0 || nArch > 64) {
      throw new Error(`Invalid Mach-O universal slice count: ${nArch}`);
    }
    const needed = 8 + nArch * entrySize;
    if (header.length < needed) {
      throw new Error(`Truncated Mach-O universal header (need ${needed} bytes, got ${header.length})`);
    }
    const archs: string[] = [];
    for (let i = 0; i < nArch; i += 1) {
      const offset = 8 + i * entrySize;
      const cpuType = isBE ? header.readUInt32BE(offset) : header.readUInt32LE(offset);
      const arch = cpuTypeToArch(cpuType);
      if (arch && !archs.includes(arch)) archs.push(arch);
    }
    if (archs.length === 0) {
      throw new Error('Universal Mach-O executable contains no supported macOS architectures');
    }
    return archs;
  }

  throw new Error(`Unrecognized Mach-O magic: 0x${magicBE.toString(16)}`);
}

export async function detectBinaryArch(executablePath: string): Promise<string> {
  const fh = await fs.promises.open(executablePath, 'r');
  try {
    const buf = Buffer.alloc(4096);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const archs = parseMachOArchs(buf.subarray(0, bytesRead));
    if (archs.length === 1) return archs[0]!;
    if (archs.includes(process.arch)) return process.arch;
    return archs.join('+');
  } finally {
    await fh.close();
  }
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
