import { lstat, open } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { crc32 } from 'node:zlib';
import type { LocalBinlogPreview, LocalBinlogRow, LocalTransaction } from '@host/src/shared/types/localBinlog';
import { BinlogError, check, Cursor, readImage, readTable } from './binlogColumns';

const MiB = 1024 * 1024;
const MAX_BYTES = 1024 * MiB;
const MAX_EVENT = 32 * MiB;
const HEADER = 19;
const CRC_SIZE = 4;
const FORMAT = 15;
const XID = 16;
const TABLE_MAP = 19;
const WRITE = 30, UPDATE = 31, DELETE = 32;

function readFormat(data: Buffer) {
  const fields = new Cursor(data);
  check(fields.uint(2) === 4, '仅支持 Binlog v4');
  const version = fields.take(50).toString('latin1').split('\0')[0];
  check(/^8\.\d+\.\d+[\w.+-]*$/.test(version), '仅支持 MySQL 8 原始日志');
  fields.take(4);
  check(fields.uint() === HEADER, '不支持此事件头');
  const lengths = fields.take(fields.left - 1);
  check(lengths[TABLE_MAP - 1] === 8 && [WRITE,UPDATE,DELETE].every(event => lengths[event - 1] === 10),
    '不支持此表映射或行事件版本');
  check(fields.uint() === 1, '仅支持开启 CRC32 的日志');
  return version;
}

function queryType(input: Cursor) {
  input.take(8);
  const dbLength = input.uint();
  input.take(2);
  input.take(input.uint(2) + dbLength);
  check(input.uint() === 0);
  if (input.left === 5 && input.take(5).equals(Buffer.from('BEGIN'))) return 'BEGIN';
  return 'OTHER';
}

type Read = (position: number, length: number) => Promise<Buffer>;

/** Validate the entire file for every window. A partial transaction never contributes a result. */
async function scan(length: number, file: string, read: Read, ensureActive: () => void,
  firstRow: number, verify?: (digest: string) => void) {
  check(length <= MAX_BYTES, '文件超过 1 GiB 扫描上限');
  check(Number.isSafeInteger(firstRow) && firstRow >= 0 && firstRow < 1_000_000, '行范围无效');
  check(length > 4 && (await read(0, 4)).readUInt32LE() === 0x6e6962fe, '请选择完整、未加密的 MySQL 原始 Binlog 文件');
  const digest = verify ? createHash('sha256') : undefined;
  const preview: LocalBinlogPreview = {
    file, size: length, version: '', events: 0, rowEvents: 0, missing: 0, otherQueries: 0, rows: [],
    totalRows: 0, firstRow, transactions: [],
  };
  let position = 4;
  let cells = 0, visibleCells = 0, textSize = 0, columns = 0;
  let transaction: LocalTransaction | undefined;
  let full = false;
  let closed = false;
  const tables = new Map<number, ReturnType<typeof readTable>>();
  function count(row: LocalBinlogRow, tx: LocalTransaction) {
    let width = 0, characters = 0;
    for (const image of [row.before, row.after]) {
      if (!image) continue;
      width += image.length;
      for (const field of image) {
        if (field === undefined) { preview.missing++; tx.missing++; }
        else if (field) characters += field.length;
      }
    }
    cells += width;
    check(cells <= 8_000_000, '全文件超过 800 万个镜像单元格');
    check(characters <= 8 * MiB, '单行超过 8 Mi 字符的预览上限');
    tx.rows++;
    tx.counts[row.operation]++;
    if (preview.totalRows++ < firstRow || full) return;
    visibleCells += width;
    textSize += characters;
    full = preview.rows.length >= 10000 || visibleCells > 120000 || textSize > 8 * MiB;
    if (!full) preview.rows.push(row);
  }
  try {
    while (position < length) {
      if (preview.events % 128 === 0) {
        await setImmediate();
        ensureActive();
      }
      check(!closed, '日志结束后还有额外数据');
      check(++preview.events <= 500000, '超过 50 万个事件扫描上限');
      check(position + HEADER <= length, '事件头已截断');
      const headerBytes = await read(position, HEADER);
      const header = new Cursor(headerBytes);
      const timestamp = header.uint(4);
      const type = header.uint();
      const serverId = header.uint(4);
      const size = header.uint(4);
      const endPosition = header.uint(4);
      const flags = header.uint(2);
      check(size >= HEADER + CRC_SIZE && endPosition === position + size && endPosition <= length,
        '事件长度或位置异常，文件可能已截断');
      check(position === 4 ? type === FORMAT : type !== FORMAT, '缺少开头的格式事件或文件被拼接');
      check(type !== FORMAT || !(flags & 1), '日志仍在写入或未正常关闭，请选择轮换后的文件');
      check(size <= MAX_EVENT, '单事件超过 32 MiB 扫描上限');
      const event = await read(position, size);
      check(headerBytes.equals(event.subarray(0, HEADER)), '文件在读取时发生变化');
      check(crc32(event.subarray(0, size - CRC_SIZE)) === event.readUInt32LE(size - CRC_SIZE),
        'CRC32 校验失败');
      digest?.update(event);
      const data = event.subarray(HEADER, size - CRC_SIZE);
      const input = new Cursor(data);
      switch (type) {
        case FORMAT:
          preview.version = readFormat(data);
          break;
        case 2: // QUERY_EVENT. Never retain SQL text or infer affected rows from statements.
          check(!transaction, '暂不支持事务中的语句事件');
          if (queryType(input) === 'BEGIN') {
            check(preview.transactions.length < 20000, '事务数超过 2 万个扫描上限');
            transaction = { start: position, firstRow: preview.totalRows, rows: 0, rowEvents: 0,
              counts: { INSERT: 0, UPDATE: 0, DELETE: 0 }, missing: 0, end: 0, xid: '' };
          }
          else preview.otherQueries++;
          break;
        case TABLE_MAP: {
          check(transaction, '表映射缺少事务起点');
          const table = readTable(input);
          columns += table.columns.length;
          check(columns <= 1_000_000 && tables.size < 1024, '表映射超过扫描上限');
          check(!tables.has(table.id), '语句内表映射重复');
          tables.set(table.id, table);
          break;
        }
        case WRITE: case UPDATE: case DELETE: {
          const table = tables.get(input.uint(6));
          check(transaction && table, '缺少同一条语句的表映射');
          const rowFlags = input.uint(2);
          input.take(input.uint(2) - 2);
          const width = input.length();
          check(width === table.columns.length, '行事件与表映射列数不匹配');
          const included = input.take(Math.ceil(width / 8));
          const updated = type === UPDATE ? input.take(included.length) : included;
          const {database, table: name, columns, labels} = table;
          const operation = type === WRITE ? 'INSERT' : type === UPDATE ? 'UPDATE' : 'DELETE';
          let ordinal = 0;
          check(input.left > 0, '行事件为空');
          preview.rowEvents++;
          transaction.rowEvents++;
          while (input.left) {
            if (preview.totalRows % 256 === 255) {
              await setImmediate();
              ensureActive();
            }
            check(preview.totalRows < 1_000_000, '超过 100 万行扫描上限');
            const row: LocalBinlogRow = {
              database, table: name, columns: labels, operation, position, endPosition,
              timestamp, serverId, ordinal: ++ordinal, transaction: preview.transactions.length,
            };
            if (type !== WRITE) row.before = readImage(input, columns, included);
            if (type !== DELETE) row.after = readImage(input, columns, updated);
            count(row, transaction);
          }
          if (rowFlags & 1) tables.clear(); // STMT_END_F
          break;
        }
        case XID: {
          check(transaction && !tables.size && input.left === 8, '事务或行事件未完整结束');
          transaction.xid = input.take(8).readBigUInt64LE().toString();
          transaction.end = endPosition;
          preview.transactions.push(transaction);
          transaction = undefined;
          break;
        }
        case 3: case 4: // STOP, ROTATE
          closed = true;
          break;
        case 29: // ROWS_QUERY
          break;
        case 33: case 34: case 35: case 41: // GTID, ANONYMOUS_GTID, PREVIOUS_GTIDS, GTID_TAGGED
          check(!transaction, '事务边界不完整');
          break;
        case 39: throw new BinlogError('暂不支持部分 JSON 行更新');
        case 40: throw new BinlogError('暂不支持压缩事务');
        default: throw new BinlogError('暂不支持事件类型 ' + type);
      }
      position = endPosition;
    }
    check(!transaction && !tables.size, '事务未结束或日志已截断');
    check(closed, '未找到日志轮换或停止标志，请使用已正常关闭的完整文件');
  } catch (error) {
    const pending = transaction ? '。未确认事务起点 ' + transaction.start + '，已解析 ' + transaction.rows +
      ' 行，缺少完整提交证据，不计为已提交。' : '';
    if (error instanceof BinlogError) throw new BinlogError('位置 ' + position + ' · ' + error.message + pending);
    throw error;
  }
  check(firstRow === 0 || firstRow < preview.totalRows, '请求的行超出已校验的文件范围');
  for (const row of preview.rows) row.xid = preview.transactions[row.transaction].xid;
  if (digest && verify) verify(digest.digest('hex'));
  return preview;
}

export function decodeBinlog(bytes: Buffer, file: string, ensureActive = () => {}, firstRow = 0) {
  return scan(bytes.length, file, async (pos, n) => bytes.subarray(pos, pos + n), ensureActive, firstRow);
}

/** Called with a native picker result only. Keep the path and raw bytes inside the host. */
export async function readLocalBinlog(path: string, ensureActive = () => {}, firstRow = 0,
  verify?: (digest: string) => void) {
  check(!/^[\\/]{2}/.test(path), '请选择本地普通文件');
  try {
    const original = await lstat(path,{bigint:true});
    check(original.isFile(), '请选择本地普通文件');
    check(original.size <= BigInt(MAX_BYTES), '文件超过 1 GiB 扫描上限');
    const handle = await open(path, 'r');
    try {
      const stat = await handle.stat({bigint:true});
      // Electron on Windows can report 0 for a path's volume id. Compare
      // path identity before and after reading, and device ids between handles.
      const same = (info:typeof stat) => info.isFile() && stat.isFile() && info.ino===stat.ino &&
        info.size===stat.size && info.mtimeNs===stat.mtimeNs && info.birthtimeNs===stat.birthtimeNs;
      check(same(original) && (original.dev===stat.dev || (process.platform==='win32' && original.dev===0n)),
        '文件在打开时发生变化');
      const length = Number(stat.size);
      let bytes = Buffer.alloc(0), base = 0;
      const read: Read = async (pos, n) => {
        if (pos < base || pos + n > base + bytes.length) {
          base = pos;
          bytes = Buffer.alloc(Math.min(length - pos, Math.max(n, MiB)));
          let offset = 0;
          while (offset < bytes.length) {
            ensureActive();
            const { bytesRead } = await handle.read(bytes, offset, Math.min(bytes.length - offset, MiB), base + offset);
            check(bytesRead > 0, '文件读取不完整');
            offset += bytesRead;
          }
        }
        return bytes.subarray(pos - base, pos - base + n);
      };
      const preview = await scan(length, basename(path), read, ensureActive, firstRow, verify);
      const current = await handle.stat({bigint:true});
      const after = await lstat(path,{bigint:true});
      check(same(current) && current.dev===stat.dev && same(after) && after.dev===original.dev, '文件在读取时发生变化');
      return preview;
    } finally { await handle.close(); }
  } catch (error) {
    if (error instanceof BinlogError) throw error;
    throw new BinlogError('未能读取或处理本地日志，请核对文件、读取权限和工作区状态');
  }
}
