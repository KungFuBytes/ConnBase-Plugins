import {useLayoutEffect,useMemo,useState} from 'react';
import {ArrowLeft,X} from 'lucide-react';
import {resultViews,snapshotLimits} from '@host/src/shared/types/pluginSnapshot';
import type {ScriptResult} from '@host/src/shared/types/pluginScript';
import {toolRevision} from '@host/src/shared/utils/binlogAnalysis';
import {Button,Select} from '@host/src/renderer/design-system/index';
import {useAppStore} from '@host/src/renderer/store/useAppStore';
import {ScriptOutput} from '@host/src/renderer/components/tools/ScriptRunner';
import {PluginSnapshotDialog} from './PluginSnapshotDialog';

interface Source {
  connectionId:string;
  source?:string;
  rows:number[];
  columns:{name:string}[];
}
interface SavedView {key:string;revision:string;scope:string;result:ScriptResult}
type Route=Omit<SavedView,'result'>;

/** Results belong to this exact selection. Opening another view never reuses its approval. */
export function usePluginResult({connectionId,source,columns,rows}:Source) {
  const installed=useAppStore(s=>s.localTools);
  const status=useAppStore(s=>s.statuses[connectionId]);
  const [saved,setSaved]=useState<SavedView[]>([]);
  const [active,setActive]=useState<string>();
  const [pending,setPending]=useState<Route>();
  const available=!!source && status?.status==='connected' && rows.length>0 && rows.length<=snapshotLimits.rows;
  const scope=available?JSON.stringify([connectionId,status.connectedAt,source,rows]):'';
  const tools=useMemo(()=>available?resultViews(installed):[],[installed,available]);
  const eligible=(route:Route)=>route.scope===scope && tools.some(({tool,key})=>
    key===route.key && toolRevision(tool)===route.revision);
  const valid=saved.filter(eligible);
  const latest=valid[valid.length-1];
  const visible=valid.find(v=>v.key===active);
  const entry=tools.find(t=>t.key===active);
  const preview=pending && eligible(pending)?tools.find(t=>t.key===pending.key):undefined;
  useLayoutEffect(()=>{
    if(valid.length!==saved.length)setSaved(valid);
    if(pending && !preview)setPending(undefined);
    if(active && !visible)setActive(undefined);
  },[scope,tools,saved,active,pending]);
  const select=(key:string)=>{
    const entry=tools.find(t=>t.key===key);
    if(!entry)return;
    if(valid.some(v=>v.key===key))setActive(key);
    else setPending({key,revision:toolRevision(entry.tool),scope});
  };

  const picker=tools.length>0 && <>
    {latest && <Button size="sm" onClick={()=>select(latest.key)} title={latest.key}>
      查看 {tools.find(t=>t.key===latest.key)?.view.label}
    </Button>}
    <div className="w-32 shrink-0">
      <Select aria-label="插件结果视图" size="sm" value="" onChange={event=>select(event.target.value)}>
        <option value="" disabled>插件视图</option>
        {tools.map(({view,tool,key})=><option value={key} key={key}>
          {view.label} · {tool.name} · {tool.author} · {tool.id}{valid.some(v=>v.key===key)?' · 已运行':''}
        </option>)}
      </Select>
    </div>
  </>;
  const dialog=pending && preview && <PluginSnapshotDialog key={pending.key} source={source}
    rows={rows} columns={columns} onClose={()=>setPending(undefined)}
    view={{revision:pending.revision,id:preview.view.id,accept:result=>{
      setSaved(items=>[...items.filter(item=>item.key!==pending.key),{...pending,result}]);
      setActive(pending.key);
      setPending(undefined);
    }}}/>;
  const panel=visible && entry && <section className="h-full flex flex-col min-h-0"
    aria-label={'结果视图 · '+entry.view.label}>
    <div className="flex flex-wrap shrink-0 items-center gap-2 border-b border-[var(--cb-border)] px-2 py-1 text-xs">
      <Button size="sm" autoFocus onClick={()=>setActive(undefined)}><ArrowLeft/>返回原表</Button>
      <strong className="truncate">{entry.view.label}</strong>
      <span className="truncate text-[var(--cb-muted)]" title={entry.key}>
        {entry.tool.name} · {entry.tool.author} · v{entry.tool.version} · 快照 {rows.length} 行
      </span>
      <Button size="sm" className="ml-auto" variant="ghost" onClick={()=>{
        setActive(undefined);setSaved(items=>items.filter(item=>item.key!==entry.key));
      }}><X/>清除视图</Button>
    </div>
    <div className="flex-1 min-h-0 overflow-auto"><ScriptOutput value={visible.result}/></div>
  </section>;
  return {picker,dialog,panel};
}
