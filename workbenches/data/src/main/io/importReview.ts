import type { ColumnMeta, RowMutation } from '@host/src/shared/types/database';
import type {
  ImportDifference, ImportMapping, ImportMatch, ImportPreview, ImportReview, ImportSelection, ImportTarget,
} from '@host/src/shared/types/workspace';
import { checkMapping, checkUpdateFields, convertImportValue } from '../../shared/utils/importMapping';
import { buildWhereFromKeys, isSqlDb, qualifyTable, quoteIdent } from '@host/src/shared/utils/sqlUtils';
import { assertReadOnlySql } from '@host/sdk/readOnlySql';
import type { ConnectionRegistry } from '@host/src/main/drivers/registry';
import { applyGridMutations } from '../ipc/tableGrid';
import { businessLookup, exactScalar as scalar, keyOf, type BusinessScope, type BusinessUpdate } from './businessImport';

type Values = Record<string, unknown>;
type Update = Extract<RowMutation, { type: 'update' }>;
const blank = (v: unknown) => v == null || (typeof v === 'string' && !v.trim());

export function sessionRestriction(req: ImportTarget, registry: ConnectionRegistry, match: ImportMatch,
    verifiedMerge = match.kind === 'unique') {
  if (registry.getSession(req.connectionId).config.readOnly) return '只读连接仅可核对差异。';
  const capabilities = registry.getSqlAdapter(req.connectionId).capabilities;
  if (verifiedMerge ? typeof capabilities?.['sql.verified-merge'] !== 'function' : !capabilities?.['sql.safe-mutations']) {
    return '该连接器不能在事务中校验原值和受影响行数，仅可核对差异。';
  }
}

// Never load the entire target table. Use full keys, quote values as strings
// (including numeric file cells for text keys) and match returned keys exactly.
async function lookup(req: ImportTarget, registry: ConnectionRegistry, keys: string[], fields: string[], wanted: Values[]) {
  const { dbType, database, tableOrCollection, schema, connectionId } = req;
  if (!isSqlDb(dbType) || !keys.length) throw new Error('仅支持按完整主键核对关系表。');
  const adapter = registry.getSqlAdapter(connectionId);
  const target = qualifyTable(tableOrCollection, dbType, database, schema);
  const projection = [...keys, ...fields].map(name => quoteIdent(name, dbType)).join(', ');
  const found = new Map<string, Values>();
  for (let i = 0; i < wanted.length; i += 100) {
    const batch = wanted.slice(i, i + 100);
    const predicates = batch.map(values => {
      const terms = Object.fromEntries(keys.map(k => [k, String(values[k])]));
      return '(' + buildWhereFromKeys(terms, dbType) + ')';
    });
    const sql = `SELECT ${projection} FROM ${target} WHERE ${predicates.join(' OR ')}`;
    assertReadOnlySql(sql, dbType);
    const result = await adapter.executeQuery(sql, database);
    if (adapter !== registry.getSqlAdapter(connectionId)) throw new Error('连接已变化，请重新核对。');
    const [set] = result.results;
    if (result.hasError || result.results.length !== 1 || set.cancelled || set.error || set.rows.length > batch.length) {
      throw new Error(set?.error || '未能按主键唯一读取目标记录，请重新核对。');
    }
    const expected = new Set(batch.map(key => keyOf(key, keys)));
    for (const row of set.rows) {
      const id = keyOf(row, keys);
      if (!expected.has(id)) continue; // database coercion or case-insensitive match
      if (found.has(id) || keys.some(k => !scalar(row[k]) || blank(row[k]))) {
        throw new Error('目标主键无法精确识别或不唯一，已停止核对。');
      }
      found.set(id, row);
    }
  }
  return found;
}

// Both CSV passes and the in-memory importer must canonicalize keys identically.
export function readImportKey({ position, values, source, csvSource }: ImportPreview['sample'][number],
    keys: string[], keyMappings: ImportMapping[]): ImportDifference {
  const row: ImportDifference = { position, ...(source && {source}), ...(csvSource && {csvSource}),
    matchValues: {}, cells: [], status: 'missing' };
  try {
    row.matchValues = Object.fromEntries(keyMappings.map(({ target, source, conversion }) => {
      const raw = Object.hasOwn(values, source) ? values[source] : undefined;
      if (!blank(raw) && !scalar(raw)) throw Error('匹配键值无法精确表示。');
      return [target, blank(raw) ? undefined : convertImportValue(raw, conversion)];
    }));
    if (keys.some(k => blank(row.matchValues[k]))) return row;
    if (keys.some(k => !scalar(row.matchValues[k]))) throw Error('匹配键值无法精确表示。');
    row.status = 'unmatched';
  } catch (error) {
    row.status = 'invalid';
    row.reason = error instanceof Error ? error.message : String(error);
  }
  return row;
}

// Only drop trailing fractional zeroes on numeric targets. Never coerce
// identifiers or high-precision decimal strings through Number.
const numericType = /^(?:(?:tinyint|smallint|mediumint|int|integer|bigint|float|double|double precision|real)|(?:decimal|numeric)(?:\(\d+(?:,\s*\d+)?\))?)(?: unsigned)?$/i;
function decimalValue(input: string) {
  if (input.length > 1024 || !/^-?(?:0|[1-9]\d*)\.\d+$/.test(input)) return input;
  let end = input.length;
  while (input[end - 1] === '0') end--;
  return input.slice(0, input[end - 1] === '.' ? end - 1 : end);
}

export async function compareImport(
  req: ImportTarget, registry: ConnectionRegistry, columns: ColumnMeta[], sample: ImportPreview['sample'],
  sources: string[], mapping: ImportMapping[], match: ImportMatch, check: () => void, scope?: BusinessScope,
  duplicate?: (id: string) => boolean,
): Promise<Omit<ImportReview, 'token'>> {
  if (sample.length > 10000) throw new Error('一次最多核对 10,000 条记录，请拆分文件。');
  checkMapping(mapping, sources, columns);
  const { keys, fields } = checkUpdateFields(mapping, columns, scope?.keys);
  const rows: ImportDifference[] = [];
  const candidates = new Map<string, { row: ImportDifference; values: Values }>();
  const keyMappings = mapping.filter(m => m.target !== null && keys.includes(m.target));
  const fieldMappings = mapping.filter(m => m.target !== null && fields.includes(m.target));
  const numeric = new Set(columns.filter(c => numericType.test(c.type)).map(c => c.name));
  for (const entry of sample) {
    const row = readImportKey(entry, keys, keyMappings);
    rows.push(row);
    if (row.status !== 'unmatched') continue;
    // Mark every duplicate before looking up or converting any ordinary fields.
    const id = keyOf(row.matchValues, keys);
    const other = candidates.get(id);
    if (other || duplicate?.(id)) {
      row.status = 'duplicate';
      if (other) other.row.status = 'duplicate';
      continue;
    }
    candidates.set(id, { row, values: entry.values });
  }

  const wanted = rows.filter(row => row.status === 'unmatched').map(row => row.matchValues);
  const found = scope ? await businessLookup(req, registry, scope, fields, wanted, check)
    : await lookup(req, registry, keys, fields, wanted);
  for (const [id, { row, values }] of candidates) {
    const current = found.get(id);
    if (!current || row.status === 'duplicate') continue;
    row.matchValues = Object.fromEntries(keys.map(k => [k, current[k]]));
    if (scope) scope.identities.set(row.position, Object.fromEntries(scope.primary.map(k => [k, current[k]])));
    for (const { source, target: field, conversion } of fieldMappings) {
      if (field === null || !Object.hasOwn(values, source)) continue;
      const raw = values[source];
      if (blank(raw) && !(raw === '' && conversion === 'empty-null')) continue;
      const original = current[field];
      let proposed;
      try {
        proposed = convertImportValue(raw, conversion);
      } catch {
        row.status = 'invalid';
        row.reason = '字段「' + field + '」无法转换。';
        break;
      }
      if ((original !== null && !scalar(original)) || (proposed !== null && !scalar(proposed)) ||
          (proposed === null && !columns.find(c => c.name === field)?.nullable)) {
        row.status = 'invalid';
        row.reason = `字段「${field}」无法安全写入或比较。`;
        break;
      }
      if (original === proposed) continue;
      if (original !== null && proposed !== null) {
        const before = String(original), after = String(proposed);
        if (before === after || (numeric.has(field) && (req.dbType !== 'sqlite' || typeof original === 'number') &&
            decimalValue(before) === decimalValue(after))) continue;
      }
      row.cells.push({ field, original, proposed });
    }
    if (row.status !== 'invalid') row.status = row.cells.length ? 'changed' : 'unchanged';
  }
  return { match, rows, writeRestriction: sessionRestriction(req, registry, match, !!scope || match.kind === 'unique') };
}

export async function verifyUpdates(
  req: ImportTarget, registry: ConnectionRegistry, review: ImportReview, selection: ImportSelection[],
  check: () => void, scope?: BusinessScope,
) {
  if (!Array.isArray(selection) || !selection.length) throw new Error('请先勾选需要更新的字段。');
  const choices = new Map(review.rows.filter(row => row.status === 'changed').map(row => [row.position, row]));
  const mutations: Update[] = [];
  const fields = new Set<string>();
  const selected = selection.map(item => {
    if (!item || Object.keys(item).some(k => k !== 'position' && k !== 'fields')) throw Error('选中行无效，请重新核对。');
    const { position, fields: names } = item;
    const row = choices.get(position);
    if (!row || !Array.isArray(names) || !names.length || new Set(names).size !== names.length) {
      throw new Error('选中行无效，请重新核对。');
    }
    choices.delete(position);
    const cells = row.cells.filter(cell => names.includes(cell.field));
    if (cells.length !== names.length) throw new Error('存在未审核的更新字段。');
    for (const cell of cells) fields.add(cell.field);
    const primaryKeys = scope ? scope.identities.get(position) : row.matchValues;
    if (!primaryKeys) throw Error('目标记录身份已失效，请重新核对。');
    mutations.push({
      type: 'update', primaryKeys,
      changes: Object.fromEntries(cells.map(c => [c.field, c.proposed])),
      originalValues: Object.fromEntries(cells.map(c => [c.field, c.original])),
    });
    return row;
  });
  const keys = scope?.keys ?? Object.keys(selected[0].matchValues);
  const wanted = selected.map(r => r.matchValues);
  const found = scope ? await businessLookup(req, registry, scope, [...fields], wanted, check)
    : await lookup(req, registry, keys, [...fields], wanted);
  const conflicts = new Set<number>();
  const business: BusinessUpdate[] = [];
  for (const [i, mutation] of mutations.entries()) {
    const current = found.get(keyOf(wanted[i], keys));
    const expected = { ...mutation.primaryKeys, ...wanted[i], ...mutation.originalValues };
    if (!current || Object.entries(expected).some(([k, v]) => current[k] !== v)) {
      conflicts.add(selected[i].position);
    } else if (scope) business.push({ before: current, changes: mutation.changes });
  }
  const rows = review.rows.map(row => conflicts.has(row.position)
    ? { ...row, status: 'conflict' as const, reason: '记录已变化或删除' } : row);
  return { rows, mutations, business, conflicts: conflicts.size };
}

export async function updateExisting(req: ImportTarget, registry: ConnectionRegistry, mutations: Update[]) {
  const { connectionId, database, schema, tableOrCollection: table } = req;
  const result = await applyGridMutations(registry, { connectionId, database, schema, table, mutations });
  if (!result.success || result.affectedRows !== mutations.length) {
    throw new Error(result.error || '更新结果与预期不符，请核对目标表。');
  }
  return result.affectedRows;
}
