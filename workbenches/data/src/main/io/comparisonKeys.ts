import { createHash } from 'node:crypto';
import { assertReadOnlySql } from '@host/sdk/readOnlySql';
import type { ColumnMeta } from '@host/src/shared/types/database';
import type { ComparisonKey } from '@host/src/shared/types/rowComparison';
import type { TransferTable } from '@host/src/shared/types/transfer';
import { ComparisonError, comparisonTable, definition } from '@host/src/shared/utils/comparisonRows';
import { conversionFor, isKeyConversion } from '@host/src/shared/utils/comparisonConversion';
import { quoteIdent } from '@host/src/shared/utils/sqlUtils';
import type { ConnectionRegistry } from '@host/src/main/drivers/registry';
import { tableUniqueKeys } from './importKeys';

type Engine = 'mysql' | 'postgresql' | 'sqlite';
const unavailable = '无法核实两侧唯一索引，请检查表结构、权限和连接状态。';
const maxBindings = 900;
const maxValueBytes = 1024 * 1024;
const textType = /^(?:text|varchar(?:\([1-9]\d{0,7}\))?|character varying(?:\([1-9]\d{0,7}\))?)$/;
const supported = {
  sqlite: /^(?:text|integer|(?:tiny|small|medium|big)?int|int2|int8)$/,
  mysql: /^(?:(?:tiny|small|medium|big)?int(?:\(\d{1,3}\))?(?: unsigned)?|integer(?: unsigned)?|(?:tiny|medium|long)?text|varchar\([1-9]\d{0,4}\))$/,
  postgresql: /^(?:smallint|integer|bigint|int|int2|int4|int8)$/,
};

function checkActive(signal: AbortSignal, check: () => void) {
  signal.throwIfAborted();
  check();
  signal.throwIfAborted();
}

function engineOf(registry: ConnectionRegistry, table: TransferTable): Engine {
  let type;
  try { type = registry.getSession(table.connectionId).config.type; }
  catch { throw new ComparisonError(unavailable); }
  if (type !== 'mysql' && type !== 'postgresql' && type !== 'sqlite') throw new ComparisonError(unavailable);
  if (!identifier(table.table, type) || !identifier(table.database, type) ||
      (table.schema !== undefined && (type !== 'postgresql' || !identifier(table.schema, type)))) {
    throw new ComparisonError(unavailable);
  }
  return type;
}

function identifier(name: string, engine: Engine) {
  if (typeof name !== 'string' || !name.trim() || name.length > 1024 ||
      /[;\\\x00-\x1f\x7f\ufffd\ud800-\udfff]|--|\/\*/u.test(name)) return false;
  if (engine === 'postgresql') return Buffer.byteLength(name) <= 63;
  if (engine === 'mysql') return name.length <= 64 && !/[\ud800-\udfff]/.test(name);
  return true;
}
const normalized = (column: ColumnMeta) => column.type.trim().toLowerCase();
const supportedType = (type: string, engine: Engine) => supported[engine].test(type) ||
  (engine === 'postgresql' && textType.test(type));

const invalidKey = '业务键包含空值、不支持的类型或无法无损核对的值，已停止对比。';
const textValue = (v: unknown): v is string => typeof v === 'string' && v.length <= 16384 &&
  !!v.trim() && !/[\0\ufffd\ud800-\udfff]/u.test(v);

function validValue(value: unknown, type: string, engine?: string) {
  if (engine === undefined) {
    if (!supportedType(type, 'mysql') && !supportedType(type, 'postgresql') && !supportedType(type, 'sqlite')) return false;
  } else if ((engine !== 'postgresql' && engine !== 'mysql' && engine !== 'sqlite') ||
      !supportedType(type, engine)) return false;
  if (type.endsWith('text') || textType.test(type)) return textValue(value);
  const unsigned = type.endsWith(' unsigned');
  if (typeof value === 'number') return Number.isSafeInteger(value) && (!unsigned || value >= 0);
  // Only the network drivers can return an exact BIGINT as a decimal string.
  // A SQLite INTEGER column can contain arbitrary TEXT, including numeric-looking keys.
  if ((engine !== 'mysql' && engine !== 'postgresql') || !/^(?:bigint|int8)\b/.test(type) ||
      typeof value !== 'string' || !/^(?:0|-?[1-9]\d{0,19})$/.test(value)) return false;
  const n = BigInt(value);
  return unsigned ? n >= 0n && n <= 18446744073709551615n : n >= -9223372036854775808n && n <= 9223372036854775807n;
}

export function assertBusinessKey(row: Record<string, unknown>, keys: string[], columns: ColumnMeta[],
    engine?: string): void {
  if (!keys.length || keys.length > maxBindings) throw new ComparisonError(invalidKey);
  for (const key of keys) {
    const column = columns.find(c => c.name === key);
    if (!column || !Object.hasOwn(row, key) || !validValue(row[key], normalized(column), engine)) {
      throw new ComparisonError(invalidKey);
    }
  }
}

export async function comparisonKeys(registry: ConnectionRegistry, left: TransferTable, right: TransferTable,
    columns: [ColumnMeta[], ColumnMeta[]], signal: AbortSignal, check: () => void,
    mapping:ReadonlyMap<string,string>|undefined):
    Promise<{ options: ComparisonKey[]; stamp: string }> {
  checkActive(signal, check);
  const engine = engineOf(registry, left);
  if (engineOf(registry, right) !== engine) throw new ComparisonError('业务键对比要求两侧数据库引擎相同。');
  const none = { options: [], stamp: '' };
  if (!columns.every(side => side.some(c => c.primaryKey))) return none;
  async function read(table: TransferTable, fields: ColumnMeta[]) {
    signal.throwIfAborted();
    let result;
    try {
      result = await tableUniqueKeys(table, registry, fields, signal);
    } catch {
      signal.throwIfAborted();
      throw new ComparisonError(unavailable);
    }
    checkActive(signal, check);
    return result;
  }
  const a = await read(left, columns[0]);
  const b = await read(right, columns[1]);
  if (!a.stamp || !b.stamp) return none;
  const other = new Map(columns[1].map(c => [c.name, c]));
  const allowed = new Set(columns[0].filter(c => {
    const r = other.get(mapping ? mapping.get(c.name) ?? '' : c.name);
    if (!r || r.primaryKey || c.primaryKey || !identifier(c.name,engine) || !identifier(r.name,engine) ||
        !supportedType(normalized(c),engine) || !supportedType(normalized(r),engine)) return false;
    if (normalized(c)===normalized(r)) return true;
    // Only resolveMapping can supply this map, after checking the explicit rule against the live catalog.
    const rule=mapping && conversionFor(engine,c,r);
    return !!rule && isKeyConversion(rule);
  }).map(c => c.name));
  const byFields = new Map<string, string[]>();
  // Explicit mappings establish the component correspondence, even when the
  // two certified unique indexes enumerate those components in another order.
  const signature=(fields:string[])=>JSON.stringify(mapping?[...fields].sort():fields);
  for (const { index, fields } of b.options) {
    const key = signature(fields);
    if (!byFields.has(key)) byFields.set(key, []);
    byFields.get(key)!.push(index);
  }
  const options: ComparisonKey[] = [];
  for (const { index, fields } of a.options) {
    if (!fields.length || fields.length > maxBindings || !fields.every(f => allowed.has(f))) continue;
    const target=mapping?fields.map(name=>mapping.get(name)!):fields;
    for (const rightIndex of byFields.get(signature(target)) ?? []) {
      if (options.length >= 4096) throw new ComparisonError('两侧可配对的唯一索引过多。');
      options.push({ leftIndex: index, rightIndex, fields: [...fields] });
    }
  }
  const stamp = createHash('sha256').update(JSON.stringify([
    engine, a.stamp, b.stamp, definition(columns[0]), definition(columns[1]), options, mapping && [...mapping],
  ])).digest('hex');
  return { options, stamp };
}

const failed = '无法按匹配键核实对侧记录，请检查表结构、权限和连接状态。';

// An absent typed key may still match under the opposite table's equality rules.
// Require an explicit zero, never infer absence from an empty or truncated result.
export async function assertAbsent(registry: ConnectionRegistry, target: TransferTable, keys: string[],
    rows: Record<string, unknown>[], signal: AbortSignal, check: () => void): Promise<void> {
  checkActive(signal, check);
  const engine = engineOf(registry, target);
  const currentAdapter = () => {
    try { return registry.getSqlAdapter(target.connectionId); }
    catch { throw new ComparisonError(failed); }
  };
  const adapter = currentAdapter();
  const execute = adapter.capabilities?.['sql.bound-query'];
  if (typeof execute !== 'function' || !keys.length || keys.length > maxBindings ||
      new Set(keys).size !== keys.length || !keys.every(key => identifier(key, engine))) throw new ComparisonError(failed);
  const fields = keys.map(key => quoteIdent(key, engine));
  const from = comparisonTable(target, engine);
  const active = () => {
    checkActive(signal, check);
    if (currentAdapter() !== adapter) throw new ComparisonError(failed);
  };
  for (let offset = 0; offset < rows.length;) {
    active();
    const batch: string[] = [], args: (string | number)[] = [];
    let bytes = 0;
    while (offset < rows.length && batch.length < 100 && args.length + keys.length <= maxBindings) {
      const row = rows[offset];
      let size = 0;
      const values = keys.map(key => {
        const value = row[key];
        if (!Object.hasOwn(row, key) || (!textValue(value) &&
            !(typeof value === 'number' && Number.isSafeInteger(value)))) throw new ComparisonError(invalidKey);
        size += Buffer.byteLength(JSON.stringify(value)) + 1;
        if (size > maxValueBytes) throw new ComparisonError(invalidKey);
        return value;
      });
      if (bytes + size > maxValueBytes) break;
      bytes += size;
      offset++;
      const predicates = fields.map((field, i) => {
        args.push(values[i]);
        return field + '=' + (engine === 'postgresql' ? '$' + args.length : '?');
      });
      batch.push('(' + predicates.join(' AND ') + ')');
    }
    const sql = 'SELECT CASE WHEN EXISTS (SELECT 1 FROM ' + from + ' WHERE ' +
      batch.join(' OR ') + ') THEN 1 ELSE 0 END AS cb_hit';
    let hit: unknown;
    try {
      if (Buffer.byteLength(sql) + bytes + 2 > 4 * 1024 * 1024) throw Error(failed);
      assertReadOnlySql(sql, engine);
      const response = await execute(sql, args, target.database, signal);
      const [set] = response.results;
      if (response.hasError || response.results.length !== 1 || set.error || set.cancelled ||
          set.rowCount !== 1 || set.rows.length !== 1 || set.columns.length !== 1 ||
          set.columns[0].name !== 'cb_hit' || set.sql !== sql) throw Error(failed);
      hit = set.rows[0].cb_hit;
    } catch {
      signal.throwIfAborted();
      throw new ComparisonError(failed);
    }
    active();
    if (hit === 1) throw new ComparisonError('排序规则、类型转换或数据变化导致匹配键冲突，已停止对比。');
    if (hit !== 0) throw new ComparisonError(failed);
  }
}
