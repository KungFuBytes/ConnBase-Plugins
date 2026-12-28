import type { Database } from 'sql.js';
import { quoteIdent, type TableStructure } from '../../sdk/driver';
import { createStatements, type CreateDefault, type CreateDefinition, type CreateRequest, type CreateResult } from '../../drivers/schemaCreate';
import { schemaDigest, schemaName } from '../../drivers/schemaSession';
import { inspectSqliteDetails } from './schemaSession';

const unsupported = '无法完整复制 SQLite 表定义，请检查默认值、约束、索引、触发器和表选项。';

function exists(db: Database, sql: string, ...args: string[]) {
  const stmt = db.prepare(sql, args);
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

// PRAGMA omits constraint names and conflict policies, and strips parentheses
// from defaults. Match the whole DDL, including punctuation inside text literals.
function plainDdl({ ddl, table, columns }: TableStructure, primaryKey: string[]) {
  const tokens = ddl.match(/'(?:''|[^'])*'|"[^"]*"|\x60[^\x60]*\x60|\[[^\]]*\]|-?\d+(?:\.\d+)?|[\p{L}\p{N}_$]+|\S/gu) ?? [];
  const uniqueConstraints: CreateDefinition['uniqueConstraints'] = [];
  let pos = 0;
  const at = (word: string) => tokens[pos]?.toUpperCase() === word;
  function take(word: string) {
    if (!at(word)) return false;
    pos++;
    return true;
  }
  function need(word: string) {
    if (!take(word)) throw Error(unsupported);
  }
  function identifier() {
    const token = tokens[pos++];
    if (!token) throw Error(unsupported);
    const value = /^["\x60\[]/.test(token) ? token.slice(1,-1) : token;
    if (!schemaName('sqlite',value)) throw Error(unsupported);
    return value;
  }
  function uniqueName() {
    const name = take('CONSTRAINT') ? identifier() : null;
    need('UNIQUE');
    return name;
  }
  function fields() {
    need('(');
    const names = [identifier()];
    while (take(',')) names.push(identifier());
    need(')');
    return names;
  }
  need('CREATE');
  need('TABLE');
  if (identifier() !== table) throw Error(unsupported);
  need('(');
  let primary = false;
  function verifyPrimary(names: string[]) {
    if (primary || names.length !== primaryKey.length || names.some((name,i) => name !== primaryKey[i])) {
      throw Error(unsupported);
    }
    primary = true;
  }
  const definitions = columns.map(({name,type,nullable,defaultValue:raw},i) => {
    if (i) need(',');
    if (identifier() !== name) throw Error(unsupported);
    need(type.toUpperCase());
    let defaultValue: CreateDefault | null = null;
    let allowsNull: boolean | undefined;
    while (tokens[pos] !== ',' && tokens[pos] !== ')') {
      if (take('PRIMARY')) {
        need('KEY');
        verifyPrimary([name]);
      } else if (take('DEFAULT')) {
        if (defaultValue !== null || raw === null || tokens[pos++] !== raw) throw Error(unsupported);
        // The shared generator validates both the exact constant and the column's type.
        if (/^'(?:''|[^'])*'$/.test(raw)) defaultValue = { kind:'text', value:raw.slice(1,-1).replaceAll("''","'") };
        else defaultValue = { kind:'number', value:raw };
      } else if (at('NOT') || at('NULL')) {
        if (allowsNull !== undefined) throw Error(unsupported);
        allowsNull = !take('NOT');
        need('NULL');
      } else {
        uniqueConstraints.push({ name:uniqueName(), columns:[name] });
      }
    }
    if ((allowsNull ?? true) !== nullable || (raw === null) !== (defaultValue === null)) throw Error(unsupported);
    return {name,type,nullable,defaultValue};
  });
  while (take(',')) {
    if (take('PRIMARY')) {
      need('KEY');
      verifyPrimary(fields());
    } else {
      uniqueConstraints.push({ name:uniqueName(), columns:fields() });
    }
  }
  need(')');
  need(';');
  if (pos !== tokens.length || primary !== (primaryKey.length > 0)) throw Error(unsupported);
  return { columns:definitions, uniqueConstraints };
}

function source(db: Database, req: CreateRequest, storage: string) {
  const { inspection, keys, rawDdl } = inspectSqliteDetails(db, req.database, req.table, true, storage);
  // Both the schema and table_xinfo can decode invalid bytes to the same
  // replacement character. Round-trip the bound text in the database encoding.
  if (!exists(db, "SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=? " +
      "AND CAST(sql AS BLOB)=CAST(? AS BLOB)", req.table, rawDdl)) {
    throw Error('SQLite 表定义包含无法原样读取的文本。');
  }
  const { structure, identity, revision } = inspection;
  const { indexes, columns, foreignKeys } = structure;
  if (keys.some(({simple,origin,index}) => !simple ||
      (origin !== 'c' && !(index.unique && (origin === 'pk' || origin === 'u')))) || foreignKeys.length ||
      exists(db, "SELECT 1 FROM main.sqlite_schema WHERE type='trigger' AND tbl_name=? COLLATE NOCASE", req.table)) {
    throw Error(unsupported);
  }
  // An INTEGER PRIMARY KEY alias for rowid has no backing index. All other PK
  // orders come from index_xinfo, not from the table's column order.
  const primary = indexes.find(i => i.primary);
  const pk = columns.filter(c => c.primaryKey);
  if (primary ? !primary.unique || primary.columns.length !== pk.length ||
      !pk.every(c => primary.columns.includes(c.name)) :
      pk.length && (pk.length !== 1 || pk[0].type.toUpperCase() !== 'INTEGER')) throw Error(unsupported);
  const primaryKey = primary?.columns ?? pk.map(c => c.name);
  const parsed = plainDdl(structure, primaryKey);
  // A targetless UPSERT can hit different rows depending on which unique index
  // SQLite checks first. Build in reverse index_list order, including implicit
  // indexes. An INTEGER rowid alias has no physical index to put before UNIQUE.
  const creationOrder = [...keys].sort((a,b) => Number(b.seq) - Number(a.seq));
  if (creationOrder.some((key,i) => key.seq !== keys.length-1-i)) throw Error(unsupported);
  const unique = creationOrder.filter(k => k.index.unique);
  const declarations = [
    ...(primary ? [{origin:'pk',columns:primaryKey}] : []),
    ...parsed.uniqueConstraints.map(c => ({origin:'u',columns:c.columns})),
  ];
  if (unique.length < declarations.length || unique.some(({origin,index},i) => {
    const declared = declarations[i];
    if (!declared) return origin !== 'c';
    return origin !== declared.origin || index.columns.length !== declared.columns.length ||
      index.columns.some((column,j) => column !== declared.columns[j]);
  })) throw Error('无法按原顺序还原 SQLite 主键与唯一索引，可能改变冲突处理结果。');

  // Keep ordinary indexes in their canonical slots. Only unique slots depend
  // on creation order. Reading the staged table uses this same check.
  let position = declarations.length;
  const definition: CreateDefinition = {
    ...parsed, primaryKey,
    indexes: keys.filter(k => k.origin === 'c').map(key => {
      const index = key.index.unique ? unique[position++].index : key.index;
      return { name:index.name, columns:index.columns, unique:index.unique };
    }),
  };
  createStatements('sqlite', req, definition);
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
