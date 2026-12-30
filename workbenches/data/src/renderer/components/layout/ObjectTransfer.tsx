import { useCallback, useEffect, useLayoutEffect, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { ArrowLeftRight, Blocks, ClipboardPaste, Copy, X } from 'lucide-react';
import {boundToolsFor} from '@host/src/shared/plugins/catalog';
import { create } from 'zustand';
import type { ActiveConnectionState, ConnectionConfig } from '@host/src/shared/types/connection';
import type { ColumnMeta, DatabaseTree } from '@host/src/shared/types/database';
import type { TransferTable } from '@host/src/shared/types/transfer';
import { isSqlDb } from '@host/src/shared/utils/sqlUtils';
import { Alert, Button, Dialog, DialogBody, DialogFooter } from '@host/src/renderer/design-system/index';
import { getApi } from '@host/src/renderer/services/api';
import { useAppStore } from '@host/src/renderer/store/useAppStore';
import { TableStructureDiffDialog } from '../workbench/TableStructureDiffDialog';
import { validateStructure } from '../workbench/tableStructureDiff';
import { TransferDialog, transferEngine } from '../workbench/TransferDialog';
import { captureCatalog, currentCatalog, destination, validSource, type CatalogStamp } from './tableClipboard';
import { TableActionMenu, type MenuAnchor, type TableAction } from '@host/src/renderer/components/layout/TableActionMenu';

interface CopiedTable { source: TransferTable; from: CatalogStamp }
interface Paste extends CopiedTable { target: TransferTable; to: CatalogStamp }
interface Menu extends MenuAnchor { node: TransferTable; compare?: () => void; stamp?: CatalogStamp }

const useClipboard = create<{copied?: CopiedTable}>(()=>({}));
const clear = () => useClipboard.setState({copied:undefined});
const staleMessage = '连接或目录已变化，请重新复制表。';
useAppStore.subscribe((state,prev) => {
  if (state.statuses === prev.statuses && state.sqlTrees === prev.sqlTrees &&
    state.connections === prev.connections && state.loadingSchemas === prev.loadingSchemas) return;
  const copied = useClipboard.getState().copied;
  if (copied && !currentCatalog(copied.from,state)) clear();
});

function sourceScope({source}: CopiedTable) {
  const name = useAppStore.getState().connections.find(c=>c.id===source.connectionId)?.name;
  return [name,source.database,source.schema].filter(Boolean).join(' / ');
}

const sourceLabel = (item: CopiedTable) => sourceScope(item)+' / '+item.source.table;

export function CopiedTableBar() {
  const copied = useClipboard(s=>s.copied);
  if (!copied) return null;
  const label = sourceLabel(copied);
  return <div className="mt-2 flex items-center gap-1.5 text-xs text-[var(--cb-secondary)]">
    <ClipboardPaste size={13} className="shrink-0"/>
    <span role="status" className="min-w-0 flex-1 truncate" title={label+' · 右击其他连接的库、Schema 或表粘贴'}>
      待粘贴 · {copied.source.table}
    </span>
    <Button size="sm" variant="ghost" aria-label="取消复制表" title="取消复制表" onClick={clear}><X size={12}/></Button>
  </div>;
}

function live({from,to}: Paste) {
  const state = useAppStore.getState();
  return currentCatalog(from,state) && currentCatalog(to,state);
}

function PasteDialog({paste,close}: {paste: Paste; close: () => void}) {
  const {source,from,to,target} = paste;
  const [stale,setStale] = useState(()=>!live(paste));
  const [error,setError] = useState('');
  const [columns,setColumns] = useState<ColumnMeta[]>();
  const [createTarget,setCreateTarget] = useState<TransferTable>();
  // Invalidate even when a failed refresh leaves the old tree in place.
  useLayoutEffect(() => {
    const check = () => { if (!live(paste)) setStale(true); };
    check();
    return useAppStore.subscribe(check);
  },[paste]);
  useEffect(() => {
    if (!live(paste)) return;
    let cancelled = false;
    void getApi().sql.getTableStructure(source.connectionId,source.database,source.table,source.schema)
      .then(result => {
        if (cancelled || !live(paste)) return;
        const {columns} = validateStructure(source,result);
        if (!columns.some(c=>c.primaryKey)) setError('来源表没有主键，请复制带主键的表。');
        else setColumns(columns);
      })
      .catch(()=>{ if (!cancelled) setError('无法核实来源表结构，请检查读取权限并刷新对象树后重试。'); });
    return () => { cancelled = true; };
  },[paste,source]);

  if (createTarget && isSqlDb(from.type))
    return <TableStructureDiffDialog initial={source} initialCreateTarget={createTarget} dialect={from.type} close={close}/>;
  if (columns) return <TransferDialog source={source} revision={from.revision} columns={columns} onClose={close}
    paste={{target,stale,onCreate:from.type === to.type && !stale ? t=>{
      if (live(paste)) setCreateTarget(t);
      else setStale(true);
    } : undefined}}/>;
  const issue = stale ? staleMessage : error;
  return <Dialog open title="准备粘贴表" onClose={close}>
    <DialogBody>{issue ? <Alert tone="danger">{issue}</Alert> :
      <p role="status" className="break-all">正在读取来源表结构 · {sourceLabel(paste)}</p>}</DialogBody>
    <DialogFooter><Button onClick={close}>{issue ? '关闭' : '取消'}</Button></DialogFooter>
  </Dialog>;
}

function warn(title: string) {
  useAppStore.getState().pushToast({level:'warning',title});
}

export function useObjectTransfer(connection: ConnectionConfig, session?: ActiveConnectionState, tree?: DatabaseTree) {
  const [menu,setMenu] = useState<Menu>();
  const [flow,setFlow] = useState<Paste>();
  const dismiss = useCallback(()=>setMenu(undefined),[]);
  const supported = transferEngine(connection.type);
  const stamp = supported && session && tree ? captureCatalog(connection,session,tree) : undefined;
  const copied = useClipboard(s=>menu ? s.copied : undefined);
  const plugins=useAppStore(s=>s.plugins);
  useEffect(dismiss,[dismiss,tree,session,connection.id,connection.updatedAt,plugins]);

  function actions(node: TransferTable, compare?: () => void): TableAction[] {
    const items: TableAction[] = [];
    const state = useAppStore.getState();
    const clip = useClipboard.getState().copied;
    const current = stamp && tree && currentCatalog(stamp,state);
    if (supported && compare) items.push({
      label:'复制表', icon:<Copy size={14}/>, shortcut:'Ctrl+C',
      blocked:!current || !validSource(tree,node,connection.type) ? '请刷新目录并核对表名' : '',
      run:()=> {
        if (stamp && currentCatalog(stamp,useAppStore.getState())) useClipboard.setState({copied:{source:node,from:stamp}});
        else warn(staleMessage);
      },
    });
    if (supported) {
      const target = current && clip && destination(tree,node,connection.type,clip.source.table);
      items.push({
        label:'粘贴表', icon:<ClipboardPaste size={14}/>, shortcut:'Ctrl+V',
        blocked:!clip ? '请先复制表' : connection.readOnly ? '目标连接为只读' :
          node.connectionId===clip.from.id ? '请选择其他连接' : !target ? '请刷新目录并核对目标' : '',
        run:()=> {
          if (!clip || !stamp || !target || clip!==useClipboard.getState().copied) return warn(staleMessage);
          const paste = {...clip,to:stamp,target};
          if (live(paste)) setFlow(paste);
          else warn(staleMessage);
        },
      });
    }
    if (compare) items.push({label:'对比表结构',icon:<ArrowLeftRight size={14}/>,run:compare});
    if (compare && stamp && current && validSource(tree,node,connection.type)) {
      const roles=boundToolsFor(plugins,connection).filter(({binding})=>binding.access==='schema'||binding.access==='rows');
      for(const {tool,binding,label,workbenchId} of roles) {
        items.push({
          label,
          icon:<Blocks size={14}/>,
          run:()=>{
            const latest=useAppStore.getState();
            if(latest.plugins!==plugins || !currentCatalog(stamp,latest) || !validSource(tree,node,connection.type)) {
              return warn('连接、目录或工具已变化，请重新选择。');
            }
            const {connectionId,database,table,schema}=node;
            latest.launchBinding({connectionId,id:tool.id,role:binding.role,workbenchId,
              table:{database,table,...(connection.type==='postgresql' && {schema:schema??'public'})}});
          },
        });
      }
    }
    return items;
  }

  function events(node: TransferTable, compare?: () => void) {
    if (!supported && !compare) return {};
    function show(e: MouseEvent<HTMLDivElement> | KeyboardEvent<HTMLDivElement>) {
      e.preventDefault();
      e.stopPropagation();
      const trigger = (e.target as Element).closest('button') ?? e.currentTarget.querySelector('button[aria-haspopup]') ?? e.currentTarget;
      const rect = trigger.getBoundingClientRect();
      const mouse = 'clientX' in e && (e.clientX || e.clientY);
      setMenu({trigger,node,compare,stamp, x:mouse ? e.clientX : rect.left, y:mouse ? e.clientY : rect.bottom});
    }
    return {onContextMenu: show, onKeyDown:(e: KeyboardEvent<HTMLDivElement>)=>{
      if (!(e.target instanceof HTMLButtonElement) || !e.target.hasAttribute('aria-haspopup') || e.nativeEvent.isComposing) return;
      if (e.key==='ContextMenu' || (e.shiftKey && e.key==='F10')) return show(e);
      if (!supported || e.shiftKey || e.altKey || !(e.ctrlKey || e.metaKey)) return;
      const key = e.key.toLowerCase();
      if (key!=='v' && !(key==='c' && compare)) return;
      e.preventDefault();
      e.stopPropagation();
      const action = actions(node,compare).find(a=>a.label===(key==='v'?'粘贴表':'复制表'))!;
      if (action.blocked) warn(action.blocked);
      else action.run();
    }};
  }
  const popup = menu && (!menu.stamp || currentCatalog(menu.stamp,useAppStore.getState())) &&
    <TableActionMenu anchor={menu} actions={actions(menu.node,menu.compare)} dismiss={dismiss}
      caption={copied && sourceScope(copied)} table={copied?.source.table}/>;
  return {events,supported,popup,flow:flow && <PasteDialog paste={flow} close={()=>setFlow(undefined)}/>};
}
