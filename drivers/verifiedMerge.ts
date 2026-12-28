import { createHash } from 'node:crypto';
import { qualifyTable, quoteIdent } from '../sdk/driver';
import type { SqlMergeObservation, SqlVerifiedMerge } from './tableStream';

type Request = Parameters<SqlVerifiedMerge>[0];
type Engine = 'mysql' | 'postgresql' | 'sqlite';
type Cell = string | number | boolean | null;
type Row = Record<string, Cell>;
interface Access {
  select(sql: string, args: Cell[]): Promise<unknown[][]>;
  write(sql: string, args: Cell[]): Promise<number>;
}

const invalid = '合并范围无效，请核对模式、表和完整主键。';
const ambiguous = '目标主键存在排序规则、类型转换或唯一性冲突，请核对原值。';
const mismatch = '目标回读与预期值不一致，可能存在截断、类型转换或附带修改。';

export function mergeRequest(req: Request, engine: Engine): Request {
  const valid = (name: unknown) => typeof name === 'string' && name.trim() && !/[\0\\\ufffd\ud800-\udfff]/u.test(name);
  if (!req || !['skip','update','upsert'].includes(req.mode) || typeof req.preview !== 'boolean' ||
      Object.keys(req).some(k => !['mode','preview','database','table','schema','keys','fields'].includes(k)) ||
      !valid(req.database) || !valid(req.table) || (req.schema !== undefined && (engine !== 'postgresql' || !valid(req.schema))) ||
      !Array.isArray(req.keys) || !Array.isArray(req.fields) || !req.keys.length ||
      !req.fields.every(valid) || !req.keys.every(k => req.fields.includes(k)) ||
      new Set(req.keys).size !== req.keys.length || new Set(req.fields).size !== req.fields.length ||
      (req.mode !== 'skip' && req.keys.length === req.fields.length)) throw Error(invalid);
  const capacity = engine === 'sqlite' ? 900 : 30000;
  if (req.fields.length > capacity || req.keys.length * 2 > capacity) throw Error('目标表列数超过绑定参数限制。');
  return { ...req, keys: [...req.keys], fields: [...req.fields] };
}

function cell(value: unknown): Cell {
  if (value === null || typeof value === 'boolean' ||
      (typeof value === 'string' && !/[\0\ufffd\ud800-\udfff]/u.test(value)) ||
      (typeof value === 'number' && Number.isFinite(value) &&
       (!Number.isInteger(value) || Number.isSafeInteger(value)))) return value;
  throw Error('目标或源值无法无损传输。');
}

const same = (a: Cell, b: Cell) => a === null || b === null ? a === b : String(a) === String(b);

// Transaction lifetime belongs to the adapter. An observation never authorizes a commit:
// produce() must finish, including its final source and destination checks, before returning.
export async function mergeBatches(engine: Engine, req: Request, produce: Parameters<SqlVerifiedMerge>[1],
  observe: Parameters<SqlVerifiedMerge>[2], signal: AbortSignal, access: Access) {
  const { fields, keys, preview, mode } = req;
  const nonKeys = fields.filter(name => !keys.includes(name));
  const quote = (name: string) => quoteIdent(name, engine);
  const table = engine === 'sqlite' ? 'main.' + quote(req.table) : qualifyTable(req.table, engine, req.database, req.schema);
  const labels = fields.map(quote).join(', ');
  // sql.js text retrieval can truncate embedded NULs. Read original bytes for TEXT only.
  const projection = engine !== 'sqlite' ? labels : fields.map(f => {
    const name = quote(f);
    return "CASE WHEN typeof(" + name + ")='text' THEN hex(" + name + ') ELSE ' + name + ' END AS ' + name;
  }).join(', ');
  const lock = preview || engine === 'sqlite' ? '' : ' FOR UPDATE';
  const capacity = engine === 'sqlite' ? 900 : 30000;
  const seen = new Set<string>();
  const fieldSet = new Set(fields);
  const keyOf = (row: Row) => {
    if (keys.some(k => row[k] == null)) throw Error('主键不可缺失。');
    return JSON.stringify(keys.map(k => String(row[k])));
  };
  const bind = (args: Cell[], v: Cell) => {
    const n = args.push(v);
    return engine === 'postgresql' ? '$' + n : '?';
  };
  const condition = (args: Cell[], row: Row) =>
    '(' + keys.map(k => quote(k) + ' = ' + bind(args, row[k])).join(' AND ') + ')';

  const read = async (rows: Row[]) => {
    const found = new Map<string, Row>();
    const size = Math.floor(capacity / (2 * keys.length));
    for (let offset = 0; offset < rows.length; offset += size) {
      const slice = rows.slice(offset, offset + size);
      const requested = new Set(slice.map(keyOf));
      const args: Cell[] = [];
      // Two distinct source keys can match the same PK under a database collation.
      // Count matches in SQL as well as checking exact returned keys in the host.
      const hits = slice.map(row => 'CASE WHEN ' + condition(args, row) + ' THEN 1 ELSE 0 END').join(' + ');
      const where = slice.map(row => condition(args, row)).join(' OR ');
      signal.throwIfAborted();
      const result = await access.select('SELECT ' + projection + ', ' + hits + ' AS cb_hits FROM ' + table +
        ' WHERE ' + where + lock, args);
      if (closed || failed) throw Error('合并已停止。');
      signal.throwIfAborted();
      for (const values of result) {
        if (values.length !== fields.length + 1 || values[fields.length] !== 1) throw Error(ambiguous);
        const row = Object.fromEntries(fields.map((f,i) => [f, cell(values[i])]));
        const key = keyOf(row);
        if (!requested.has(key) || found.has(key)) throw Error(ambiguous);
        found.set(key, row);
      }
    }
    return found;
  };

  let closed = false;
  let failed = false;
  let busy = false;
  let written = 0;
  try {
    signal.throwIfAborted();
    await produce(async input => {
      if (closed || failed || busy || !Array.isArray(input) || input.length > 128) {
        failed = true;
        throw Error('合并批次无效或未按顺序等待执行。');
      }
      busy = true;
      try {
        signal.throwIfAborted();
        const rows = input.map(inputRow => {
          if (!inputRow || Object.keys(inputRow).length !== fields.length ||
              Object.keys(inputRow).some(k => !fieldSet.has(k))) throw Error('合并字段不完整。');
          const row = Object.fromEntries(fields.map(k => [k, cell(inputRow[k])]));
          const key = createHash('sha256').update(keyOf(row)).digest('base64');
          if (seen.has(key)) throw Error('源主键重复。');
          if (seen.size >= 100000) throw Error('单表合并不能超过 10 万行。');
          seen.add(key);
          return row;
        });
        const found = await read(rows);
        const plans = rows.map(row => {
          const before = found.get(keyOf(row)) ?? null;
          const changed = before ? nonKeys.filter(k => !same(before[k], row[k])) : [];
          const action: SqlMergeObservation['action'] = before === null ? mode === 'update' ? 'skip' : 'insert' :
            mode === 'skip' ? 'skip' : changed.length ? 'update' : 'unchanged';
          return { row, before, action, changed };
        });
        await observe(plans.map(({ action, before }) => ({ action, before: before && { ...before } })));
        if (closed || failed) throw Error('合并已停止。');
        signal.throwIfAborted();
        if (preview || !plans.some(p => p.action === 'insert' || p.action === 'update')) return;
        for (const { row, changed, action } of plans) {
          if (action !== 'insert' && action !== 'update') continue;
          const args: Cell[] = [];
          const abort = engine === 'sqlite' ? ' OR ABORT' : '';
          const sql = action === 'insert'
            ? 'INSERT' + abort + ' INTO ' + table + ' (' + labels + ') VALUES (' +
              fields.map(f => bind(args, row[f])).join(', ') + ')'
            : 'UPDATE' + abort + ' ' + table + ' SET ' +
              changed.map(f => quote(f) + ' = ' + bind(args, row[f])).join(', ') + ' WHERE ' + condition(args, row);
          signal.throwIfAborted();
          if (closed || failed) throw Error('合并已停止。');
          if (await access.write(sql, args) !== 1) throw Error('单条合并写入影响行数不符。');
          written++;
        }
        const actual = await read(rows);
        for (const { row, before, action } of plans) {
          const expected = action === 'skip' || action === 'unchanged' ? before : row;
          const after = actual.get(keyOf(row));
          if (!expected ? !!after : !after || fields.some(f => !same(expected[f], after[f]))) throw Error(mismatch);
        }
      } catch (error) {
        failed = true;
        throw error;
      } finally { busy = false; }
    });
    signal.throwIfAborted();
    if (busy || failed) throw Error('合并批次未全部成功完成。');
    return written;
  } finally { closed = true; }
}
