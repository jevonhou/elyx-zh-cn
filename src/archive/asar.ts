import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { extractFile, getRawHeader, uncache } from '@electron/asar';

export interface AsarFileIntegrity {
  algorithm: 'SHA256';
  hash: string;
  blockSize: number;
  blocks: string[];
}

export interface AsarFileNode {
  size?: number;
  offset?: string;
  unpacked?: boolean;
  executable?: boolean;
  link?: string;
  integrity?: AsarFileIntegrity;
  files?: Record<string, AsarFileNode>;
}

export interface AsarFileRecord {
  readonly path: string;
  readonly size: number;
  readonly offset: number | null;
  readonly unpacked: boolean;
  readonly executable: boolean;
  readonly isLink: boolean;
  readonly integrity?: AsarFileIntegrity;
}

export interface AsarRebuildResult {
  readonly newHeaderSha256: string;
  readonly newAsarSha256: string;
  readonly modifiedFiles: readonly string[];
  readonly totalInArchiveFiles: number;
  readonly totalUnpackedFiles: number;
}

const DEFAULT_BLOCK_SIZE = 4 * 1024 * 1024;

function readExactSync(
  fd: number,
  buffer: Buffer,
  offset: number,
  length: number,
  position: number,
  label: string,
): void {
  let totalRead = 0;
  while (totalRead < length) {
    const n = fs.readSync(fd, buffer, offset + totalRead, length - totalRead, position + totalRead);
    if (n <= 0) {
      throw new Error(`Unexpected EOF while reading ${label} (read ${totalRead}/${length} bytes)`);
    }
    totalRead += n;
  }
}

function writeAllSync(fd: number, buffer: Buffer, offset: number, length: number, label: string): void {
  let totalWritten = 0;
  while (totalWritten < length) {
    const n = fs.writeSync(fd, buffer, offset + totalWritten, length - totalWritten);
    if (n <= 0) {
      throw new Error(`Short write while writing ${label} (wrote ${totalWritten}/${length} bytes)`);
    }
    totalWritten += n;
  }
}

function computeFileIntegrity(data: Buffer, blockSize = DEFAULT_BLOCK_SIZE): AsarFileIntegrity {
  const hash = createHash('sha256').update(data).digest('hex');
  const blocks: string[] = [];
  if (data.length === 0) {
    blocks.push(createHash('sha256').update(Buffer.alloc(0)).digest('hex'));
  } else {
    for (let i = 0; i < data.length; i += blockSize) {
      blocks.push(createHash('sha256').update(data.subarray(i, i + blockSize)).digest('hex'));
    }
    // Match @electron/asar's streaming block hash behavior when length is an exact multiple of blockSize
    if (data.length % blockSize === 0) {
      blocks.push(createHash('sha256').update(Buffer.alloc(0)).digest('hex'));
    }
  }
  return { algorithm: 'SHA256', hash, blockSize, blocks };
}

export function hashFileSha256(filePath: string): string {
  const hash = createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    let bytesRead: number;
    while ((bytesRead = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
      hash.update(chunk.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

export class AsarArchiveReader {
  readonly header: AsarFileNode;
  readonly headerString: string;
  readonly headerSha256: string;
  readonly dataOffset: number;
  private readonly records = new Map<string, AsarFileRecord>();

  constructor(readonly asarPath: string) {
    uncache(asarPath);
    const raw = getRawHeader(asarPath);
    this.header = raw.header as AsarFileNode;
    this.headerString = raw.headerString;
    this.headerSha256 = createHash('sha256')
      .update(Buffer.from(this.headerString, 'utf8'))
      .digest('hex');

    const fd = fs.openSync(asarPath, 'r');
    try {
      const hdr = Buffer.alloc(16);
      readExactSync(fd, hdr, 0, 16, 0, `ASAR header (${asarPath})`);
      this.dataOffset = 8 + hdr.readUInt32LE(4);
    } finally {
      fs.closeSync(fd);
    }

    this.indexTree(this.header, '');
  }

  private indexTree(node: AsarFileNode, prefix: string): void {
    if (node.files) {
      for (const [name, child] of Object.entries(node.files)) {
        this.indexTree(child, prefix ? `${prefix}/${name}` : name);
      }
      return;
    }
    this.records.set(prefix, {
      path: prefix,
      size: node.size ?? 0,
      offset: node.offset !== undefined ? Number(node.offset) : null,
      unpacked: Boolean(node.unpacked),
      executable: Boolean(node.executable),
      isLink: node.link !== undefined,
      ...(node.integrity ? { integrity: node.integrity } : {}),
    });
  }

  listFiles(): readonly AsarFileRecord[] {
    return [...this.records.values()];
  }

  getRecord(relPath: string): AsarFileRecord | undefined {
    return this.records.get(relPath);
  }

  readFileBuffer(relPath: string): Buffer {
    const rec = this.records.get(relPath);
    if (!rec) throw new Error(`File not found in ASAR: ${relPath}`);
    if (rec.unpacked) throw new Error(`Cannot read unpacked file from ASAR body: ${relPath}`);
    if (rec.isLink || rec.offset === null) {
      throw new Error(`Unsupported ASAR entry (symlink or missing offset): ${relPath}`);
    }
    const fd = fs.openSync(this.asarPath, 'r');
    try {
      const buf = Buffer.alloc(rec.size);
      if (rec.size > 0) {
        readExactSync(fd, buf, 0, rec.size, this.dataOffset + rec.offset, relPath);
      }
      return buf;
    } finally {
      fs.closeSync(fd);
    }
  }

  readFileUtf8(relPath: string): string {
    return this.readFileBuffer(relPath).toString('utf8');
  }
}

function verifyAllInArchiveIntegrity(
  asarPath: string,
  expectedTotalSize: number,
  expectedHeaderBytes: number,
): void {
  const stat = fs.statSync(asarPath);
  if (stat.size !== expectedTotalSize) {
    throw new Error(
      `Rebuilt ASAR size mismatch: expected ${expectedTotalSize} bytes, got ${stat.size} bytes`,
    );
  }

  const reader = new AsarArchiveReader(asarPath);
  const fd = fs.openSync(asarPath, 'r');
  const ioBuf = Buffer.allocUnsafe(1024 * 1024);

  try {
    for (const rec of reader.listFiles()) {
      if (rec.unpacked || rec.isLink) continue;
      if (rec.offset === null) throw new Error(`Missing offset in rebuilt ASAR: ${rec.path}`);
      const absStart = reader.dataOffset + rec.offset;
      if (absStart < expectedHeaderBytes || absStart + rec.size > stat.size) {
        throw new Error(`Out-of-bounds offset in rebuilt ASAR for ${rec.path}`);
      }
      if (!rec.integrity) continue;

      const fileHash = createHash('sha256');
      let remaining = rec.size;
      let pos = absStart;
      while (remaining > 0) {
        const chunkLen = Math.min(remaining, ioBuf.length);
        readExactSync(fd, ioBuf, 0, chunkLen, pos, `verify:${rec.path}`);
        fileHash.update(ioBuf.subarray(0, chunkLen));
        remaining -= chunkLen;
        pos += chunkLen;
      }
      const actualHash = fileHash.digest('hex');
      if (actualHash !== rec.integrity.hash) {
        throw new Error(
          `Rebuilt ASAR integrity mismatch for ${rec.path}: expected ${rec.integrity.hash}, got ${actualHash}`,
        );
      }
    }
  } finally {
    fs.closeSync(fd);
  }
}

export function rebuildAsarArchive(
  sourceAsarPath: string,
  targetAsarPath: string,
  overrides: ReadonlyMap<string, Buffer>,
): AsarRebuildResult {
  const reader = new AsarArchiveReader(sourceAsarPath);

  for (const relPath of overrides.keys()) {
    const rec = reader.getRecord(relPath);
    if (!rec) throw new Error(`Override target does not exist in ASAR: ${relPath}`);
    if (rec.unpacked) {
      throw new Error(`Refusing to modify protected unpacked resource: ${relPath}`);
    }
    if (rec.isLink || rec.offset === null) {
      throw new Error(`Refusing to modify unsupported ASAR link entry: ${relPath}`);
    }
  }

  const newMeta = structuredClone(reader.header) as AsarFileNode;
  const copyPlan: {
    readonly relPath: string;
    readonly sourceOffset: number | null;
    readonly size: number;
    readonly overrideBuf?: Buffer;
  }[] = [];

  let cursor = 0;
  let totalInArchiveFiles = 0;
  let totalUnpackedFiles = 0;
  const modifiedFiles: string[] = [];

  function walk(node: AsarFileNode, prefix: string): void {
    if (node.files) {
      for (const [name, child] of Object.entries(node.files)) {
        walk(child, prefix ? `${prefix}/${name}` : name);
      }
      return;
    }
    if (node.unpacked) {
      totalUnpackedFiles++;
      return;
    }
    if (node.link !== undefined) {
      return;
    }
    if (node.offset === undefined) {
      throw new Error(`ASAR entry missing offset: ${prefix}`);
    }

    totalInArchiveFiles++;
    const origOffset = Number(node.offset);
    const origSize = node.size ?? 0;
    const overrideBuf = overrides.get(prefix);

    if (overrideBuf !== undefined) {
      modifiedFiles.push(prefix);
      node.offset = String(cursor);
      node.size = overrideBuf.length;
      if (node.integrity) {
        node.integrity = computeFileIntegrity(overrideBuf, node.integrity.blockSize);
      }
      copyPlan.push({
        relPath: prefix,
        sourceOffset: null,
        size: overrideBuf.length,
        overrideBuf,
      });
      cursor += overrideBuf.length;
    } else {
      node.offset = String(cursor);
      node.size = origSize;
      copyPlan.push({
        relPath: prefix,
        sourceOffset: reader.dataOffset + origOffset,
        size: origSize,
      });
      cursor += origSize;
    }
  }

  walk(newMeta, '');

  const newJsonStr = JSON.stringify(newMeta);
  const newJsonBuf = Buffer.from(newJsonStr, 'utf8');
  const padLen = (4 - (newJsonBuf.length % 4)) % 4;
  const paddedJson = padLen > 0 ? Buffer.concat([newJsonBuf, Buffer.alloc(padLen)]) : newJsonBuf;

  const hdr = Buffer.alloc(16);
  hdr.writeUInt32LE(4, 0);
  hdr.writeUInt32LE(8 + paddedJson.length, 4);
  hdr.writeUInt32LE(4 + paddedJson.length, 8);
  hdr.writeUInt32LE(newJsonBuf.length, 12);

  const headerTotalBytes = 16 + paddedJson.length;
  const expectedTotalSize = headerTotalBytes + cursor;
  const tmpPath = `${targetAsarPath}.tmp-${process.pid}-${Date.now()}`;
  const srcFd = fs.openSync(sourceAsarPath, 'r');
  const dstFd = fs.openSync(tmpPath, 'w');
  const ioBuf = Buffer.allocUnsafe(1024 * 1024);

  try {
    writeAllSync(dstFd, hdr, 0, hdr.length, 'asar-pickle-header');
    writeAllSync(dstFd, paddedJson, 0, paddedJson.length, 'asar-json-header');

    for (const item of copyPlan) {
      if (item.overrideBuf !== undefined) {
        if (item.overrideBuf.length > 0) {
          writeAllSync(dstFd, item.overrideBuf, 0, item.overrideBuf.length, item.relPath);
        }
      } else if (item.size > 0 && item.sourceOffset !== null) {
        let remaining = item.size;
        let readPos = item.sourceOffset;
        while (remaining > 0) {
          const toRead = Math.min(remaining, ioBuf.length);
          readExactSync(srcFd, ioBuf, 0, toRead, readPos, item.relPath);
          writeAllSync(dstFd, ioBuf, 0, toRead, item.relPath);
          remaining -= toRead;
          readPos += toRead;
        }
      }
    }
    fs.fsyncSync(dstFd);
  } catch (err) {
    fs.closeSync(dstFd);
    fs.closeSync(srcFd);
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }

  fs.closeSync(dstFd);
  fs.closeSync(srcFd);

  // Verify COMPLETE rebuilt archive (modified + unmodified files) BEFORE publishing to targetAsarPath
  try {
    verifyAllInArchiveIntegrity(tmpPath, expectedTotalSize, headerTotalBytes);
    uncache(tmpPath);
    for (const [relPath, expectedBuf] of overrides.entries()) {
      const extracted = extractFile(tmpPath, relPath);
      if (!extracted.equals(expectedBuf)) {
        throw new Error(`ASAR cross-verification mismatch on modified file: ${relPath}`);
      }
    }
    uncache(tmpPath);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }

  fs.renameSync(tmpPath, targetAsarPath);
  uncache(targetAsarPath);

  const verifiedHeader = getRawHeader(targetAsarPath);
  const newHeaderSha256 = createHash('sha256')
    .update(Buffer.from(verifiedHeader.headerString, 'utf8'))
    .digest('hex');
  const newAsarSha256 = hashFileSha256(targetAsarPath);

  return {
    newHeaderSha256,
    newAsarSha256,
    modifiedFiles,
    totalInArchiveFiles,
    totalUnpackedFiles,
  };
}
