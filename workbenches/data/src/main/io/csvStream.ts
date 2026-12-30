import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import type { ImportPreview } from '@host/src/shared/types/workspace';

type Batch = ImportPreview['sample'];
type RecordData = { position: number; cells: string[]; bytes: number };
const blockSize = 64 * 1024;
const recordLimit = 256 * 1024;

export class CsvInputError extends Error {}

async function fileOperation<T>(read: () => Promise<T>) {
  try { return await read(); }
  catch { throw new CsvInputError('无法读取 CSV 文件，请核对文件与权限。'); }
}

// The delimiters are ASCII bytes, so a split UTF-8 sequence stays in the field
// buffer until the entire field is available. Only the file's initial BOM is removed.
function records() {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const field = Buffer.allocUnsafe(recordLimit);
  let length = 0, bytes = 0, line = 1, position = 1;
  let cells: string[] = [];
  let state: 'start' | 'plain' | 'quoted' | 'closed' = 'start';
  let cr = false;
  const invalid = (why: string) => new CsvInputError('CSV 第 ' + position + ' 行' + why + '。');

  function endField() {
    if (cells.length >= 256) throw invalid('超过 256 列');
    try { cells.push(decoder.decode(field.subarray(0, length))); }
    catch { throw invalid('不是有效的 UTF-8 文本'); }
    length = 0;
    state = 'start';
  }

  function* consume(chunk: Buffer): Generator<RecordData> {
    for (const byte of chunk) {
      if (byte === 0) throw invalid('包含 NUL 字符');
      if (cr) {
        cr = false;
        if (byte !== 10) throw invalid('换行格式错误');
      }
      if (byte === 13) {
        cr = true;
        if (state !== 'quoted') continue;
      }
      if (byte === 10) {
        line++;
        if (state !== 'quoted') {
          endField();
          yield { position, cells, bytes };
          cells = [];
          position = line;
          bytes = 0;
          continue;
        }
      }
      if (++bytes > recordLimit) throw invalid('超过 256 KiB');
      if (byte === 34) {
        if (state === 'start') state = 'quoted';
        else if (state === 'quoted') state = 'closed';
        else if (state === 'closed') {
          field[length++] = byte;
          state = 'quoted';
        } else throw invalid('引号格式错误');
      } else if (byte === 44 && state !== 'quoted') {
        endField();
      } else {
        if (state === 'closed') throw invalid('引号格式错误');
        if (state === 'start') state = 'plain';
        field[length++] = byte;
      }
    }
  }

  function finish() {
    if (cr || state === 'quoted') throw invalid('引号或换行格式错误');
    return consume(bytes ? Buffer.from('\n') : Buffer.alloc(0));
  }
  return { consume, finish };
}

export async function scanCsv(filePath: string, signal: AbortSignal,
  visit: (batch: Batch, fields: string[]) => Promise<void>, guard?: () => void
): Promise<{digest: string; total: number; fields: string[]; bytes: number}> {
  const check = () => {
    signal.throwIfAborted();
    guard?.();
  };
  check();
  const hash = createHash('sha256');
  const parser = records();
  let fields: string[] | undefined;
  let total = 0, bytes = 0;
  let batch: Batch = [];
  let batchBytes = 0;
  async function flush(names: string[]) {
    if (!batch.length) return;
    check();
    await visit(batch, [...names]);
    check();
    batch = [];
    batchBytes = 0;
  }
  const initial = await fileOperation(() => lstat(filePath, { bigint: true }));
  if (!initial.isFile()) throw new CsvInputError('请选择普通 CSV 文件。');
  if (initial.size > 1024n ** 3n) throw new CsvInputError('CSV 文件超过 1 GiB。');
  const changed = '读取期间 CSV 文件已变化，请重新预览。';
  const verify = (current: typeof initial, device = initial.dev) => {
    if (!current.isFile() || current.dev !== device || current.ino !== initial.ino ||
        current.size !== initial.size || current.mtimeNs !== initial.mtimeNs || current.ctimeNs !== initial.ctimeNs) {
      throw new CsvInputError(changed);
    }
  };
  check();
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const file = await fileOperation(() => open(filePath, flags));
  let completed = false;
  try {
    const opened = await fileOperation(() => file.stat({ bigint: true }));
    // In Electron's Windows runtime lstat can report dev=0 while fstat returns
    // the volume serial. Keep both identities and verify the path via a new handle.
    const missingVolume = process.platform === 'win32' && initial.dev === 0n && opened.dev !== 0n;
    const device = missingVolume ? opened.dev : initial.dev;
    verify(opened, device);
    const block = Buffer.allocUnsafe(blockSize);
    for (;;) {
      check();
      // Fill a whole block even on short reads, including a potentially split initial BOM.
      const wanted = Math.min(blockSize, Number(initial.size) - bytes);
      let bytesRead = 0;
      while (bytesRead < wanted) {
        const read = await fileOperation(() => file.read(block, bytesRead, wanted - bytesRead));
        check();
        if (!read.bytesRead) throw new CsvInputError(changed);
        bytesRead += read.bytesRead;
      }
      const chunk = block.subarray(0, bytesRead);
      hash.update(chunk);
      const bom = !bytes && chunk[0] === 0xef && chunk[1] === 0xbb && chunk[2] === 0xbf;
      bytes += bytesRead;
      for (const row of bytesRead ? parser.consume(bom ? chunk.subarray(3) : chunk) : parser.finish()) {
        if (!fields) {
          if (row.cells.some(name => !name.trim())) throw new CsvInputError('CSV 第 1 行包含空列名。');
          if (new Set(row.cells).size !== row.cells.length) throw new CsvInputError('CSV 第 1 行包含重复列名。');
          fields = row.cells;
          continue;
        }
        if (row.cells.length !== fields.length) {
          throw new CsvInputError('CSV 第 ' + row.position + ' 行列数与表头不一致。');
        }
        // Include the maximum record separator cost in the batch budget.
        const size = row.bytes + 2;
        if (batchBytes + size > 1024 * 1024) await flush(fields);
        const values = Object.fromEntries(fields.map((name, i) => [name, row.cells[i]]));
        batch.push({ position: row.position, values });
        batchBytes += size;
        total++;
        if (batch.length === 128) await flush(fields);
      }
      if (!bytesRead) break;
    }
    if (!fields) throw new CsvInputError('CSV 第 1 行缺少表头。');
    await flush(fields);
    // A visitor can wait on network I/O while the selected path is replaced.
    verify(await fileOperation(() => file.stat({ bigint: true })), device);
    verify(await fileOperation(() => lstat(filePath, { bigint: true })));
    if (missingVolume) {
      check();
      const current = await fileOperation(() => open(filePath, flags));
      try { verify(await fileOperation(() => current.stat({ bigint: true })), device); }
      finally { await fileOperation(() => current.close()); }
    }
    completed = true;
  } finally {
    try { await file.close(); }
    catch { if (completed) throw new CsvInputError('未能正常关闭 CSV 文件。'); }
  }
  check();
  return { digest: hash.digest('hex'), total, fields, bytes };
}
