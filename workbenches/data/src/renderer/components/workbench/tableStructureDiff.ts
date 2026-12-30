import type { ColumnMeta, DatabaseTree, IndexMeta, TableStructure } from '@host/src/shared/types/database';
import { qualifyTable, quoteIdent, type SqlDialect } from '@host/src/shared/utils/sqlUtils';
import { schemaTypes as typeRules } from '@host/src/shared/utils/schemaTypes';

export interface DiffTable {
  connectionId: string;
  database: string;
  schema?: string;
  table: string;
}
export interface StructureChange {
  object: string;
  source: string;
  target: string;
  risk: string;
  sql?: string;
}

export function sameTable(a: DiffTable, b: DiffTable) {
  return a.connectionId === b.connectionId && a.database === b.database && a.schema === b.schema && a.table === b.table;
}

export function availableTables(tree: DatabaseTree | undefined, connectionId: string) {
  const entries: DiffTable[] = [];
  for (const db of tree?.databases ?? []) {
    for (const entry of db.tables ?? []) if (entry.type === 'table')
      entries.push({ connectionId, database: db.name, table: entry.name, schema: entry.schema });
    for (const schema of db.schemas ?? []) {
      for (const entry of schema.tables) if (entry.type === 'table' && (!entry.schema || entry.schema === schema.name))
        entries.push({ connectionId, database: db.name, table: entry.name, schema: schema.name });
    }
  }
  return entries;
}

export function validateStructure(request: DiffTable, result: TableStructure) {
  if (request.database !== result.database || request.table !== result.table || request.schema !== result.schema)
    throw new Error('返回的库、Schema 或表名与请求不符，请刷新对象树。');
  if (!result.columns.length || !Array.isArray(result.indexes) || !Array.isArray(result.foreignKeys))
    throw new Error('表结构不完整，请核对表是否仍存在以及读取权限。');
  for (const list of [result.columns, result.indexes]) {
    if (new Set(list.map(item => item.name)).size !== list.length) throw new Error('列或索引名称重复，无法可靠对比。');
  }
  return result;
}

function appendColumn(dialect: SqlDialect, source: TableStructure, target: TableStructure, column: ColumnMeta) {
  // Metadata strings are untrusted. Never splice DDL, expressions or arbitrary type names into a script.
  if (dialect !== 'mysql' && dialect !== 'postgresql' && dialect !== 'sqlite') return;
  if ((dialect === 'postgresql' && !target.schema) || (dialect !== 'postgresql' && target.schema)) return;
  if (![dialect==='sqlite' ? 'main' : target.database, target.table, target.schema ?? '_', column.name]
    .every(value => /^[\p{L}\p{N}_$]+$/u.test(value))) return;
  if (column.nullable !== true || column.defaultValue !== null || column.primaryKey || column.autoIncrement || column.comment ||
    !typeRules[dialect].test(column.type) || /\b(?:generated|collate|check|as\s*\()\b/i.test(source.ddl) ||
    source.foreignKeys.some(fk => fk.column === column.name) ||
    source.indexes.some(index => index.columns.includes(column.name))) return;
  // Only a suffix of new columns is appendable without changing existing column order.
  if (target.columns.some((item, i) => source.columns[i]?.name !== item.name)) return;
  if (dialect !== 'postgresql' && target.columns.some(item => item.name.toLowerCase() === column.name.toLowerCase())) return;
  const name = dialect==='sqlite' ? 'main.'+quoteIdent(target.table,dialect) :
    qualifyTable(target.table, dialect, target.database, target.schema);
  return 'ALTER TABLE ' + name + ' ADD COLUMN ' + quoteIdent(column.name, dialect) + ' ' + column.type + ';';
}

function columnText(column?: ColumnMeta) {
  if (!column) return '—';
  return [column.type, column.nullable ? 'NULL' : 'NOT NULL', column.autoIncrement && '自增',
    column.defaultValue !== null && '默认值 ' + JSON.stringify(column.defaultValue), column.comment && '注释 ' + column.comment]
    .filter(Boolean).join(' · ');
}
function indexText(index?: IndexMeta) {
  if (!index) return '—';
  return [index.unique ? '唯一' : '普通', index.type, JSON.stringify(index.columns)].filter(Boolean).join(' · ');
}
const pk = (table: TableStructure) => table.indexes.find(index => index.primary)?.columns ??
  table.columns.filter(column => column.primaryKey).map(column => column.name);

export function diffStructures(dialect: SqlDialect, source: TableStructure, target: TableStructure) {
  const changes: StructureChange[] = [];
  const reference = new Map(source.columns.map(col => [col.name, col]));
  const current = new Map(target.columns.map(col => [col.name, col]));
  const a = source.columns.filter(c => current.has(c.name)).map(c => c.name);
  const b = target.columns.filter(c => reference.has(c.name)).map(c => c.name);
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    changes.push({ object: '共同列顺序', source: JSON.stringify(a), target: JSON.stringify(b), risk: '调整列序可能重建表。' });
  }
  let blockedSuffix = false;
  for (const name of new Set([...reference.keys(), ...current.keys()])) {
    const left = reference.get(name), right = current.get(name);
    if (left && right && left.type === right.type && left.nullable === right.nullable &&
      left.defaultValue === right.defaultValue && !!left.autoIncrement === !!right.autoIncrement &&
      (left.comment ?? '') === (right.comment ?? '')) continue;
    const sql = left && !right && !blockedSuffix ? appendColumn(dialect, source, target, left) : undefined;
    if (left && !right && !sql) blockedSuffix=true;
    const risk = !left ? '仅目标有，删除会丢失数据。' : right ? '修改可能截断数据或违反约束。'
      : sql ? '末尾新增可空列，可能锁表。' : '目标缺列，需手工核对类型、列序与约束。';
    changes.push({ object: '列 · ' + name, source: columnText(left), target: columnText(right), risk, sql });
  }
  const primary = [JSON.stringify(pk(source)), JSON.stringify(pk(target))];
  if (primary[0] !== primary[1]) {
    changes.push({ object: '主键', source: primary[0], target: primary[1], risk: '变更主键会影响唯一性和外键引用。' });
  }
  const indexes = (table: TableStructure) => new Map(table.indexes.filter(index => !index.primary).map(index => [index.name, index]));
  const left = indexes(source), right = indexes(target);
  for (const name of new Set([...left.keys(), ...right.keys()])) {
    const l = left.get(name), r = right.get(name);
    if (l && r && l.unique === r.unique && l.type === r.type && JSON.stringify(l.columns) === JSON.stringify(r.columns)) continue;
    changes.push({
      object: '索引 · ' + name, source: indexText(l), target: indexText(r),
      risk: l?.unique || r?.unique ? '可能改变唯一约束，需核对重复值。' : '新增、删除或重建可能锁表或影响查询计划。',
    });
  }
  return changes;
}

export function reviewScript(changes: StructureChange[], selected: Set<number>) {
  const available = changes.flatMap((change,i)=>change.sql?[i]:[]);
  if (selected.size>available.length || available.slice(0,selected.size).some(i=>!selected.has(i))) return '';
  const sql = changes.flatMap((change, index) => selected.has(index) && change.sql ? [change.sql] : []);
  return sql.length ? ['-- 仅供审阅。运行前请核对目标库、列顺序、依赖和锁表影响。', ...sql].join('\n') : '';
}
