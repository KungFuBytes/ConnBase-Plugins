import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdtemp, open, rmdir, unlink, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deserialize, serialize } from 'node:v8';
import { ComparisonError } from '@host/src/shared/utils/comparisonRows';

interface Block { offset: number; length: number; count: number }
interface Part {
  bytes: number;
  count: number;
  pending: Buffer[];
  size: number;
  blocks: Block[];
}

// Only lengths and file offsets stay in the index. Each file has a fresh, memory-only key.
// AES-GCM authenticates a block at its original position, including its record count.
export class ComparisonSpool<T> {
  private readonly key = randomBytes(32);
  private readonly parts = new Map<number, Part>();
  private offset = 0;
  private bytes = 0;
  private closed = false;

  private constructor(private dir: string, private file: FileHandle, private limit: number) {}

  static async create<T>(limit: number) {
    const dir = await mkdtemp(join(tmpdir(), 'connbase-compare-'));
    try {
      return new ComparisonSpool<T>(dir, await open(join(dir, 'blocks'), 'wx+', 0o600), limit);
    } catch (error) {
      await rmdir(dir);
      throw error;
    }
  }

  async append(index: number, row: T, input = false) {
    const data = serialize(row);
    const size = 4 + data.length;
    const part: Part = this.parts.get(index) ?? { bytes: 0, count: 0, pending: [], size: 0, blocks: [] };
    if (input && size > 65536) throw new ComparisonError('单行编码超过 64 KiB，全表对比已停止。');
    if (input && (part.bytes + size > 8 * 1024 * 1024 || part.count >= 16_000)) {
      throw new ComparisonError('主键分区超过 8 MiB 或 16,000 行，已停止对比。');
    }
    if (this.bytes + size > this.limit) throw new ComparisonError('全表对比超过临时存储上限，未生成结果。');
    const header = Buffer.allocUnsafe(4);
    header.writeUInt32LE(data.length);
    part.pending.push(header, data);
    part.bytes += size;
    part.count++;
    part.size += size;
    this.bytes += size;
    this.parts.set(index, part);
    if (part.size >= 32768 || part.pending.length >= 512) await this.flushPart(part);
  }

  private async flushPart(part: Part) {
    if (!part.size) return;
    const count = part.pending.length / 2;
    const offset = this.offset;
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(offset + '/' + count));
    const data = cipher.update(Buffer.concat(part.pending));
    cipher.final();
    const block = Buffer.concat([iv, cipher.getAuthTag(), data]);
    const { bytesWritten } = await this.file.write(block, 0, block.length, offset);
    if (bytesWritten !== block.length) throw new ComparisonError('临时文件写入不完整，已停止对比。');
    part.blocks.push({ offset, count, length: bytesWritten });
    this.offset += bytesWritten;
    part.size = 0;
    part.pending = [];
  }

  async flush() {
    for (const part of this.parts.values()) await this.flushPart(part);
  }

  async *blocks(index: number, skip = 0, take = Infinity, hits?: Uint8Array): AsyncGenerator<T[]> {
    const part = this.parts.get(index);
    if (!part) return;
    let cursor = 0;
    for (const { offset, count, length } of part.blocks) {
      if (take === 0) return;
      const mask = hits?.subarray(cursor, cursor + count);
      cursor += count;
      const matches = mask ? mask.reduce((sum, value) => sum + value, 0) : count;
      if (skip >= matches) { skip -= matches; continue; }
      const block = Buffer.allocUnsafe(length);
      const { bytesRead } = await this.file.read(block, 0, length, offset);
      if (length !== bytesRead) throw new ComparisonError('临时文件读取不完整，请重新对比。');
      const cipher = createDecipheriv('aes-256-gcm', this.key, block.subarray(0, 12));
      cipher.setAAD(Buffer.from(offset + '/' + count));
      cipher.setAuthTag(block.subarray(12, 28));
      const data = cipher.update(block.subarray(28));
      cipher.final();
      const rows: T[] = [];
      let at = 0;
      for (let i = 0; i < count; i++) {
        const length = data.readUInt32LE(at);
        at += 4;
        if (mask && !mask[i]) { at += length; continue; }
        if (skip > 0) skip--;
        else if (take > 0) {
          rows.push(deserialize(data.subarray(at, at + length)));
          take--;
        }
        at += length;
      }
      yield rows;
    }
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.key.fill(0);
    this.parts.clear();
    try { await this.file.close(); }
    finally {
      await unlink(join(this.dir, 'blocks'));
      await rmdir(this.dir);
    }
  }
}
