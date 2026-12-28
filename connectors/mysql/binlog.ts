import { BINLOG_SCAN_MAX_EVENTS, type BinlogAccess, type BinlogEvent, type BinlogFile, type BinlogGroup,
  type BinlogPage, type BinlogPageInput, type BinlogProbe, type BinlogProbeError, type BinlogReader, type BinlogReport,
  type BinlogScanAccess, type BinlogScanInput, type BinlogScanProgress } from '../../sdk/binlog';

type Row = Record<string, unknown>;
interface BinlogSource {
  showBinaryLogs(): Promise<Row[]>;
  showBinlogEvents(file: string, position: number, limit: number): Promise<Row[]>;
}
type TableMap = Map<string, { database: string; table: string; position: number }>;

/** A range owns its lookup state. Refreshes and arbitrary jumps in other tabs cannot change it. */
class BinlogCursor {
  readonly tables: TableMap = new Map();
  readonly sources = new WeakMap<BinlogEvent, number>();
}

/** Only messages generated locally may be returned with a partial report. */
class BinlogReadError extends Error {
  constructor(message:string, readonly code: BinlogProbeError = 'read-failed') { super(message); }
}

const MAX_POSITION = 0xffffffff;
const MAX_INFO = 4096;
const disconnected = 'MySQL 连接已断开或已切换，请重新连接后刷新日志列表。';
const missingFile = '日志文件已轮换、已清理或不在列表中，请刷新日志列表后重选。';

function queryError(error: unknown, privilege: 'REPLICATION CLIENT' | 'REPLICATION SLAVE'): Error {
  const { errno, code, message } = (error ?? {}) as { errno?: number; code?: string; message?: string };
  if (errno === 1227 || errno === 1142 || code === 'ER_SPECIFIC_ACCESS_DENIED_ERROR') {
    return new BinlogReadError('当前账号没有读取权限，请确认 ' + privilege + ' 授权或切换连接。',
      privilege === 'REPLICATION CLIENT' ? 'list-denied' : 'read-denied');
  }
  if (errno === 1381 || code === 'ER_NO_BINARY_LOGGING') {
    return new BinlogReadError('该 MySQL 实例未开启二进制日志，请确认 log_bin 配置。', 'disabled');
  }
  if (errno === 1373 || code === 'ER_UNKNOWN_TARGET_BINLOG' || /target log|log file not found/i.test(message ?? '')) {
    return new BinlogReadError(missingFile, 'expired');
  }
  if (errno === 1220 || errno === 1236 || code === 'ER_ERROR_WHEN_EXECUTING_COMMAND') {
    return new BinlogReadError('日志位置无效或文件已轮换，请刷新日志列表并从有效的事件位置重新读取。', 'expired');
  }
  if (code === 'PROTOCOL_SEQUENCE_TIMEOUT' || code === 'ETIMEDOUT') {
    return new BinlogReadError('读取日志超时，请检查连接或减小每页事件数量。', 'timeout');
  }
  if (code === 'ER_ACCESS_DENIED_ERROR' || errno === 1045) {
    return new BinlogReadError('MySQL 身份验证失败，请检查连接配置后重新连接。', 'authentication');
  }
  if (/^(?:ECONN|EPIPE|ENOTFOUND|PROTOCOL_)/.test(code ?? '') || /not active|pool is closed/i.test(message ?? '')) {
    return new BinlogReadError(disconnected, 'connection');
  }
  // Do not propagate raw driver errors, which can include credentials and SQL.
  const label = Number.isInteger(errno) ? '（MySQL ' + errno + '）' : '';
  return new BinlogReadError('读取二进制日志失败' + label + '，请检查服务器状态及日志配置。',
    privilege === 'REPLICATION CLIENT' ? 'list-failed' : 'read-failed');
}

function validateBinlogRequest({ file, position, limit }: BinlogPageInput): void {
  // mysql2 formats SHOW using the text protocol. Exclude quotes and path syntax
  // even when the server has NO_BACKSLASH_ESCAPES enabled.
  if (typeof file !== 'string' || file.length > 512 ||
      !/^[\p{L}\p{M}\p{N}_.@ -]+\.\d+$/u.test(file) || file.includes('..')) {
    throw new Error('日志文件名无效，请从列表中选择。');
  }
  if (!Number.isSafeInteger(position) || position < 4 || position > MAX_POSITION) {
    throw new Error('日志位置必须是 4 至 4294967295 之间的整数。');
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
    throw new Error('每页事件数量必须是 1 至 500 之间的整数。');
  }
}

function numeric(value: unknown): number {
  const result = Number(value);
  if (value == null || !Number.isSafeInteger(result) || result < 0 || result > MAX_POSITION) {
    throw new Error('MySQL 返回了无效的事件位置或服务器标识。');
  }
  return result;
}

function decode(row: Row, tables: TableMap, cursor?:BinlogCursor): BinlogEvent {
  const raw = String(row.Info ?? '');
  const info = raw.length > MAX_INFO ? raw.slice(0, MAX_INFO) + '…（已截断）' : raw;
  const event: BinlogEvent = {
    position: numeric(row.Pos),
    endPosition: numeric(row.End_log_pos),
    serverId: numeric(row.Server_id),
    eventType: String(row.Event_type),
    info,
  };
  const kind = event.eventType.toLowerCase();
  const id = /^table_id:\s*(\d+)\b/i.exec(info)?.[1];
  const key = event.serverId + ':' + id;
  if (kind === 'table_map' && id) {
    const names = /^table_id:\s*\d+\s+\(([^.]+)\.([^.]+)\)$/i.exec(info.trim());
    tables.delete(key);
    if (names && names[1].length<=128 && names[2].length<=128) {
      const table = { database: names[1], table: names[2] };
      Object.assign(event, table);
      if (tables.size < 1024) tables.set(key, {...table, position:event.position});
    }
  } else if (/^(write|delete|(?:partial_)?update)_rows(?:_v1)?$/.test(kind)) {
    event.operation = kind.startsWith('write') ? 'INSERT' : kind.startsWith('delete') ? 'DELETE' : 'UPDATE';
    const table = id ? tables.get(key) : undefined;
    if (table) {
      event.database = table.database;
      event.table = table.table;
      cursor?.sources.set(event, table.position);
    }
    if (/\bSTMT_END_F\b/.test(info)) tables.clear();
  } else if (kind === 'query') {
    tables.clear();
    // Statement logging can contain arbitrary SQL. Recognize only leading DML.
    const op = /^\s*(?:use\s+(?:\x60[^\x60]+\x60|[^\s;]+)\s*;\s*)?(insert|update|delete)\b/i.exec(info)?.[1];
    if (op) event.operation = op.toUpperCase() as BinlogEvent['operation'];
  } else if (['xid', 'gtid', 'anonymous_gtid', 'rotate', 'format_desc', 'stop'].includes(kind)) {
    tables.clear();
  }
  return event;
}

function validate(request:BinlogScanInput) {
  validateBinlogRequest(request);
  if (!Number.isSafeInteger(request.endPosition) || request.endPosition <= request.position ||
      request.endPosition > 0xffffffff) {
    throw new Error('结束位置必须是大于起始位置且不超过 4294967295 的整数。');
  }
  if (!Number.isSafeInteger(request.maxEvents) || request.maxEvents < 1 || request.maxEvents > BINLOG_SCAN_MAX_EVENTS) {
    throw new Error('扫描上限必须是 1 至 50000 之间的整数。');
  }
}

/** Every adapter owns its file allowlist and page cursors. No connection pool is shared. */
export function createBinlogReader(adapter: BinlogSource): BinlogReader {
  let listings: Set<string> | undefined;
  const cache = new Map<string, TableMap>();

  async function list(access: BinlogAccess): Promise<BinlogFile[]> {
    access.assertCurrent();
    const rows = await adapter.showBinaryLogs().catch((err) => {
      throw queryError(err, 'REPLICATION CLIENT');
    });
    access.assertCurrent();
    const files = rows.map(({ Log_name: name, File_size }) => {
      const size = Number(File_size);
      if (typeof name !== 'string' || !name || !Number.isSafeInteger(size) || size < 0) {
        throw new Error('无法解析 MySQL 返回的日志文件信息。');
      }
      return { name, size };
    });
    listings = new Set(files.map(f => f.name));
    cache.clear();
    return files;
  }

  async function eventRows(file:string, position:number, limit:number, access:BinlogAccess) {
    access.assertCurrent();
    if (!listings) await list(access);
    access.assertCurrent();
    if (!listings?.has(file)) throw new BinlogReadError(missingFile, 'expired');
    const rows = await adapter.showBinlogEvents(file, position, limit).catch((err) => {
      throw queryError(err, 'REPLICATION SLAVE');
    });
    access.assertCurrent();
    if (rows.some(row => row.Log_name !== file)) throw new BinlogReadError(missingFile, 'expired');
    return rows;
  }

  async function probe(access: BinlogAccess): Promise<BinlogProbe> {
    let files: BinlogFile[];
    try {
      files = await list(access);
    } catch (error) {
      return {ok:false, code:error instanceof BinlogReadError ? error.code : 'list-failed'};
    }
    const file = files.filter(item => item.size > 4).at(-1)?.name;
    if (!file) return {ok:false, code:'empty'};
    await access.authorize();
    try {
      // A normal page reads one extra event. The probe never fetches or decodes that extra event.
      validateBinlogRequest({file, position:4, limit:1});
      const rows = await eventRows(file, 4, 1, access);
      if (!rows.length) return {ok:false, code:'empty'};
      if (rows.length !== 1 || numeric(rows[0].Pos) !== 4) return {ok:false, code:'read-failed'};
      return {ok:true, files};
    } catch (error) {
      return {ok:false, code:error instanceof BinlogReadError ? error.code : 'read-failed'};
    }
  }

  async function read(request: BinlogPageInput, access: BinlogAccess, cursor?: BinlogCursor): Promise<BinlogPage> {
    if (!request || typeof request !== 'object') throw new Error('缺少日志读取参数。');
    validateBinlogRequest(request);
    const { file, position, limit } = request;
    // Fetch one more event to distinguish a full final page from a real continuation.
    const rows = await eventRows(file, position, limit + 1, access);
    let previous = position;
    let previousEnd = 0;
    for (const [index, row] of rows.entries()) {
      const pos = numeric(row.Pos);
      if ((!index && pos !== position) || pos < previous) {
        throw new BinlogReadError('日志起始位置不匹配或顺序异常，请刷新后重选有效位置。', 'expired');
      }
      // Compressed transactions can share Pos. Only compare boundaries between whole groups.
      if (cursor && pos !== previous && previousEnd && pos !== previousEnd)
        throw new BinlogReadError('事件位置不连续，请刷新后重新核对文件。','expired');
      if (pos !== previous) previousEnd = 0;
      previousEnd = Math.max(previousEnd, numeric(row.End_log_pos));
      previous = pos;
    }
    let count = Math.min(rows.length, limit);
    if (rows.length > count) {
      // A compressed transaction can expand to several entries at one coordinate.
      // Never split such a group across two FROM queries or loop on the same Pos.
      const boundary = numeric(rows[count].Pos);
      while (count > 0 && numeric(rows[count - 1].Pos) === boundary) count--;
      if (!count || boundary <= position) {
        throw new BinlogReadError('多个事件共享日志位置，无法继续分页。请增大每页数量或用 mysqlbinlog 查看该事务。');
      }
    }
    const nextPosition = rows.length > count ? numeric(rows[count].Pos) : null;
    const tables: TableMap = cursor?.tables ?? new Map(cache.get(file + ':' + position));
    const events = rows.slice(0, count).map(row => decode(row, tables, cursor));
    if (!cursor && nextPosition !== null) {
      // A Table_map and the actual row events can land on adjacent pages.
      const key = file + ':' + nextPosition;
      if (tables.size) cache.set(key, tables);
      else cache.delete(key);
      if (cache.size > 32) cache.delete(cache.keys().next().value!);
    }
    return { events, nextPosition };
  }

  /** One immutable upper bound even if the active log grows while it is being read. */
  async function scan(request:BinlogScanInput, access:BinlogScanAccess): Promise<BinlogReport> {
    validate(request);
    const {file, position, endPosition, maxEvents, requestId} = request;
    const {signal, matches, progress, authorize} = access;
    const cursor = new BinlogCursor();
    const counts = {INSERT:0, UPDATE:0, DELETE:0};
    const groups = new Map<string,BinlogGroup>();
    const state:BinlogScanProgress = {requestId, scanned:0, matched:0, coveredUntil:position};
    const report = (status:BinlogReport['status'], error?:string):BinlogReport => ({
      ...state, position, endPosition, status, error, counts, groups:[...groups.values()],
    });
    const cancelled = new Error('扫描已取消');
    const deadline = performance.now()+300_000;
    const timedOut = new Error('本次扫描已运行 5 分钟，请缩小范围或分段读取。');
    access.assertCurrent();
    if (signal.aborted) return report('cancelled');
    const available = await list(access);
    await authorize();
    const listing = available.find(item=>item.name === file);
    if (!listing) throw new BinlogReadError('日志已轮换或清理，请刷新文件后重试。','expired');
    if (endPosition > listing.size) throw new Error('结束位置超过文件大小，请刷新文件或缩小范围。');
    const verifyPage = async () => {
      await authorize();
      if (signal.aborted) throw cancelled;
      if (performance.now()>=deadline) throw timedOut;
    };
    while (state.coveredUntil < endPosition) {
      if (signal.aborted) return report('cancelled');
      if (state.scanned >= maxEvents) return report('limit');
      const start = state.coveredUntil;
      const limit = Math.min(request.limit, maxEvents - state.scanned);
      let page;
      try {
        await verifyPage();
        page = await read({file, position:start, limit}, access, cursor);
        await verifyPage();
      } catch (error) {
        if (error===cancelled) return report('cancelled');
        if (error===timedOut) return report('limit',timedOut.message);
        // A change to the session or permission invalidates the whole result, including older pages.
        if (!(error instanceof BinlogReadError) || !state.scanned) throw error;
        await authorize();
        return report(error.code === 'expired' ? 'expired' : 'error', error.message);
      }
      if (signal.aborted) return report('cancelled');
      const events = page.events.filter(event => event.position < endPosition);
      const next = page.nextPosition ?? Math.max(start,...page.events.map(e=>e.endPosition));
      const coveredUntil = Math.min(endPosition, next);
      if (!events.length || coveredUntil <= start || events.some(e=>e.position >= coveredUntil)) {
        return report('expired','文件已变化或返回的位置不连续，请刷新日志列表。');
      }
      for (const event of events) {
        state.scanned++;
        if (!matches(event)) continue;
        state.matched++;
        const {operation, database, table} = event;
        if (!operation) continue;
        counts[operation]++;
        const key = JSON.stringify([database,table,operation]);
        const group = groups.get(key);
        if (group) {
          group.count++;
          group.lastPosition = event.position;
        } else {
          groups.set(key, {
            operation, database, table, count:1, firstPosition:event.position, lastPosition:event.position,
            sourcePosition:cursor.sources.get(event) ?? event.position,
          });
        }
      }
      state.coveredUntil = coveredUntil;
      progress({...state});
      if (page.nextPosition === null && coveredUntil < endPosition)
        return report('expired','文件提前结束，未覆盖所选范围。请刷新日志列表。');
    }
    return report('complete');
  }

  return {probe, list, read, scan};
}
