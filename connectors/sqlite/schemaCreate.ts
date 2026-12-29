import { isDeepStrictEqual } from 'node:util';
import type { Database } from 'sql.js';
import { quoteIdent, type TableStructure } from '../../sdk/driver';
import { createStatements, validateParent, type CreateAction, type CreateDefault, type CreateDefinition, type CreateParent,
  type CreateRequest, type CreateResult } from '../../drivers/schemaCreate';
import type { CycleRequest, CycleResult } from '../../drivers/schemaCycle';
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
  const foreignKeys: CreateDefinition['foreignKeys'] = [];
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
  function fields() {
    need('(');
    const names = [identifier()];
    while (take(',')) names.push(identifier());
    need(')');
    return names;
  }
  function action(): CreateAction {
    if (take('NO')) { need('ACTION'); return 'NO ACTION'; }
    if (take('CASCADE')) return 'CASCADE';
    if (take('RESTRICT')) return 'RESTRICT';
    need('SET');
    if (take('NULL')) return 'SET NULL';
    need('DEFAULT');
    return 'SET DEFAULT';
  }
  function constraint(inline?: string) {
    const name = take('CONSTRAINT') ? identifier() : null;
    if (take('UNIQUE')) {
      uniqueConstraints.push({ name, columns:inline ? [inline] : fields() });
      return;
    }
    if (!inline) { need('FOREIGN'); need('KEY'); }
    const local = inline ? [inline] : fields();
    need('REFERENCES');
    const parent = identifier(), references = fields();
    let onDelete: CreateAction | undefined, onUpdate: CreateAction | undefined;
    while (take('ON')) {
      if (!onDelete && take('DELETE')) onDelete = action();
      else if (!onUpdate && take('UPDATE')) onUpdate = action();
      else throw Error(unsupported);
    }
    foreignKeys.push({ name, columns:local, table:parent, references,
      onDelete:onDelete ?? 'NO ACTION', onUpdate:onUpdate ?? 'NO ACTION' });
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
        if (defaultValue !== null || raw === null) throw Error(unsupported);
        const wrapped = take('(');
        const token = tokens[pos++];
        if (!token || token !== raw) throw Error(unsupported);
        const clock = token.toUpperCase();
        if (clock==='CURRENT_DATE'||clock==='CURRENT_TIME'||clock==='CURRENT_TIMESTAMP') {
          if (wrapped) need(')');
          defaultValue = {kind:'clock',value:clock,precision:null};
        } else {
          if (wrapped) throw Error(unsupported);
          if (/^'(?:''|[^'])*'$/.test(raw)) defaultValue = { kind:'text', value:raw.slice(1,-1).replaceAll("''","'") };
          else defaultValue = { kind:'number', value:raw };
        }
      } else if (at('NOT') || at('NULL')) {
        if (allowsNull !== undefined) throw Error(unsupported);
        allowsNull = !take('NOT');
        need('NULL');
      } else {
        constraint(name);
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
      constraint();
    }
  }
  need(')');
  need(';');
  if (pos !== tokens.length || primary !== (primaryKey.length > 0)) throw Error(unsupported);
  return { columns:definitions, uniqueConstraints, foreignKeys };
}

type Scope = Pick<CreateRequest,'database'|'table'>;

function describe(db: Database, req: Scope, storage: string) {
  const { inspection, keys, rawDdl, foreign } = inspectSqliteDetails(db, req.database, req.table, true, storage);
  // Both the schema and table_xinfo can decode invalid bytes to the same
  // replacement character. Round-trip the bound text in the database encoding.
  if (!exists(db, "SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=? " +
      "AND CAST(sql AS BLOB)=CAST(? AS BLOB)", req.table, rawDdl)) {
    throw Error('SQLite 表定义包含无法原样读取的文本。');
  }
  const { structure, identity, revision } = inspection;
  const { indexes, columns } = structure;
  if (keys.some(({simple,origin,index}) => !simple ||
      (origin !== 'c' && !(index.unique && (origin === 'pk' || origin === 'u')))) ||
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
  // SQLite assigns foreign_key_list ids in reverse declaration order. Only
  // the original DDL carries names, explicit column lists and deferral policy.
  let offset = 0;
  for (const [id,fk] of [...parsed.foreignKeys].reverse().entries()) {
    for (const [seq,column] of fk.columns.entries()) {
      const part = foreign[offset++];
      if (!part || part.id !== id || part.seq !== seq || part.table !== fk.table ||
          part.from !== column || part.to !== fk.references[seq] || part.match !== 'NONE' ||
          part.on_delete !== fk.onDelete || part.on_update !== fk.onUpdate) throw Error(unsupported);
    }
  }
  if (offset !== foreign.length) throw Error(unsupported);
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

function source(db: Database, req: Scope, storage: string) {
  const table = describe(db, req, storage);
  // Verify only the direct parents here. Self references and cyclic source
  // graphs must not cause recursive traversal of the catalog.
  const definitions = new Map([[req.table,table.definition]]);
  for (const fk of table.definition.foreignKeys) {
    let parent = definitions.get(fk.table);
    if (!parent) {
      parent = describe(db, {database:req.database,table:fk.table}, storage).definition;
      definitions.set(fk.table,parent);
    }
    validateParent('sqlite',table.definition,fk,parent);
  }
  return table;
}

export function createSqlite(req: CreateRequest, storage: string, generation: string, current: () => Database,
  write: (sql: string) => void): CreateResult {
  if (req.action === 'source') return source(current(), req, storage);
  // Keep the stable table identity for cross-session comparisons. A raw write
  // can reuse the exact DDL and root page, so bind the revision to this session.
  const referenceRevision = (revision: string) => schemaDigest('sqlite-reference', generation, revision);
  if (req.action === 'reference') {
    const actual = source(current(),req,storage);
    return { ...actual, kind:'reference', revision:referenceRevision(actual.revision) };
  }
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
  verifyParents(current(), req.database, req.parents, storage, generation);
  write(sql);
  for (const statement of indexSql) write(statement);
  return created(current(), req, storage, generation);
}

function verifyParents(db:Database,database:string,parents:CreateParent[],storage:string,generation:string) {
  for (const parent of parents) {
    const actual = source(db, {database,table:parent.table}, storage);
    const matches = parent.kind === 'existing'
      ? actual.identity === parent.identity && schemaDigest('sqlite-reference',generation,actual.revision) === parent.revision
      : schemaDigest('sqlite-created',generation,actual.identity) === parent.identity;
    if (!matches || !isDeepStrictEqual(actual.definition,parent.definition)) {
      throw Error('SQLite 外键父表已变化，请重新预览。');
    }
    if (parent.kind === 'created' && exists(db, 'SELECT 1 FROM main.' + quoteIdent(parent.table,'sqlite') + ' LIMIT 1')) {
      throw Error('SQLite 外键父表已非空，请核对后重新预览。');
    }
  }
}

function created(db:Database,req:Scope & {sql:string;indexSql:string[]},storage:string,generation:string) {
  const actual = source(db, req, storage);
  const observed = createStatements('sqlite', req, actual.definition);
  const count = db.exec('SELECT count(*) FROM main.' + quoteIdent(req.table, 'sqlite'));
  if (observed.sql !== req.sql || !isDeepStrictEqual(observed.indexSql,req.indexSql) ||
      count[0]?.values[0]?.[0] !== 0) {
    throw Error('新建 SQLite 表的结构或行数不符，未提交。');
  }
  // Ask SQLite to resolve the keys after all independent unique indexes exist.
  // Only inspect the newly created empty table, never scan unrelated rows.
  if (actual.definition.foreignKeys.length &&
      db.exec('PRAGMA main.foreign_key_check(' + quoteIdent(req.table,'sqlite') + ')').length) {
    throw Error('新建 SQLite 表外键校验失败，未提交。');
  }
  return { kind: 'created' as const, identity: schemaDigest('sqlite-created',generation,actual.identity),
    definition: actual.definition, rows: 0 as const };
}

export function createSqliteCycle(req:CycleRequest, storage:string, generation:string, current:()=>Database,
  write:(sql:string)=>void, signal:AbortSignal,completed:()=>void):CycleResult {
  const {database,members}=req;
  if (current().exec('PRAGMA foreign_keys')[0]?.values[0]?.[0]!==1) throw Error('请先启用 SQLite 外键检查。');
  // Each incoming-key check must see the original catalog, before any sibling
  // introduces an intentional forward reference to a table that is still absent.
  for (const {table,definition,expected,sql,indexSql} of members) {
    signal.throwIfAborted();
    const proof=createSqlite({database,table,definition,action:'probe'},storage,generation,current,write);
    if (proof.kind!=='missing' || proof.identity!==expected || proof.sql!==sql || !isDeepStrictEqual(proof.indexSql,indexSql))
      throw Error('SQLite 目标表或索引范围已变化，请重新预览。');
  }
  if (req.action==='probe') return {kind:'ready'};
  verifyParents(current(),database,req.parents,storage,generation);
  // SQLite can reference a sibling before it exists. Keep all inline constraints
  // active and do not inspect the staged catalog until the last index is in place.
  for (const member of members) {
    write(member.sql);
    for (const statement of member.indexSql) write(statement);
    completed();
  }
  const db=current();
  if (db.exec('PRAGMA foreign_keys')[0]?.values[0]?.[0]!==1) throw Error('无法核实 SQLite 外键检查。');
  verifyParents(db,database,req.parents,storage,generation);
  return {kind:'created',tables:members.map(member=>{
    signal.throwIfAborted();
    const {identity,definition,rows}=created(db,{database,...member},storage,generation);
    if (!isDeepStrictEqual(definition,member.definition)) throw Error('新建 SQLite 表的定义不符，未提交。');
    return {table:member.table,identity,definition,rows};
  })};
}
