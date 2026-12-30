import { useEffect, useRef, useState } from 'react';
import type { ReferenceResult, ObjectReference } from '@host/src/shared/types/catalog';
import type { ActiveConnectionState } from '@host/src/shared/types/connection';
import { Alert, Button } from '@host/src/renderer/design-system/index';
import { useAppStore } from '@host/src/renderer/store/useAppStore';
import { getApi } from '@host/src/renderer/services/api';
import { objectId, type CatalogEntry, type ObjectCatalog } from './sqlObjects';

type Props = {
  items: CatalogEntry[];
  directory: ObjectCatalog;
  inspect: (entry:CatalogEntry)=>void;
  connectionId: string;
  session: ActiveConnectionState;
  online?: boolean;
  batch?: boolean;
};
type Review = {entry:CatalogEntry; value?:ReferenceResult; error?:string};
const id=(t:ObjectReference)=>objectId(t.database,t.schema,t.name,t.type);

export function ObjectReferences({items,connectionId,session,inspect,directory,online,batch}:Props) {
  const [rows,setRows] = useState<Review[]>([]);
  const [running,setRunning] = useState(false);
  const [stopped,setStopped] = useState(false);
  const active = useRef<{requestId?:string} | undefined>(undefined);
  function cancel() {
    const requestId=active.current?.requestId;
    active.current=undefined;
    if(requestId)void getApi().sql.catalog({action:'cancel',connectionId,requestId}).catch(()=>{});
  }
  useEffect(()=>cancel,[connectionId,session]);
  async function run() {
    if(active.current || !items.length)return;
    const task:{requestId?:string}={};
    active.current=task;
    const current=()=>active.current===task && session.status==='connected' &&
      useAppStore.getState().statuses[connectionId]===session;
    setRunning(true);setRows([]);setStopped(false);
    for(const entry of items) {
      if(!current())return;
      const {database,schema,name,type}=entry;
      task.requestId=crypto.randomUUID();
      try {
        const result=await getApi().sql.catalog({action:'references',includeSource:!batch && type==='view',connectionId,requestId:task.requestId,
          database,schema,name,type});
        if(!current())return;
        if(result.kind==='references' && id(result.object)===entry.id &&
          Array.isArray(result.incoming) && Array.isArray(result.outgoing)) {
          // Do not keep the source of every selected view in the bulk results.
          const value=batch?{...result,source:undefined}:result;
          setRows(before=>[...before,{entry,value}]);
        } else {
          const error=result.kind==='error'?result.message:'未能核实对象身份或依赖。';
          setRows(before=>[...before,{entry,error}]);
        }
      } catch {
        if(!current())return;
        setRows(before=>[...before,{entry,error:'核对失败，请检查权限后重试。'}]);
      }
    }
    if(current()){active.current=undefined;setRunning(false)}
  }
  function links(label:string,entries:ObjectReference[]) {
    return <div className="space-y-1">
      <strong>{label} · {entries.length}</strong>
      {entries.map(entry=>{
        const key=id(entry);
        const title=[entry.database,entry.schema,entry.name].filter(Boolean).join(' / ');
        const target=directory.byId.get(key) ?? (online?{...entry,id:key,label:title}:undefined);
        return <div key={key}>{target
          ? <button type="button" className="cb-objects-link" onClick={()=>inspect(target)}>{title}</button>
          : <span>{title}（未加载）</span>} · {entry.type==='view'?'视图':'表'}</div>;
      })}
    </div>;
  }
  return <section aria-label={batch?'所选对象的视图依赖':'视图来源和引用'}>
    <div className="cb-objects-actions">
      {!running ? <Button size="sm" disabled={!items.length} onClick={()=>void run()}>
        {batch?'核对所选视图依赖':'核对视图依赖'}
      </Button> : <Button size="sm" onClick={()=>{cancel();setStopped(true);setRunning(false)}}>停止核对依赖</Button>}
      {(running || stopped || rows.length>0) && <span role="status">
        {stopped?'已停止':running?'正在核对':'已核对'} {rows.length} / {items.length}
        {!!rows.filter(r=>r.error).length && ' · 失败 '+rows.filter(r=>r.error).length}
      </span>}
    </div>
    <small>{!rows.length && !running && !batch && items[0].type==='view' && '视图依赖未知。'}
      仅核对当前库中可见的直接引用。未发现引用不能作为安全删除的依据。</small>
    {!!rows.length && <div className="max-h-96 overflow-auto space-y-2 break-all">
      {rows.map(({entry,value,error})=>{
        const content=error || !value ? <Alert tone="warning">{error}</Alert> : <>
          {value.partial && <Alert tone="warning">部分定义不可见、超限或无法解析，引用可能不完整。</Alert>}
          {entry.type==='view' && links('引用的表和视图',value.outgoing)}
          {links('引用它的视图',value.incoming)}
          {value.source && <details><summary>查看视图源码</summary>
            <small>数据库返回的定义可能经过规范化。分享前请检查常量和敏感信息。</small>
            <pre>{value.source}</pre>
          </details>}
          {!batch && entry.type==='view' && !value.source && <small>源码不可见，请核对定义权限或大小。</small>}
        </>;
        if(!batch)return <div key={entry.id} className="space-y-2">{content}</div>;
        return <details key={entry.id}>
          <summary>{entry.label} · {value?'引用 '+value.outgoing.length+' · 被引用 '+value.incoming.length+
            (value.partial?' · 范围不完整':''):'未核实'}</summary>
          <button className="cb-objects-link" onClick={()=>inspect(entry)}>查看对象详情</button>
          {content}
        </details>;
      })}
    </div>}
  </section>;
}
