import type { Database } from 'sql.js';
import { quoteIdent } from '../../sdk/driver';
import { createStatements, type CreateDefinition, type CreateRequest, type CreateResult } from '../../drivers/schemaCreate';
import { schemaDigest } from '../../drivers/schemaSession';
import { inspectSqlite } from './schemaSession';

const unsupported = '仅支持带有可选主键和普通非唯一索引的 SQLite 基表，不能包含其他约束、触发器或表选项。';

function exists(db: Database, sql: string, table: string) {
  const stmt = db.prepare(sql, [table]);
  try { return stmt.step(); } finally { stmt.free(); }
}

// foreign_key_check only finds violating rows. A declaration in an empty
// child can also silently acquire a different parent when this table appears.
function checkIncomingKeys(db: Database, table: string) {
  let referenced: boolean;
  try {
    // Virtual tables can report no keys even when their module cannot be read.
    const objects = db.exec('PRAGMA main.table_list')[0]?.values;
    if (!objects?.some(row => row[1] === 'sqlite_schema') ||
        objects.some(row => row[0] !== 'main' || (row[2] !== 'table' && row[2] !== 'view'))) throw Error();
    referenced = exists(db, "SELECT 1 FROM main.sqlite_schema AS child " +
      "CROSS JOIN pragma_foreign_key_list(child.name,'main') AS fk " +
      "WHERE child.type='table' AND fk.[table]=? COLLATE NOCASE LIMIT 1", table);
  } catch {
    throw Error('无法核实 SQLite 主库中的外键声明，请检查虚表和系统目录。');
  }
  if (referenced) throw Error('已有 SQLite 外键引用目标表名，无法安全创建表。');
}

// PRAGMA alone omits CHECK, conflict policies and some collation/rowid details.
// Accept only the plain column and PK clauses that the generator can reproduce.
function plainDdl(ddl: string, table: string, { columns, primaryKey }: CreateDefinition) {
  const tokens = ddl.match(/"[^"]*"|\x60[^\x60]*\x60|\[[^\]]*\]|[\p{L}\p{N}_$]+|\S/gu) ?? [];
  let pos = 0;
  function take(word: string) {
    if (tokens[pos]?.toUpperCase() !== word) return false;
    pos++;
    return true;
  }
  function need(word: string) {
    if (!take(word)) throw Error(unsupported);
  }
  function name(value: string) {
    if (![value, '"' + value + '"', '`' + value + '`', '[' + value + ']'].includes(tokens[pos++])) {
      throw Error(unsupported);
    }
  }
  need('CREATE');
  need('TABLE');
  name(table);
  need('(');
  let inline = false;
  function inlineKey(column: string) {
    if (inline || primaryKey.length !== 1 || primaryKey[0] !== column) throw Error(unsupported);
    need('KEY');
    inline = true;
  }
  for (const [i, column] of columns.entries()) {
    if (i) need(',');
    name(column.name);
    need(column.type.toUpperCase());
    if (take('PRIMARY')) inlineKey(column.name);
    if (!column.nullable) { need('NOT'); need('NULL'); }
    else take('NULL');
    if (take('PRIMARY')) inlineKey(column.name);
  }
  if (primaryKey.length && !inline) {
    need(',');
    need('PRIMARY');
    need('KEY');
    need('(');
    for (const [i, key] of primaryKey.entries()) {
      if (i) need(',');
      name(key);
    }
    need(')');
  }
  need(')');
  need(';');
  if (pos !== tokens.length) throw Error(unsupported);
}

function source(db: Database, req: CreateRequest, storage: string) {
  const { structure, identity, revision, addableIndexes } = inspectSqlite(db, req.database, req.table, true, storage);
  const { indexes, columns, foreignKeys, ddl } = structure;
  const ordinary = indexes.filter(i => !i.primary);
  if (ordinary.some(i => i.unique || !addableIndexes.includes(i.name)) || foreignKeys.length ||
      columns.some(c => c.defaultValue !== null) ||
      exists(db, "SELECT 1 FROM main.sqlite_schema WHERE type='trigger' AND tbl_name=? COLLATE NOCASE", req.table)) {
    throw Error(unsupported);
  }
  // An INTEGER PRIMARY KEY alias for rowid has no backing index. All other PK
  // orders come from index_xinfo, not from the table's column order.
  const primary = indexes.find(i => i.primary);
  const keys = columns.filter(c => c.primaryKey);
  if (primary ? !primary.unique || primary.columns.length !== keys.length ||
      !keys.every(c => primary.columns.includes(c.name)) :
      keys.length && (keys.length !== 1 || keys[0].type.toUpperCase() !== 'INTEGER')) throw Error(unsupported);
  const definition: CreateDefinition = {
    columns: columns.map(({ name, type, nullable }) => ({ name, type, nullable })),
    primaryKey: primary?.columns ?? keys.map(c => c.name),
    // inspectSqlite sorts index names by JS code units and key parts by seqno.
    indexes: ordinary.map(({ name, columns }) => ({ name, columns })),
  };
  createStatements('sqlite', req, definition);
  plainDdl(ddl, req.table, definition);
  return { kind: 'source' as const, identity, revision, definition };
}

export function createSqlite(req: CreateRequest, storage: string, current: () => Database,
  write: (sql: string) => void): CreateResult {
  if (req.action === 'source') return source(current(), req, storage);
  const { sql, indexSql } = createStatements('sqlite', req, req.definition);
  const occupied = (name: string) => exists(current(), 'SELECT 1 FROM main.sqlite_schema WHERE name=? COLLATE NOCASE', name);
  if (occupied(req.table)) {
    throw Error('SQLite 主库中已有同名对象，不能创建表。');
  }
  if (req.definition.indexes.some(index => occupied(index.name))) {
    throw Error('SQLite 主库中已有同名对象，不能创建索引。');
  }
  checkIncomingKeys(current(), req.table);
  const identity = schemaDigest('sqlite', 'missing', storage, req.database, req.table, sql, indexSql);
  if (req.action === 'probe') return { kind: 'missing', identity, sql, indexSql };
  if (identity !== req.expected || sql !== req.sql || JSON.stringify(req.indexSql) !== JSON.stringify(indexSql)) {
    throw Error('SQLite 建表范围或语句已变化，请重新预览。');
  }
  // structureWork executes these on one private copy and publishes only after verification.
  write(sql);
  for (const statement of indexSql) write(statement);
  const actual = source(current(), req, storage);
  const observed = createStatements('sqlite', req, actual.definition);
  const count = current().exec('SELECT count(*) FROM main.' + quoteIdent(req.table, 'sqlite'));
  if (observed.sql !== sql || JSON.stringify(observed.indexSql) !== JSON.stringify(indexSql) ||
      count[0]?.values[0]?.[0] !== 0) {
    throw Error('新建 SQLite 表的结构或行数不符，未提交。');
  }
  return { kind: 'created', identity: actual.identity, definition: actual.definition, rows: 0 };
}
