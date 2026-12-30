import { assertReadOnlySql } from '@host/sdk/readOnlySql';
import type { ColumnMeta } from '@host/src/shared/types/database';
import type { ComparedRow } from '@host/src/shared/types/rowComparison';
import {
  canonical, comparisonRange, comparisonTable, definition, inspect, projection, rowId, verifySqliteTable,
} from '@host/src/shared/utils/comparisonRows';
import type { NexusApi } from '@host/src/shared/types/ipc';
import { quoteIdent, type SqlDialect } from '@host/src/shared/utils/sqlUtils';

type Row = Record<string, unknown>;
type Reader = Pick<NexusApi['sql'], 'getTableStructure' | 'executeQuery' | 'cancelQuery'>;
export interface CompareTable {
  connectionId: string;
  connectionName: string;
  database: string;
  schema?: string;
  table: string;
  dialect: SqlDialect;
}

interface Side {
  target: CompareTable;
  total: number;
  read: number;
}
export interface RowComparison {
  left: Side;
  right: Side;
  keys: string[];
  fields: string[];
  excluded: string[];
  rows: ComparedRow[];
  complete: boolean;
}

export const compareLimit = 10000;
const pageSize = 250;
const maxBytes = 16 * 1024 * 1024;

export function sameTable(a: CompareTable, b: CompareTable) {
  return a.connectionId === b.connectionId && a.database === b.database &&
    a.schema === b.schema && a.table === b.table;
}

interface ReadOptions {
  sql: Reader;
  io: Pick<NexusApi['io'], 'compareRows' | 'cancelJob'>;
  left: CompareTable;
  right: CompareTable;
  limit: number;
  signal: AbortSignal;
  checkSession: () => boolean;
  progress: (text: string) => void;
}

export async function compareTableRows(options: ReadOptions): Promise<RowComparison> {
  const { sql, io, left, right, limit, signal, checkSession, progress } = options;
  if (left.dialect !== right.dialect || sameTable(left, right)) throw new Error('请选择同一引擎中的另一张表。');
  if (left.dialect === 'clickhouse') throw new Error('此引擎的主键不保证唯一，无法可靠地对齐行。');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > compareLimit) throw new Error('每侧读取上限无效。');

  function check() {
    if (signal.aborted) throw new Error('已停止对比。');
    if (!checkSession()) throw new Error('连接已更换或断开，请重新选择后对比。');
  }
  async function structure(t: CompareTable) {
    check();
    if (t.dialect === 'sqlite') await verifySqliteTable(t.table, query => read(t, query));
    const result = await sql.getTableStructure(t.connectionId, t.database, t.table, t.schema);
    check();
    if (t.dialect === 'sqlite') await verifySqliteTable(t.table, query => read(t, query));
    return inspect(t, result);
  }
  async function read(t: CompareTable, query: string) {
    check();
    if (/[;\\\0]|--|\/\*/.test(query)) throw new Error('对象名包含不支持的字符，无法安全读取。');
    assertReadOnlySql(query, t.dialect);
    const id = crypto.randomUUID();
    const stop = () => { void sql.cancelQuery(id).catch(() => {}); };
    signal.addEventListener('abort', stop, { once: true });
    try {
      const result = await sql.executeQuery(t.connectionId, query, t.database, id);
      check();
      const [set] = result.results;
      if (result.hasError || result.results.length !== 1 || set.error || set.cancelled || set.rowCount !== set.rows.length) {
        throw new Error(set?.error || '未能完整读取对比数据。');
      }
      return set.rows;
    } finally {
      signal.removeEventListener('abort', stop);
    }
  }
  const qualified = (t: CompareTable) => comparisonTable(t, t.dialect);
  async function count(t: CompareTable) {
    const fn = t.dialect === 'mssql' ? 'COUNT_BIG' : 'COUNT';
    const rows = await read(t, `SELECT ${fn}(*) AS cb_count FROM ${qualified(t)}`);
    const value = rows.length === 1 && Object.values(rows[0]).length === 1 ? Object.values(rows[0])[0] : null;
    if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value))) throw new Error('无法确认表的实际行数。');
    return Number(value);
  }

  progress('正在核对主键和列类型…');
  const a = await structure(left);
  const b = await structure(right);
  const { keys, fields, excluded } = projection(a, b);
  const names = [...keys, ...fields];
  const encoder = new TextEncoder();
  async function sqlitePage({ connectionId, database, table }: CompareTable, offset: number, limit: number) {
    check();
    const requestId = crypto.randomUUID();
    const stop = () => { void io.cancelJob(requestId).catch(() => {}); };
    signal.addEventListener('abort', stop, { once: true });
    try {
      const result = await io.compareRows({
        action: 'sqlitePage', source: { connectionId, database, table }, keys, names, offset, limit, requestId,
      });
      check();
      if (result.kind !== 'sqlitePage') throw Error(result.kind === 'error' ? result.message : 'SQLite 分页读取未完成。');
      return result.rows;
    } finally { signal.removeEventListener('abort', stop); }
  }
  async function readSide(t: CompareTable, label: string) {
    const total = await count(t);
    const rows = new Map<string, Row>();
    const end = Math.min(limit, total);
    const quote = (name: string) => quoteIdent(name, t.dialect);
    const select = `SELECT ${names.map(quote).join(', ')} FROM ${qualified(t)} ORDER BY ${keys.map(quote).join(', ')}`;
    let bytes = 0;
    for (let offset = 0; offset < end; offset += pageSize) {
      progress(`正在读取${label} · ${offset} / ${end} 行`);
      const size = Math.min(pageSize, end - offset);
      const page = t.dialect === 'mssql'
        ? ` OFFSET ${offset} ROWS FETCH NEXT ${size} ROWS ONLY` : ` LIMIT ${size} OFFSET ${offset}`;
      const batch = t.dialect === 'sqlite' ? await sqlitePage(t, offset, size) : await read(t, select + page);
      if (batch.length !== size) throw new Error(`${label}行数变化或分页结果不完整，请重新对比。`);
      for (const result of batch) {
        const id = rowId(result, keys);
        if (rows.has(id)) throw new Error(`${label}存在重复主键或分页期间数据变化，请重新对比。`);
        if (names.some(name => !Object.hasOwn(result, name))) throw new Error(`${label}返回的列不完整。`);
        // A driver may return extra fields. They must not enter search, display or export.
        const row = Object.fromEntries(names.map(name => [name, result[name]]));
        for (const field of fields) canonical(row[field]);
        bytes += encoder.encode(JSON.stringify(row)).length;
        if (bytes > maxBytes) throw new Error(`${label}数据超过 16 MiB，请降低每侧读取上限。`);
        rows.set(id, row);
      }
    }
    return { rows, info: { target: t, total, read: rows.size } };
  }

  const lhs = await readSide(left, '左方');
  const rhs = await readSide(right, '右方');
  progress('正在复核行数与表结构…');
  async function recheck(t: CompareTable, total: number, columns: ColumnMeta[]) {
    if (await count(t) !== total || JSON.stringify(definition(await structure(t))) !== JSON.stringify(definition(columns))) {
      throw new Error('读取期间行数或表结构已变化，请重新对比。');
    }
  }
  await recheck(left, lhs.info.total, a);
  await recheck(right, rhs.info.total, b);
  check();

  const rows: ComparedRow[] = [];
  const keyOf = (row: Row) => Object.fromEntries(keys.map(name => [name, row[name]]));
  const leftComplete = lhs.info.read === lhs.info.total;
  const rightComplete = rhs.info.read === rhs.info.total;
  for (const [id, l] of lhs.rows) {
    const r = rhs.rows.get(id);
    const different = r ? fields.filter(field => JSON.stringify(canonical(l[field])) !== JSON.stringify(canonical(r[field]))) : [];
    const status = !r ? rightComplete ? 'left' : 'uncertain' : different.length ? 'changed' : 'same';
    rows.push({ key: keyOf(l), status, different, left: l, right: r });
  }
  for (const [id, r] of rhs.rows) {
    if (!lhs.rows.has(id)) rows.push({ key: keyOf(r), status: leftComplete ? 'right' : 'uncertain', different: [], right: r });
  }
  return { left: lhs.info, right: rhs.info, keys, fields, excluded, rows, complete: leftComplete && rightComplete };
}

export const isDifference = (row: ComparedRow) => row.status !== 'same' && row.status !== 'uncertain';

export function comparisonExport(report: RowComparison, filtered: ComparedRow[]) {
  const { left, right, keys, fields, excluded, complete } = report;
  return filtered.filter(isDifference).map(({ key, status, different, left: l, right: r }) => ({
    scope: { left, right, keys, fields, excluded, complete, consistentSnapshot: false, range: comparisonRange },
    status, key, different, left: l ?? null, right: r ?? null,
  }));
}
