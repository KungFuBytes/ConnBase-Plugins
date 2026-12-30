import { qualifyTable, quoteIdent } from '../sdk/driver';
import { namedRow } from './sqlGrid';

// Local structural types keep this optional capability buildable with the pinned SDK.
export type SqlBatch = Record<string, unknown>[];
export type SqlPush = (rows: SqlBatch) => Promise<void>;
export interface SqlStreamRequest { database: string; sql: string; fields: string[] }
export interface SqlAppendRequest { database: string; schema?: string; table: string; fields: string[]; keys: string[] }
export type SqlRowStream = (req: SqlStreamRequest, push: SqlPush, signal: AbortSignal) => Promise<void>;
export type SqlVerifiedAppend = (
  req: SqlAppendRequest, produce: (push: SqlPush) => Promise<void>, signal: AbortSignal
) => Promise<void>;

export type SqlMergeMode = 'skip' | 'update' | 'upsert';
export type SqlMergeObservation = {
  action: 'insert' | 'update' | 'skip' | 'unchanged';
  before: Record<string, unknown> | null;
};
export type SqlVerifiedMerge = (
  req: SqlAppendRequest & { mode: SqlMergeMode; preview: boolean },
  produce: (push: SqlPush) => Promise<void>,
  observe: (entries: SqlMergeObservation[]) => Promise<void>,
  signal: AbortSignal,
) => Promise<void>;

type Engine = 'mysql' | 'postgresql' | 'sqlite';
type Cell = string | number | boolean | null;

export function verifyFields(actual: string[], expected: string[]) {
  if (!actual.length || actual.length !== expected.length || actual.some((v,i) => v !== expected[i]) ||
      new Set(actual).size !== actual.length) throw Error('表结构或主键已变化，请重新预览。');
}

export async function consumeRows(
  source: AsyncIterable<unknown[]> | Iterable<unknown[]>, fields: string[], push: SqlPush, signal: AbortSignal
) {
  let batch: SqlBatch = [];
  for await (const values of source) {
    signal.throwIfAborted();
    batch.push(namedRow(fields,values));
    if (batch.length === 128) {
      await push(batch);
      batch = [];
    }
  }
  signal.throwIfAborted();
  if (batch.length) await push(batch);
  signal.throwIfAborted();
}

function scalar(value: unknown): Cell {
  if (value === null || typeof value === 'boolean' || (typeof value === 'string' && !value.includes('\0')) ||
      (typeof value === 'number' && Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)))) return value;
  throw Error('列值不能无损传输。');
}

// Different drivers may represent an exact integer as decimal text. Never
// coerce strings to numbers or compare NULL with a printable placeholder.
const fingerprint = (values: unknown[]) => JSON.stringify(values.map(v => v === null ? null : String(scalar(v))));

export function verifiedBatches(engine: Engine, req: SqlAppendRequest,
  insert: (sql: string, args: Cell[]) => Promise<number>,
  select: (sql: string, args: Cell[]) => Promise<unknown[][]>, signal: AbortSignal): SqlPush {
  const { keys, fields } = req;
  if (!keys.length || !fields.length || keys.some(k => !fields.includes(k)) ||
      new Set(fields).size !== fields.length) throw Error('需要完整主键和唯一的目标字段。');
  const table = qualifyTable(req.table, engine, req.database, req.schema);
  const quote = (k: string) => quoteIdent(k,engine);
  const labels = fields.map(quote).join(', ');
  const prefix = engine === 'sqlite' ? 'INSERT OR ABORT' : 'INSERT';
  const size = Math.min(128, Math.floor((engine === 'sqlite' ? 900 : 30000) / fields.length));
  if (!size) throw Error('目标表列数超过绑定参数限制。');
  return async rows => {
    for (let offset=0; offset<rows.length; offset+=size) {
      signal.throwIfAborted();
      const slice = rows.slice(offset,offset+size);
      const args: Cell[] = [];
      const bind = (v:unknown) => {
        const n = args.push(scalar(v));
        return engine === 'postgresql' ? '$'+n : '?';
      };
      const expected = new Set<string>();
      const values = slice.map(row => {
        if (keys.some(k => row[k] == null)) throw Error('主键不可缺失。');
        const cells = fields.map(f => row[f]);
        expected.add(fingerprint(cells));
        return '(' + cells.map(bind).join(', ') + ')';
      });
      const count = await insert(prefix+' INTO '+table+' ('+labels+') VALUES '+values.join(', '),[...args]);
      if (count !== slice.length) throw Error('写入行数与源数据不一致。');
      signal.throwIfAborted();
      args.length = 0;
      const where = slice.map(row => '(' + keys.map(k => quote(k)+' = '+bind(row[k])).join(' AND ')+')').join(' OR ');
      const actual = await select('SELECT '+labels+' FROM '+table+' WHERE '+where,args);
      if (actual.length !== count || actual.some(row => !expected.delete(fingerprint(row))) || expected.size) {
        throw Error('目标回读与原值不一致，可能存在类型转换或截断。');
      }
      signal.throwIfAborted();
    }
  };
}

export async function withCancellation<T>(
  running: Set<AbortController>, parent: AbortSignal, run: (signal: AbortSignal) => Promise<T>
) {
  parent.throwIfAborted();
  const controller = new AbortController();
  const cancel = () => controller.abort();
  running.add(controller);
  parent.addEventListener('abort',cancel,{once:true});
  try { return await run(controller.signal); }
  finally { parent.removeEventListener('abort',cancel); running.delete(controller); }
}
