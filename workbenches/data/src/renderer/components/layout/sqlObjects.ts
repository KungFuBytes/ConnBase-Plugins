import type { DatabaseTree, ForeignKeyMeta, TableMeta, TableStructure } from '@host/src/shared/types/database';
import type { SqlDialect } from '@host/src/shared/utils/sqlUtils';
import { readErTables } from '../workbench/erDiagram';

export const OBJECT_BATCH = 25;
export interface CatalogEntry extends TableMeta {
  id: string;
  database: string;
  label: string;
}
export interface ObjectCatalog {
  items: CatalogEntry[];
  byId: Map<string, CatalogEntry>;
  unknown: number;
}

export function objectId(database: string, schema: string | undefined, name: string, type: TableMeta['type']) {
  return JSON.stringify([database,schema,name,type]);
}

const display = (part: string) => /[."]/.test(part) ? '"' + part.replaceAll('"','""') + '"' : part;
export function catalogFor(tree?: DatabaseTree): ObjectCatalog {
  const byId = new Map<string, CatalogEntry>();
  const seen = new Set<string>();
  let unknown = 0;
  function add(database: string, entry: TableMeta, kind: TableMeta['type'], schema = entry.schema) {
    const id = objectId(database,schema,entry.name,kind);
    if (entry.type !== kind || entry.schema !== undefined && entry.schema !== schema || !entry.name) {
      unknown++;
      return;
    }
    if (seen.has(id)) {
      byId.delete(id);
      unknown++;
      return;
    }
    const label = [database, ...(schema ? [schema] : []), entry.name].map(display).join('.');
    seen.add(id);
    byId.set(id,{...entry,id,database,schema,label});
  }
  for (const db of tree?.databases ?? []) {
    if (!db.schemas?.length && !db.tables && !db.views) unknown++;
    db.tables?.forEach(t=>add(db.name,t,'table'));
    db.views?.forEach(t=>add(db.name,t,'view'));
    for (const group of db.schemas ?? []) {
      group.tables.forEach(t=>add(db.name,t,'table',group.name));
      group.views.forEach(t=>add(db.name,t,'view',group.name));
    }
  }
  return {items:[...byId.values()],byId,unknown};
}

export interface ObjectFilter {
  query?: string;
  schema?: string;
  database?: string;
  type?: string;
  pinned?: Set<string>;
}

export function filterObjects(items: CatalogEntry[], filter: ObjectFilter) {
  const q = filter.query?.trim().toLowerCase();
  return items.filter(item => (!filter.database || filter.database === item.database) &&
    (!filter.schema || filter.schema === item.schema) &&
    (!filter.type || filter.type === item.type) &&
    (!filter.pinned || filter.pinned.has(item.id)) &&
    (!q || item.label.toLowerCase().includes(q) || item.name.toLowerCase().includes(q) ||
      q === item.type || q === (item.type === 'table' ? '表' : '视图')));
}

export function validateStructure(item: CatalogEntry, structure: TableStructure) {
  if (item.database !== structure.database || item.schema !== structure.schema || item.name !== structure.table)
    throw new Error('返回的结构与数据库、Schema 或对象名不一致。');
  if (!structure.columns?.length || !Array.isArray(structure.foreignKeys) || !Array.isArray(structure.indexes) ||
    structure.columns.some(c=>!c || typeof c.name!=='string' || !c.name || typeof c.type!=='string') ||
    structure.indexes.some(index=>!index || typeof index.name!=='string' || !Array.isArray(index.columns)) ||
    structure.foreignKeys.some(fk=>!fk || [fk.name,fk.column,fk.referencedTable,fk.referencedColumn]
      .some(field=>typeof field!=='string' || !field)) ||
    new Set(structure.columns.map(c=>c.name)).size !== structure.columns.length)
    throw new Error('连接器返回的结构不完整。');
  return structure;
}

export function printableDdl(item: CatalogEntry, ddl?: string) {
  if (typeof ddl!=='string' || !/^\s*CREATE\s+/i.test(ddl)) return;
  if (item.type === 'table' && !/^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMPORARY\s+)?TABLE\s+/i.test(ddl)) return;
  // Some connectors synthesize CREATE TABLE for any column list, even for views.
  if (item.type === 'view' && !/^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:ALGORITHM\s*=\s*\w+\s+)?(?:DEFINER\s*=\s*.*?\s+)?(?:SQL\s+SECURITY\s+\w+\s+)?(?:MATERIALIZED\s+)?VIEW\s+/i.test(ddl)) return;
  return ddl;
}

export const crossDatabaseKeys = (dialect: SqlDialect) => ['mysql','oceanbase','dameng'].includes(dialect);
export function resolveForeignKey(directory: ObjectCatalog, source: CatalogEntry, fk: ForeignKeyMeta, dialect: SqlDialect) {
  const cross = crossDatabaseKeys(dialect);
  const database = cross && fk.referencedSchema ? fk.referencedSchema : source.database;
  const schema = cross && dialect !== 'dameng' ? undefined : fk.referencedSchema;
  if (source.schema && !schema) return;
  return directory.byId.get(objectId(database,schema,fk.referencedTable,'table'));
}

export interface Incoming {
  keys: ForeignKeyMeta[];
  error?: string;
  unknown: number;
}

export function incomingFrom(directory: ObjectCatalog, target: CatalogEntry, targetData: TableStructure,
  source: CatalogEntry, sourceData: Pick<TableStructure,'columns'|'foreignKeys'>, dialect: SqlDialect): Incoming {
  const found: Incoming = {keys:[],unknown:0};
  for (const fk of sourceData.foreignKeys) {
    if (fk.referencedTable !== target.name) continue;
    const ref = resolveForeignKey(directory,source,fk,dialect);
    if (ref && ref.id !== target.id) continue;
    if (!ref || !sourceData.columns.some(c=>c.name===fk.column) ||
        !targetData.columns.some(c=>c.name===fk.referencedColumn)) found.unknown++;
    else found.keys.push(fk);
  }
  return found;
}

/** Reuse the ER reader's three-worker scheduler. Keep only dependencies on the selected table. */
export async function readIncoming(directory: ObjectCatalog, target: CatalogEntry, targetData: TableStructure,
  dialect: SqlDialect, candidates: CatalogEntry[], read: (item: CatalogEntry)=>Promise<TableStructure>,
  signal: AbortSignal, progress: (done: number)=>void) {
  const updates = new Map<string,Incoming>();
  const batch = candidates.slice(0,OBJECT_BATCH);
  for (const database of new Set(batch.map(t=>t.database))) {
    if (signal.aborted) break;
    const tables = batch.filter(t=>t.database===database).map(t=>({...t,table:t.name}));
    const results = await readErTables(database,tables,async ({id})=>{
      const item = directory.byId.get(id)!;
      return validateStructure(item,await read(item));
    },signal,count=>progress(updates.size+count));
    for (const [id,result] of results) {
      updates.set(id,'error' in result ? {keys:[],unknown:0,error:result.error} :
        incomingFrom(directory,target,targetData,directory.byId.get(id)!,result,dialect));
    }
  }
  return updates;
}
