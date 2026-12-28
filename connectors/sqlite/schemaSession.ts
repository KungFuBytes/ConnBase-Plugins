import type { Database } from 'sql.js';
import { quoteIdent, type TableStructure } from '../../sdk/driver';
import { schemaDigest, schemaName, schemaType, type SchemaInspection } from '../../drivers/schemaSession';

function rows(db: Database, sql: string, args: string[] = []) {
  const stmt = db.prepare(sql, args);
  const result: Record<string, unknown>[] = [];
  try {
    while (stmt.step()) result.push(stmt.getAsObject());
    return result;
  } finally { stmt.free(); }
}

export function inspectSqlite(db: Database, database: string, table: string, baseOnly = true, storage = database): SchemaInspection {
  return inspectSqliteDetails(db, database, table, baseOnly, storage).inspection;
}

// CREATE also needs the physical index origin and sort semantics. Keep these
// local to the connector, outside the shared ALTER inspection contract.
export function inspectSqliteDetails(db: Database, database: string, table: string, baseOnly: boolean, storage: string) {
  const name = quoteIdent(table, 'sqlite');
  const catalog = rows(db, 'SELECT type,name,tbl_name,rootpage,sql FROM main.sqlite_schema ' +
    'WHERE tbl_name=? COLLATE NOCASE ORDER BY type,name', [table]);
  const entry = catalog.find(r => r.type === 'table' || r.type === 'view');
  const info = rows(db, 'PRAGMA main.table_list(' + name + ')').find(r => r.name === table && r.schema === 'main');
  if (!entry || !info || !entry.sql || (baseOnly && (info.type !== 'table' || entry.type !== 'table' ||
      !Number(entry.rootpage) || /^sqlite_/i.test(table)))) throw Error('请选择可核实的 SQLite 主库基表。');
  const ddl = String(entry.sql);
  const raw = rows(db, 'PRAGMA main.table_xinfo(' + name + ')');
  if (!raw.length || raw.length !== Number(info.ncol)) throw Error('SQLite 列信息不完整。');
  const columns = raw.map(c => ({
    name: String(c.name), type: String(c.type), nullable: !Number(c.notnull),
    defaultValue: c.dflt_value === null ? null : String(c.dflt_value),
    primaryKey: Number(c.pk) > 0, autoIncrement: Number(c.pk) > 0 && /\bAUTOINCREMENT\b/i.test(ddl),
  }));
  const foreign = rows(db, 'PRAGMA main.foreign_key_list(' + name + ')')
    .sort((a,b) => Number(a.id)-Number(b.id) || Number(a.seq)-Number(b.seq));
  const foreignKeys = foreign.map(f => ({
    name: 'fk_' + table + '_' + String(f.id), column: String(f.from),
    referencedTable: String(f.table), referencedColumn: f.to === null ? '' : String(f.to),
    onDelete: String(f.on_delete), onUpdate: String(f.on_update),
  }));
  const restricted = new Set(foreignKeys.map(f => f.column.toLowerCase()));
  const addableIndexes: string[] = [];
  const metadata: unknown[] = [];
  const keys = rows(db, 'PRAGMA main.index_list(' + name + ')')
    .sort((a,b) => String(a.name) < String(b.name) ? -1 : 1)
    .map(index => {
      const key = String(index.name);
      const parts = rows(db, 'PRAGMA main.index_xinfo(' + quoteIdent(key,'sqlite') + ')');
      const ordered = parts.filter(p => Number(p.key) === 1).sort((a,b) => Number(a.seqno)-Number(b.seqno));
      if (!ordered.length) throw Error('SQLite 索引元数据不完整。');
      const names = ordered.map(p => p.name === null ? '' : String(p.name));
      const unique = Number(index.unique) === 1;
      const primary = index.origin === 'pk';
      const simple = Number(index.partial) === 0 && names.length <= 32 && new Set(names).size === names.length &&
        ordered.every((p,i) => Number(p.seqno) === i && Number(p.cid) >= 0 && Number(p.desc) === 0 && p.coll === 'BINARY' &&
          schemaName('sqlite',names[i]) && raw.some(c => c.cid === p.cid && c.name === names[i] && Number(c.hidden) === 0));
      if (simple && !unique && index.origin === 'c' && schemaName('sqlite',key)) addableIndexes.push(key);
      else for (const n of names) restricted.add(n.toLowerCase());
      metadata.push([key, index.seq, index.origin, index.partial, unique, parts]);
      return { seq: index.seq, origin: index.origin, simple, index: { name: key, columns: names, primary, unique } };
    });
  const indexes = keys.map(key => key.index);
  const addableColumns = columns.filter((c,i) => c.nullable && !c.primaryKey && c.defaultValue === null &&
    Number(raw[i].hidden) === 0 && schemaName('sqlite',c.name) && schemaType('sqlite',c.type) &&
    !restricted.has(c.name.toLowerCase()) && !/\b(?:CHECK|COLLATE)\b/i.test(ddl) &&
    !indexes.some(idx => idx.columns.includes(''))).map(c => c.name);
  const structure: TableStructure = { database, table, columns, indexes, foreignKeys, ddl: ddl + ';' };
  // rootpage can be reused after DROP. The host binds a live session and we check the file
  // separately; including the whole-file stamp would invalidate unrelated steps in the same DB.
  const identity = schemaDigest('sqlite', storage, table, entry.rootpage);
  const inspection: SchemaInspection = { structure, identity, revision: schemaDigest(identity, info, catalog, raw, foreign, metadata),
    addableColumns, addableIndexes };
  return { inspection, keys, rawDdl: ddl, foreign };
}

export function verifyIndexOwners(db: Database, table: string, indexes: string[]) {
  if (!indexes.length) return;
  const owned = rows(db, 'PRAGMA main.index_list(' + quoteIdent(table,'sqlite') + ')');
  if (indexes.some(name => !owned.some(r => r.name === name && r.origin === 'c'))) {
    throw Error('索引不属于当前表或用于约束，请重新检查。');
  }
}
