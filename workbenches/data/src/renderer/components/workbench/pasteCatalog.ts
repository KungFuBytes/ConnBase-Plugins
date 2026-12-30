import type { DatabaseTree } from '@host/src/shared/types/database';
import type { TransferTable } from '@host/src/shared/types/transfer';

// A database without a loaded catalog is different from a loaded, empty Schema.
export function pasteCatalog(tree: DatabaseTree | undefined, target: TransferTable, engine: string | undefined, source: string) {
  const matches = tree?.databases.filter(db => db.name === target.database);
  const db = matches?.length === 1 ? matches[0] : undefined;
  const pg = engine === 'postgresql';
  const schemas = pg ? [...new Set(db?.schemas?.map(group => group.name).filter(Boolean))] : [];
  const blocked = (error: string) => ({ schemas, tables: [] as string[], occupied: false, error });
  if (!db || (pg && (!schemas.length || db.schemas?.length !== schemas.length)))
    return blocked('目标库目录未完整载入，请刷新对象树。');
  if (pg && !target.schema) return blocked('请先选择目标 Schema。');
  const scope = pg ? db.schemas?.find(group => group.name === target.schema) : db;
  if (!Array.isArray(scope?.tables) || (pg && !Array.isArray(scope.views)) ||
      (pg ? db.tables?.length || db.views?.length : target.schema || db.schemas?.length))
    return blocked('目标对象目录不完整或范围不一致，请刷新对象树。');
  // Count both kinds, so a view cannot be mistaken for a uniquely named table.
  const names = new Map<string, number>();
  const key = (name: string) => engine === 'sqlite' ? name.replace(/[A-Z]/g, c => c.toLowerCase()) : name;
  for (const entry of [...scope.tables, ...(scope.views ?? [])]) {
    const name = key(entry.name);
    names.set(name, (names.get(name) ?? 0) + 1);
  }
  const tables = scope.tables.filter(t => t.type === 'table' && t.name &&
    (t.schema === undefined || t.schema === target.schema) && names.get(key(t.name)) === 1).map(t => t.name);
  return { schemas, tables, occupied: names.has(key(source)), error: '' };
}
