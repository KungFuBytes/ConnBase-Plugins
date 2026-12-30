import type { SqlMergeObservation } from '@host/sdk/adapter';
import type { ImportTarget } from '@host/src/shared/types/workspace';
import { qualifyTable, quoteIdent } from '@host/src/shared/utils/sqlUtils';
import type { ConnectionRegistry } from '@host/src/main/drivers/registry';
import type { IoJob } from '@host/src/main/io/jobs';
import { checkSqliteSource, decodeSqliteText, sqliteProjection } from '@host/src/main/io/sqliteComparison';

type Values = Record<string, unknown>;
export interface BusinessScope {
  keys: string[];
  primary: string[];
  // Never accept identities from the file or renderer.
  identities: Map<number, Values>;
  signal?: AbortSignal;
}
export interface BusinessUpdate {
  before: Values;
  changes: Values;
}
export const keyOf = (row: Values, keys: string[]) => JSON.stringify(keys.map(k => String(row[k])));
export const exactScalar = (v: unknown) => typeof v === 'boolean' ||
  (typeof v === 'string' && !/[\0\ufffd\ud800-\udfff]/u.test(v)) ||
  (typeof v === 'number' && Number.isFinite(v) && (!Number.isInteger(v) || Number.isSafeInteger(v)));

const ambiguous = '排序规则或类型转换导致业务键无法精确匹配，已停止核对。';
const drift = '主键、业务键或记录原值发生变化，已停止更新，请重新核对。';
const unknown = '提交结果未知，请先核对目标表，不要重复提交。';
const unavailable = '无法按业务键读取目标，请检查字段类型、权限和连接状态。';

export async function businessLookup(req: ImportTarget, registry: ConnectionRegistry, scope: BusinessScope,
    fields: string[], wanted: Values[], check: () => void) {
  const { dbType, connectionId, database, tableOrCollection: table, schema } = req;
  const adapter = registry.getSqlAdapter(connectionId);
  const execute = adapter.capabilities?.['sql.bound-query'];
  if (!execute || (dbType !== 'mysql' && dbType !== 'sqlite' && dbType !== 'postgresql')) throw Error(unavailable);
  if (dbType==='sqlite') {
    await checkSqliteSource(adapter,{connectionId,database,table,schema},scope.signal??new AbortController().signal);
    check();
  }
  const quote = (name: string) => quoteIdent(name, dbType);
  const target = dbType === 'sqlite' ? 'main.' + quote(table) : qualifyTable(table, dbType, database, schema);
  const { primary, keys } = scope;
  const names = [...new Set([...primary, ...keys, ...fields])];
  const projection = dbType === 'sqlite' ? sqliteProjection(names) : names.map(quote).join(', ');
  let slot = 'cb_slot';
  while (names.some(n => n.toLowerCase() === slot)) slot += '_';
  const found = new Map<string, Values>();
  const seen = new Set<string>();
  const size = Math.min(100, Math.floor(900 / keys.length));
  if (!size || !keys.length || !primary.length) throw Error(unavailable);
  let bytes = 0;
  for (let offset = 0; offset < wanted.length; offset += size) {
    check();
    const batch = wanted.slice(offset, offset + size);
    const args: string[] = [];
    // Keep the input ordinal. An OR predicate alone loses which spelling(s)
    // matched a row under a case-insensitive collation.
    const sql = batch.map((values, i) => {
      const where = keys.map(k => {
        const n = args.push(String(values[k]));
        return quote(k) + ' = ' + (dbType === 'postgresql' ? '$' + n : '?');
      });
      return 'SELECT ' + i + ' AS ' + quote(slot) + ', ' + projection + ' FROM ' + target +
        ' WHERE ' + where.join(' AND ');
    }).join(' UNION ALL ');
    const response = await execute(sql, args, database, scope.signal).catch(() => {
      scope.signal?.throwIfAborted();
      throw Error(unavailable);
    });
    check();
    const [set] = response.results;
    if (response.hasError || response.results.length !== 1 || set.error || set.cancelled ||
        set.rows.length !== set.rowCount || set.rows.length > batch.length) throw Error(unavailable);
    for (const row of set.rows) {
      const i = row[slot];
      if (typeof i !== 'number' || !Number.isInteger(i) || !batch[i] || names.some(k => !Object.hasOwn(row, k)) ||
          Object.keys(row).length !== names.length + 1) throw Error(unavailable);
      const current = Object.fromEntries(names.map(k => [k, row[k]]));
      if (dbType === 'sqlite') decodeSqliteText(current, names);
      const id = keyOf(current, keys);
      const pk = keyOf(current, primary);
      if ([...primary, ...keys].some(k => !exactScalar(current[k]) || !String(current[k]).trim()) ||
          keyOf(batch[i], keys) !== id || found.has(id) || seen.has(pk)) throw Error(ambiguous);
      bytes += Buffer.byteLength(JSON.stringify(current));
      if (bytes > 32 * 1024 * 1024) throw Error('匹配记录超过 32 MiB，请分批核对。');
      found.set(id, current);
      seen.add(pk);
    }
  }
  return found;
}

export async function updateBusiness(req: ImportTarget, registry: ConnectionRegistry, scope: BusinessScope,
    changes: BusinessUpdate[], check: () => void, job?: IoJob) {
  const { connectionId, database, tableOrCollection: table } = req;
  const schema = req.dbType === 'postgresql' ? req.schema ?? 'public' : req.schema;
  const merge = registry.getSqlAdapter(connectionId).capabilities?.['sql.verified-merge'];
  if (!merge || !changes.length) throw Error('无法安全更新业务键匹配的记录。');
  const keys = [...scope.primary];
  const fields = Object.keys(changes[0].before);
  let current: BusinessUpdate[] | undefined;
  let started = false, complete = false;
  const observe = async (entries: SqlMergeObservation[]) => {
    check();
    if (!current || entries.length !== current.length) throw Error(drift);
    for (const [i, change] of current.entries()) {
      const entry = entries[i];
      const before = entry?.before;
      if (entry?.action !== 'update' || !before || Object.keys(before).length !== fields.length ||
          fields.some(k => !Object.hasOwn(before, k) || before[k] !== change.before[k])) throw Error(drift);
    }
    current = undefined;
  };
  try {
    await merge({ database, schema, table, keys, fields, mode: 'update', preview: false }, async push => {
      if (started) throw Error(drift);
      started = true;
      for (let i = 0; i < changes.length; i += 128) {
        check();
        current = changes.slice(i, i + 128);
        await push(current.map(c => ({ ...c.before, ...c.changes })));
        if (current) throw Error(drift);
        job?.progress('write', Math.min(i + 128, changes.length), changes.length);
      }
      check();
      job?.progress('commit', changes.length, changes.length);
      complete = true;
    }, observe, job?.signal ?? scope.signal ?? new AbortController().signal);
    if (!complete) throw Error(unknown);
  } catch (error) {
    if (complete || (error instanceof Error && error.message.startsWith('提交结果未知'))) throw Error(unknown);
    job?.signal.throwIfAborted();
    throw Error('未完成业务键更新，请检查记录冲突、表约束和连接状态后重新核对。');
  }
  return changes.length;
}
