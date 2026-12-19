import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { detectBinaryArch, parseMachOArchs } from '../../src/platform/macos/signature.js';

function makeThinMachO(cpuType: number): Buffer {
  const buf = Buffer.alloc(32);
  buf.writeUInt32LE(0xfeedfacf, 0);
  buf.writeUInt32LE(cpuType, 4);
  return buf;
}

function makeFatMachO(cpuTypes: readonly number[], is64 = false): Buffer {
  const entrySize = is64 ? 32 : 20;
  const buf = Buffer.alloc(8 + cpuTypes.length * entrySize);
  buf.writeUInt32BE(is64 ? 0xcafebabf : 0xcafebabe, 0);
  buf.writeUInt32BE(cpuTypes.length, 4);
  cpuTypes.forEach((cpu, idx) => {
    buf.writeUInt32BE(cpu, 8 + idx * entrySize);
  });
  return buf;
}

test('parseMachOArchs and detectBinaryArch parse thin and universal Mach-O binaries without lipo', async () => {
  const ARM64 = 0x0100000c;
  const X86_64 = 0x01000007;

  assert.deepEqual(parseMachOArchs(makeThinMachO(ARM64)), ['arm64']);
  assert.deepEqual(parseMachOArchs(makeThinMachO(X86_64)), ['x86_64']);
  assert.deepEqual(parseMachOArchs(makeFatMachO([X86_64, ARM64], false)), ['x86_64', 'arm64']);
  assert.deepEqual(parseMachOArchs(makeFatMachO([ARM64, X86_64], true)), ['arm64', 'x86_64']);
  assert.throws(() => parseMachOArchs(Buffer.from('NOT_A_MACHO_FILE')), /Unrecognized Mach-O magic/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'elyx-zh-macho-'));
  try {
    const thinArm = path.join(dir, 'thin-arm64');
    const fatBin = path.join(dir, 'universal');
    fs.writeFileSync(thinArm, makeThinMachO(ARM64));
    fs.writeFileSync(fatBin, makeFatMachO([X86_64, ARM64], false));

    assert.equal(await detectBinaryArch(thinArm), 'arm64');
    const expectedUniversal = ['x86_64', 'arm64'].includes(process.arch) ? process.arch : 'x86_64+arm64';
    assert.equal(await detectBinaryArch(fatBin), expectedUniversal);

    if (process.platform === 'darwin' && fs.existsSync('/usr/bin/true')) {
      const trueArch = await detectBinaryArch('/usr/bin/true');
      assert.ok(trueArch === 'arm64' || trueArch === 'x86_64');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
