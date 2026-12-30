import type { ActiveConnectionState, ConnectionConfig } from '@host/src/shared/types/connection';
import type { DatabaseTree } from '@host/src/shared/types/database';
import type { TransferTable } from '@host/src/shared/types/transfer';
import { uniqueObject } from '@host/src/shared/types/objectPins';
import type { useAppStore } from '@host/src/renderer/store/useAppStore';
import { pasteCatalog } from '../workbench/pasteCatalog';

type State = Pick<ReturnType<typeof useAppStore.getState>, 'connections'|'statuses'|'sqlTrees'|'loadingSchemas'>;

// Identity, rather than the contents, detects reconnects and catalog replacements.
// The clipboard must not keep connection details, object comments or diagnostics alive.
const identities = new WeakMap<object, symbol>();
function identity(value: object) {
  if (!identities.has(value)) identities.set(value, Symbol());
  return identities.get(value)!;
}

export function captureCatalog(c: ConnectionConfig, session: ActiveConnectionState, tree: DatabaseTree) {
  return { id:c.id, type:c.type, revision:c.updatedAt, env:c.env, readOnly:!!c.readOnly,
    production:JSON.stringify(c.productionDatabases), session:identity(session), tree:identity(tree) };
}
export type CatalogStamp = ReturnType<typeof captureCatalog>;

export function currentCatalog(stamp: CatalogStamp, state: State) {
  const { id } = stamp;
  const c = state.connections.find(item => item.id === id);
  const session = state.statuses[id];
  const tree = state.sqlTrees[id];
  return !!c && c.type === stamp.type && c.updatedAt === stamp.revision && c.env === stamp.env &&
    !!c.readOnly === stamp.readOnly && JSON.stringify(c.productionDatabases) === stamp.production &&
    !state.loadingSchemas[id] && session?.status === 'connected' && !!tree &&
    identity(session) === stamp.session && identity(tree) === stamp.tree;
}

export function validSource(tree: DatabaseTree, table: TransferTable, engine: string) {
  const {database,schema,table:name} = table;
  return !!name && pasteCatalog(tree, table, engine, name).tables.includes(name) &&
    uniqueObject(tree,{database,schema,name,type:'table'});
}

export function destination(tree: DatabaseTree, node: TransferTable, engine: string, source: string) {
  if (node.table) return validSource(tree,node,engine) ? node : undefined;
  let target = node;
  if (engine === 'postgresql' && !node.schema) {
    const databases = tree.databases.filter(d => d.name === node.database);
    const schemas = databases.length === 1 ? databases[0].schemas : undefined;
    if (!schemas?.length || schemas.some(s => !s.name) || new Set(schemas.map(s => s.name)).size !== schemas.length)
      return;
    if (schemas.length > 1) return node;
    target = {...node,schema:schemas[0].name};
  }
  const catalog = pasteCatalog(tree,target,engine,source);
  if (catalog.error) return;
  if (catalog.tables.includes(source) && uniqueObject(tree, {
    database:target.database, schema:target.schema, name:source, type:'table',
  })) return {...target,table:source};
  return target;
}
