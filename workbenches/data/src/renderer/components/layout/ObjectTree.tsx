import React, { useState } from 'react';
import {
  ArrowLeftRight,
  FileClock,
  Braces,
  ChevronDown,
  ChevronRight,
  Code2,
  Columns3,
  Database,
  Eye,
  FolderOpen,
  FolderTree,
  KeyRound,
  LayoutPanelTop,
  Link2,
  ListTree,
  Loader2,
  Network,
  Pin,
  Plus,
  SearchCode,
  Table2,
  Terminal,
  Wrench,
} from 'lucide-react';
import type { ConnectionConfig } from '@host/src/shared/types/connection';
import type { TableMeta } from '@host/src/shared/types/database';
import { isSqlDb, qualifyTable } from '@host/src/shared/utils/sqlUtils';
import { connectorFor, providesBinlog } from '@host/src/shared/plugins/catalog';
import { structureCacheKey, useAppStore } from '@host/src/renderer/store/useAppStore';
import { TableStructureDiffDialog } from '../workbench/TableStructureDiffDialog';
import type { DiffTable } from '../workbench/tableStructureDiff';
import { ObjectBrowser, useObjectCatalog } from './ObjectBrowser';
import { useObjectTransfer } from './ObjectTransfer';
import { RoutineFolder } from '@host/src/renderer/components/layout/RoutineBrowser';
import { supportsOnlineSearch } from './OnlineObjectSearch';
import { filterObjects, objectId, type CatalogEntry } from './sqlObjects';
import { Button } from '@host/src/renderer/design-system/index';

interface ObjectTreeProps {
  connection: ConnectionConfig;
  filter: string;
}

export const ObjectTree: React.FC<ObjectTreeProps> = ({ connection, filter }) => {
  const sqlTree = useAppStore((s) => s.sqlTrees[connection.id]);
  const mongoTree = useAppStore((s) => s.mongoTrees[connection.id]);
  const redisTree = useAppStore((s) => s.redisTrees[connection.id]);
  const esTree = useAppStore((s) => s.esTrees[connection.id]);
  const loading = useAppStore((s) => s.loadingSchemas[connection.id]);
  const tableStructures = useAppStore((s) => s.tableStructures);
  const loadTableStructure = useAppStore((s) => s.loadTableStructure);
  const openTab = useAppStore((s) => s.openTab);
  const openBinlog = useAppStore(s => s.openBinlog);
  const binlog = useAppStore(s => connection.type === 'mysql' && providesBinlog(connectorFor(s.plugins, connection)));

  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [loadingTable, setLoadingTable] = useState<Record<string, boolean>>({});
  const [failed, setFailed] = useState<Record<string,boolean>>({});
  const [compareTable, setCompareTable] = useState<DiffTable>();
  const [browser, setBrowser] = useState<{item?: CatalogEntry; query?: string; pinned?: boolean; saved?:boolean; online?:boolean}>();
  const [limits, setLimits] = useState<Record<string,number>>({});
  const catalog = useObjectCatalog(connection,sqlTree);
  const transfer = useObjectTransfer(connection,catalog.session,sqlTree);
  const {directory,pins,toggle} = catalog;
  React.useEffect(()=>{ setBrowser(undefined); },[catalog.session,sqlTree,connection.id,connection.type,connection.updatedAt]);

  const q = filter.trim().toLowerCase();
  const matches = React.useMemo(()=>q ? filterObjects(directory.items,{query:q}) : [],[directory,q]);
  const pinned = React.useMemo(()=>filterObjects(directory.items,{pinned:pins}),[directory,pins]);

  const toggleNode = (key: string, defaultOpen=false) => {
    setExpanded((prev) => ({ ...prev, [key]: !(prev[key] ?? defaultOpen) }));
  };

  const handleToggleTableMeta = async ({id:nodeKey, database, name, schema}: CatalogEntry) => {
    const nextOpen = !expanded[nodeKey];
    setExpanded((prev) => ({ ...prev, [nodeKey]: nextOpen }));
    if (nextOpen) {
      setLoadingTable((prev) => ({ ...prev, [nodeKey]: true }));
      const data = await loadTableStructure(connection.id, database, name, schema, true);
      setFailed(prev=>({...prev,[nodeKey]:!data}));
      setLoadingTable((prev) => ({ ...prev, [nodeKey]: false }));
    }
  };

  // A deployment can refresh its own connection while the audit receipt is still open.
  if (loading && !compareTable && !transfer.flow) {
    return (
      <div className="flex items-center gap-2 pl-7 py-2 text-xs text-[var(--cb-muted)]">
        <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--cb-accent)]" />
        加载对象结构中...
      </div>
    );
  }

  // ─── SQL Object Tree ─────────────────────────────────────────
  if (isSqlDb(connection.type)) {
    const online = supportsOnlineSearch(connection.type);
    if (!online && !sqlTree?.databases.length && !catalog.local.pins.length && !catalog.local.error && !transfer.flow && !compareTable) {
      return (
        <div className="pl-7 py-1.5 text-xs text-[var(--cb-muted)]">暂无可见数据库</div>
      );
    }

    const dialect = connection.type;
    const openTable = (item: CatalogEntry, fresh = false) => {
      const state = useAppStore.getState();
      if (catalog.session?.status !== 'connected' || catalog.session !== state.statuses[connection.id] ||
        state.sqlTrees[connection.id] !== sqlTree) return;
      setBrowser(undefined);
      openTab({kind:'sql-table',title:item.name,connectionId:connection.id,dbType:dialect,
        database:item.database,schema:item.schema,table:item.name}, !fresh);
    };
    const renderTableRow = (dbName: string, tbl: TableMeta, schemaName=tbl.schema) => {
      const nodeKey = objectId(dbName,schemaName,tbl.name,tbl.type);
      const item = directory.byId.get(nodeKey);
      if (!item) return null;
      const isOpen = Boolean(expanded[nodeKey]);
      const data = tableStructures[structureCacheKey(connection.id, dbName, tbl.name, schemaName)];
      const struct = !failed[nodeKey] && data?.database===dbName && data.schema===schemaName &&
        data.table===tbl.name ? data : undefined;
      const isView = tbl.type === 'view';
      const address = {
        connectionId: connection.id, database: dbName, schema: schemaName ?? tbl.schema, table: tbl.name,
      };
      const compare = () => setCompareTable(address);

      return (
        <div key={nodeKey}>
          <div className="group flex items-center gap-1 pl-9 pr-2 py-1 text-xs rounded hover:bg-[var(--cb-hover)] cursor-pointer"
            {...(!isView && transfer.events(address,compare))}>
            <button
              disabled={loadingTable[nodeKey]} aria-expanded={isOpen} aria-label={'切换字段 '+item.label}
              onClick={(e) => {
                e.stopPropagation();
                void handleToggleTableMeta(item);
              }}
              className="p-0.5 text-[var(--cb-muted)] hover:text-[var(--cb-text)]"
            >
              {isOpen ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
            </button>
            <button className="shrink-0 p-0.5 hover:bg-[var(--cb-active)]" title="查看 DDL、依赖和固定选项"
              aria-label={'对象详情 '+item.label} onClick={()=>setBrowser({item})}>
              {isView ? (
                <Eye className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
              ) : (
                <Table2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
              )}
            </button>
            <button className="flex items-center gap-1.5 flex-1 min-w-0" aria-label={'打开 '+item.label}
              aria-haspopup={isView ? undefined : 'menu'}
              title={item.label+(!isView && transfer.supported ? ' · 右击复制或粘贴表' : '')} onClick={()=>openTable(item)}>
              <span className="truncate text-[var(--cb-text)]">{q ? item.label : tbl.name}</span>
              {tbl.rowCount !== undefined && (
                <span className="text-[10px] text-[var(--cb-muted)] ml-auto shrink-0 group-hover:hidden">
                  {tbl.rowCount}
                </span>
              )}
            </button>
            <button className={'p-0.5 rounded shrink-0 '+(pins.has(item.id)?'text-[var(--cb-accent)]':
              'hidden group-hover:flex group-focus-within:flex text-[var(--cb-secondary)]')}
              title="只在当前连接会话中固定" aria-label={(pins.has(item.id)?'取消固定 ':'固定 ')+item.label}
              onClick={()=>toggle(item)}><Pin size={12}/></button>
            <div className="hidden group-hover:flex group-focus-within:flex items-center gap-0.5 shrink-0">
              {!isView && binlog && <button title="查看此表的 Binlog 事件" aria-label={'查看 Binlog ' + dbName + '.' + tbl.name}
                onClick={() => openBinlog(connection.id, 'tools.binlog', undefined, { database: dbName, table: tbl.name })}
                className="p-1 rounded text-[var(--cb-secondary)] hover:text-[var(--cb-accent)]">
                <FileClock className="w-3 h-3" />
              </button>}
              {!isView && <button title="对比表结构" aria-label={'对比表结构 ' + tbl.name}
                onClick={compare} className="p-1 rounded text-[var(--cb-secondary)] hover:text-[var(--cb-accent)]">
                <ArrowLeftRight className="w-3 h-3" />
              </button>}
              {!isView && (
                <button
                  title="表结构与 DDL 设计"
                  onClick={(e) => {
                    e.stopPropagation();
                    openTab(
                      {
                        kind: 'sql-designer',
                        title: `设计 · ${tbl.name}`,
                        connectionId: connection.id,
                        dbType: connection.type,
                        database: dbName,
                        schema: schemaName,
                        table: tbl.name,
                      },
                      true
                    );
                  }}
                  className="p-1 rounded hover:bg-brand-500/20 text-[var(--cb-secondary)] hover:text-amber-400"
                >
                  <Wrench className="w-3 h-3" />
                </button>
              )}
              <button
                title="新建 SELECT 查询"
                onClick={(e) => {
                  e.stopPropagation();
                  const qualified = qualifyTable(tbl.name,dialect,dbName,schemaName);
                  const initialSql = dialect==='mssql' ? `SELECT TOP (100) * FROM ${qualified};\n`
                    : dialect==='dameng' ? `SELECT * FROM ${qualified} WHERE ROWNUM <= 100;\n`
                    : `SELECT * FROM ${qualified} LIMIT 100;\n`;
                  openTab(
                    {
                      kind: 'sql-query',
                      title: `查询 · ${tbl.name}`,
                      connectionId: connection.id,
                      dbType: connection.type,
                      database: dbName,
                      initialSql,
                    },
                    false
                  );
                }}
                className="p-1 rounded hover:bg-brand-500/20 text-[var(--cb-secondary)] hover:text-sky-400"
              >
                <Code2 className="w-3 h-3" />
              </button>
            </div>
          </div>

          {isOpen && (
            <div className="pl-14 pr-2 py-0.5 space-y-0.5 border-l border-[var(--cb-border)] ml-11">
              {loadingTable[nodeKey] ? (
                <div className="flex items-center gap-1.5 py-1 text-[11px] text-[var(--cb-muted)]">
                  <Loader2 className="w-3 h-3 animate-spin" />
                  读取字段中...
                </div>
              ) : struct ? (
                <>
                  {struct.columns.map((col) => (
                    <div
                      key={col.name}
                      className="flex items-center justify-between gap-2 py-0.5 text-[11px] text-[var(--cb-secondary)]"
                    >
                      <span className="flex items-center gap-1.5 min-w-0 truncate">
                        {col.primaryKey ? (
                          <KeyRound className="w-3 h-3 text-amber-400 shrink-0" />
                        ) : (
                          <Columns3 className="w-3 h-3 text-[var(--cb-muted)] shrink-0" />
                        )}
                        <span className="truncate font-mono-code text-[var(--cb-text)]">
                          {col.name}
                        </span>
                      </span>
                      <span className="text-[10px] font-mono-code text-[var(--cb-muted)] shrink-0">
                        {col.type}
                      </span>
                    </div>
                  ))}

                  {struct.indexes.length > 0 && (
                    <div className="pt-1 mt-1 border-t border-[var(--cb-border)]/60">
                      <div className="text-[10px] uppercase tracking-wider text-[var(--cb-muted)] mb-0.5">
                        索引 ({struct.indexes.length})
                      </div>
                      {struct.indexes.map((idx) => (
                        <div
                          key={idx.name}
                          className="flex items-center gap-1.5 py-0.5 text-[11px] text-[var(--cb-secondary)] truncate"
                        >
                          <ListTree className="w-3 h-3 text-[var(--cb-accent)] shrink-0" />
                          <span className="truncate font-mono-code">{idx.name}</span>
                          {idx.unique && (
                            <span className="text-[9px] px-1 rounded bg-brand-500/20 text-[var(--cb-accent)]">
                              UQ
                            </span>
                          )}
                        </div>
                      ))}
                    </div>
                  )}

                  {struct.foreignKeys.length > 0 && (
                    <div className="pt-1 mt-1 border-t border-[var(--cb-border)]/60">
                      <div className="text-[10px] uppercase tracking-wider text-[var(--cb-muted)] mb-0.5">
                        外键 ({struct.foreignKeys.length})
                      </div>
                      {struct.foreignKeys.map((fk) => (
                        <div
                          key={fk.name}
                          className="flex items-center gap-1.5 py-0.5 text-[11px] text-[var(--cb-secondary)] truncate"
                        >
                          <Link2 className="w-3 h-3 text-cyan-400 shrink-0" />
                          <span className="truncate font-mono-code">
                            {fk.column} → {fk.referencedTable}.{fk.referencedColumn}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              ) : <div className="text-xs text-[var(--cb-muted)]">字段未知，请重新展开。</div>}
            </div>
          )}
        </div>
      );
    };

    const groupRows = (key: string, db: string, tables: TableMeta[] = [], views: TableMeta[] = [], schema?: string) => {
      const limit = limits[key] ?? 100;
      const size = tables.length + views.length;
      const visible = tables.slice(0,limit).concat(views.slice(0,Math.max(0,limit-tables.length)));
      return <>
        {visible.map(t=>renderTableRow(db,t,schema))}
        {size>limit && <button className="pl-9 text-xs text-[var(--cb-accent)]" onClick={()=>
          setLimits(old=>({...old,[key]:limit+100}))}>再显示 {Math.min(100,size-limit)} 个（共 {size} 个）</button>}
        {!size && <div className="pl-9 text-xs text-[var(--cb-muted)]">暂无可见表或视图</div>}
      </>;
    };
    return (
      <div className="py-0.5 space-y-0.5">
        {transfer.popup}
        {transfer.flow}
        {compareTable && <TableStructureDiffDialog dialect={connection.type} initial={compareTable}
          close={() => setCompareTable(undefined)} />}
        {browser && (!browser.item || directory.byId.get(browser.item.id)===browser.item) &&
          <ObjectBrowser {...catalog} initial={browser} connection={connection}
          close={()=>setBrowser(undefined)} openTable={openTable}/>}
        <div className="cb-object-tools">
          {(!online || !!directory.items.length || catalog.local.error) && <Button size="sm" variant="ghost" onClick={()=>setBrowser({query:filter})}>
            <SearchCode size={13}/>浏览对象 · {q ? matches.length : directory.items.length}
          </Button>}
          {online && <Button size="sm" variant="ghost" onClick={()=>setBrowser({online:true,query:filter})}>
            在线查找
          </Button>}
          {online && !directory.items.length && <Button size="sm" variant="ghost"
            onClick={()=>void useAppStore.getState().refreshSchema(connection.id,true)}>加载完整目录</Button>}
          {!!pinned.length && <Button size="sm" variant="ghost" title="仅当前连接会话"
            onClick={()=>setBrowser({pinned:true})}><Pin size={12}/>{pinned.length} 已固定</Button>}
          {!!catalog.local.pins.length && <Button size="sm" variant="ghost" title="管理加密工作区中的固定对象"
            onClick={()=>setBrowser({saved:true})}>本机固定 · {catalog.local.pins.length}</Button>}
        </div>
        <RoutineFolder connection={connection}/>
        {!q && pinned.slice(0,5).map(t=><button key={t.id} className="cb-object-shortcut"
          title={t.label} aria-label={'打开固定项 '+t.label} onClick={()=>openTable(t)}>
          <Pin size={12}/><span className="truncate">{t.label}</span>
        </button>)}
        {online && !directory.items.length && <div className="pl-7 text-xs text-[var(--cb-muted)]">
          {!sqlTree?'未加载完整目录':!sqlTree.databases.length?'暂无可见数据库':'目录中暂无可见表或视图'}
        </div>}
        {q ? <>
          {matches.slice(0,100).map(t=>renderTableRow(t.database,t))}
          {matches.length>100 && <button className="pl-7 text-xs text-[var(--cb-accent)]"
            onClick={()=>setBrowser({query:filter})}>查看全部 {matches.length} 个匹配对象</button>}
          {!matches.length && !!directory.items.length && <div className="pl-7 text-xs text-[var(--cb-muted)]">已加载目录中无匹配对象</div>}
        </> : sqlTree?.databases.map((db) => {
          const dbKey = JSON.stringify(['db',db.name]);
          const dbOpen = expanded[dbKey] ?? sqlTree.databases.length === 1;

          return (
            <div key={dbKey}>
              <div
                {...transfer.events({connectionId:connection.id,database:db.name,table:''})}
                onClick={() => toggleNode(dbKey, sqlTree.databases.length===1)}
                className="group flex items-center gap-1.5 pl-5 pr-2 py-1 text-xs rounded hover:bg-[var(--cb-hover)] cursor-pointer"
              >
                {dbOpen ? (
                  <ChevronDown className="w-3.5 h-3.5 text-[var(--cb-muted)] shrink-0" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5 text-[var(--cb-muted)] shrink-0" />
                )}
                <Database className="w-3.5 h-3.5 text-[var(--cb-accent)] shrink-0" />
                <button aria-label={'数据库 '+db.name} aria-expanded={dbOpen} aria-haspopup={transfer.supported ? 'menu' : undefined}
                  title={db.name+(transfer.supported ? ' · 右击粘贴表' : '')}
                  className="font-medium text-left truncate text-[var(--cb-text)] flex-1">
                  {db.name}
                </button>
                <button
                  title="查看 ER 关系图"
                  onClick={(e) => {
                    e.stopPropagation();
                    openTab(
                      {
                        kind: 'er-diagram',
                        title: `ER · ${db.name}`,
                        connectionId: connection.id,
                        dbType: connection.type,
                        database: db.name,
                      },
                      true
                    );
                  }}
                  className="hidden group-hover:flex p-0.5 rounded hover:bg-brand-500/20 text-[var(--cb-secondary)] hover:text-[var(--cb-accent)]"
                >
                  <Network className="w-3 h-3" />
                </button>
                <button
                  title="新建数据表"
                  onClick={(e) => {
                    e.stopPropagation();
                    openTab(
                      {
                        kind: 'sql-designer',
                        title: `新建表 · ${db.name}`,
                        connectionId: connection.id,
                        dbType: connection.type,
                        database: db.name,
                        schema: connection.type === 'postgresql' ? 'public' : undefined,
                        table: '',
                      },
                      false
                    );
                  }}
                  className="hidden group-hover:flex p-0.5 rounded hover:bg-brand-500/20 text-[var(--cb-secondary)] hover:text-emerald-400"
                >
                  <Plus className="w-3 h-3" />
                </button>
                <button
                  title="在该库新建 SQL 查询"
                  onClick={(e) => {
                    e.stopPropagation();
                    openTab(
                      {
                        kind: 'sql-query',
                        title: `查询 · ${db.name}`,
                        connectionId: connection.id,
                        dbType: connection.type,
                        database: db.name,
                        initialSql: '',
                      },
                      false
                    );
                  }}
                  className="hidden group-hover:flex p-0.5 rounded hover:bg-brand-500/20 text-[var(--cb-secondary)] hover:text-sky-400"
                >
                  <Code2 className="w-3 h-3" />
                </button>
              </div>

              {dbOpen && (
                <div>
                  {db.schemas?.length ? (
                    db.schemas.map((sc) => {
                      const scKey = JSON.stringify(['sc',db.name,sc.name]);
                      const scOpen = expanded[scKey] ?? sc.name === 'public';

                      return (
                        <div key={scKey}>
                          <div
                            {...transfer.events({connectionId:connection.id,database:db.name,schema:sc.name,table:''})}
                            onClick={() => toggleNode(scKey,sc.name==='public')}
                            className="flex items-center gap-1.5 pl-7 pr-2 py-1 text-xs rounded hover:bg-[var(--cb-hover)] cursor-pointer text-[var(--cb-secondary)]"
                          >
                            {scOpen ? (
                              <ChevronDown className="w-3 h-3 shrink-0" />
                            ) : (
                              <ChevronRight className="w-3 h-3 shrink-0" />
                            )}
                            <FolderTree className="w-3.5 h-3.5 text-violet-400 shrink-0" />
                            <button aria-label={'Schema '+db.name+'.'+sc.name} aria-expanded={scOpen}
                              aria-haspopup={transfer.supported ? 'menu' : undefined}
                              title={sc.name+(transfer.supported ? ' · 右击粘贴表' : '')}
                              className="truncate text-left flex-1">{sc.name}</button>
                            <span className="ml-auto text-[10px] text-[var(--cb-muted)]">
                              {sc.tables.length + sc.views.length}
                            </span>
                          </div>
                          {scOpen && (
                            <div>
                              {groupRows(scKey,db.name,sc.tables,sc.views,sc.name)}
                            </div>
                          )}
                        </div>
                      );
                    })
                  ) : db.tables || db.views ? groupRows(dbKey,db.name,db.tables,db.views) :
                    <div className="pl-9 text-xs text-[var(--cb-muted)]">对象范围未知，请刷新或检查权限。</div>}
                </div>
              )}
            </div>
          );
        })}
      </div>
    );
  }

  // ─── MongoDB Object Tree ─────────────────────────────────────
  if (connection.type === 'mongodb') {
    if (!mongoTree || mongoTree.length === 0) {
      return <div className="pl-7 py-1.5 text-xs text-[var(--cb-muted)]">暂无数据库</div>;
    }

    return (
      <div className="py-0.5 space-y-0.5">
        {mongoTree.map((db) => {
          const dbKey = `mdb::${db.name}`;
          const isOpen = expanded[dbKey] ?? mongoTree.length === 1;
          const cols = db.collections.filter((c) => !q || c.name.toLowerCase().includes(q));

          return (
            <div key={dbKey}>
              <div
                onClick={() => toggleNode(dbKey)}
                className="group flex items-center gap-1.5 pl-5 pr-2 py-1 text-xs rounded hover:bg-[var(--cb-hover)] cursor-pointer"
              >
                {isOpen ? (
                  <ChevronDown className="w-3.5 h-3.5 text-[var(--cb-muted)] shrink-0" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5 text-[var(--cb-muted)] shrink-0" />
                )}
                <Database className="w-3.5 h-3.5 text-green-400 shrink-0" />
                <span className="font-medium truncate flex-1">{db.name}</span>
                <button
                  title="打开 Mongo 命令终端"
                  onClick={(e) => {
                    e.stopPropagation();
                    openTab(
                      {
                        kind: 'terminal',
                        title: `Mongo · ${db.name}`,
                        connectionId: connection.id,
                        dbType: 'mongodb',
                        database: db.name,
                      },
                      false
                    );
                  }}
                  className="hidden group-hover:flex p-0.5 rounded hover:bg-green-500/20 text-[var(--cb-secondary)] hover:text-green-400"
                >
                  <Terminal className="w-3 h-3" />
                </button>
              </div>

              {isOpen && (
                <div>
                  {cols.map((col) => (
                    <div
                      key={`${db.name}::${col.name}`}
                      onClick={() =>
                        openTab(
                          {
                            kind: 'mongo-collection',
                            title: `${col.name}`,
                            connectionId: connection.id,
                            dbType: 'mongodb',
                            database: db.name,
                            collection: col.name,
                          },
                          true
                        )
                      }
                      className="flex items-center gap-2 pl-10 pr-2 py-1 text-xs rounded hover:bg-[var(--cb-hover)] cursor-pointer"
                    >
                      <Braces className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                      <span className="truncate flex-1">{col.name}</span>
                      {col.documentCount !== undefined && (
                        <span className="text-[10px] text-[var(--cb-muted)]">
                          {col.documentCount}
                        </span>
                      )}
                    </div>
                  ))}
                  {cols.length === 0 && (
                    <div className="pl-10 py-1 text-[11px] text-[var(--cb-muted)]">无集合</div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    );
  }

  // ─── Redis Object Tree ───────────────────────────────────────
  if (connection.type === 'redis') {
    if (!redisTree || redisTree.length === 0) {
      return <div className="pl-7 py-1.5 text-xs text-[var(--cb-muted)]">暂无 Redis DB</div>;
    }

    return (
      <div className="py-0.5 space-y-0.5">
        {redisTree
          .filter((d) => !q || `db${d.index}`.includes(q))
          .map((db) => (
            <div
              key={db.index}
              onClick={() =>
                openTab(
                  {
                    kind: 'redis-browser',
                    title: `db${db.index} · ${connection.name}`,
                    connectionId: connection.id,
                    dbType: 'redis',
                    redisDb: db.index,
                  },
                  true
                )
              }
              className="group flex items-center justify-between pl-6 pr-2 py-1 text-xs rounded hover:bg-[var(--cb-hover)] cursor-pointer"
            >
              <span className="flex items-center gap-2">
                <KeyRound
                  className={`w-3.5 h-3.5 ${
                    db.keyCount > 0 ? 'text-rose-400' : 'text-[var(--cb-muted)]'
                  }`}
                />
                <span className={db.keyCount > 0 ? 'font-medium text-[var(--cb-text)]' : 'text-[var(--cb-secondary)]'}>
                  db{db.index}
                </span>
              </span>
              <div className="flex items-center gap-1.5">
                <span
                  className={`text-[10px] px-1.5 py-0.2 rounded-full ${
                    db.keyCount > 0
                      ? 'bg-rose-500/15 text-rose-300 font-medium'
                      : 'text-[var(--cb-muted)]'
                  }`}
                >
                  {db.keyCount} keys
                </span>
                <button
                  title={`在 db${db.index} 打开 Redis CLI`}
                  onClick={(e) => {
                    e.stopPropagation();
                    openTab(
                      {
                        kind: 'terminal',
                        title: `Redis CLI (db${db.index})`,
                        connectionId: connection.id,
                        dbType: 'redis',
                        redisDb: db.index,
                      },
                      false
                    );
                  }}
                  className="hidden group-hover:flex p-0.5 rounded hover:bg-rose-500/20 text-[var(--cb-secondary)] hover:text-rose-400"
                >
                  <Terminal className="w-3 h-3" />
                </button>
              </div>
            </div>
          ))}
      </div>
    );
  }

  // ─── Elasticsearch Object Tree ───────────────────────────────
  if (connection.type === 'elasticsearch') {
    if (!esTree || esTree.length === 0) {
      return <div className="pl-7 py-1.5 text-xs text-[var(--cb-muted)]">暂无索引</div>;
    }

    const filtered = esTree.filter((idx) => !q || idx.name.toLowerCase().includes(q));
    return (
      <div className="py-0.5 space-y-0.5">
        {filtered.map((idx) => {
          const healthDot =
            idx.health === 'green'
              ? 'bg-emerald-400'
              : idx.health === 'yellow'
                ? 'bg-amber-400'
                : idx.health === 'red'
                  ? 'bg-rose-400'
                  : 'bg-slate-400';

          return (
            <div
              key={idx.name}
              onClick={() =>
                openTab(
                  {
                    kind: 'es-index',
                    title: idx.name,
                    connectionId: connection.id,
                    dbType: 'elasticsearch',
                    esIndex: idx.name,
                  },
                  true
                )
              }
              className="group flex items-center gap-2 pl-6 pr-2 py-1 text-xs rounded hover:bg-[var(--cb-hover)] cursor-pointer"
            >
              <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${healthDot}`} title={`health: ${idx.health}`} />
              <SearchCode className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
              <span className="truncate flex-1 font-mono-code text-[var(--cb-text)]">
                {idx.name}
              </span>
              <span className="text-[10px] text-[var(--cb-muted)] shrink-0">
                {idx.docsCount}
              </span>
            </div>
          );
        })}
      </div>
    );
  }

  // ─── SSH / SFTP Server Actions Tree ──────────────────────────
  if (connection.type === 'ssh') {
    return (
      <div className="py-1 space-y-0.5 pl-6 pr-2">
        <div
          onClick={() =>
            openTab(
              {
                kind: 'ssh-sftp',
                title: `SSH+SFTP · ${connection.name}`,
                connectionId: connection.id,
                dbType: 'ssh',
                sftpInitialPath: connection.sftpHomePath || '~',
              },
              true
            )
          }
          className="flex items-center gap-2 px-2 py-1.5 text-xs rounded hover:bg-[var(--cb-hover)] cursor-pointer text-[var(--cb-text)]"
        >
          <LayoutPanelTop className="w-3.5 h-3.5 text-purple-400 shrink-0" />
          <span className="truncate font-medium">SSH + SFTP 协同视图</span>
        </div>
        <div
          onClick={() =>
            openTab(
              {
                kind: 'ssh-terminal',
                title: `SSH · ${connection.name}`,
                connectionId: connection.id,
                dbType: 'ssh',
              },
              false
            )
          }
          className="flex items-center gap-2 px-2 py-1.5 text-xs rounded hover:bg-[var(--cb-hover)] cursor-pointer text-[var(--cb-secondary)] hover:text-[var(--cb-text)]"
        >
          <Terminal className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
          <span className="truncate">SSH 交互终端 (PTY)</span>
        </div>
        <div
          onClick={() =>
            openTab(
              {
                kind: 'sftp-browser',
                title: `SFTP · ${connection.name}`,
                connectionId: connection.id,
                dbType: 'ssh',
                sftpInitialPath: connection.sftpHomePath || '~',
              },
              true
            )
          }
          className="flex items-center gap-2 px-2 py-1.5 text-xs rounded hover:bg-[var(--cb-hover)] cursor-pointer text-[var(--cb-secondary)] hover:text-[var(--cb-text)]"
        >
          <FolderOpen className="w-3.5 h-3.5 text-amber-400 shrink-0" />
          <span className="truncate">SFTP 文件管理</span>
        </div>
      </div>
    );
  }

  return null;
};
