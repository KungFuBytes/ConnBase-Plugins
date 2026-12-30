import React, {useMemo, useRef, useState} from 'react';
import type { ColumnMeta } from '@host/src/shared/types/database';
import type { TransferItem, TransferMode, TransferTable } from '@host/src/shared/types/transfer';
import { Alert, Button, Field, Select } from '@host/src/renderer/design-system/index';
import { getApi } from '@host/src/renderer/services/api';
import { useAppStore } from '@host/src/renderer/store/useAppStore';
import { erCatalog } from './erDiagram';
import { inspectMapping, matchingFields, TransferMappingPanel, type Choices, type TransferDraft } from './TransferMappingPanel';
import { TransferModeField } from './TransferReview';

interface Entry { item:TransferTable; columns:ColumnMeta[] }

export function TransferBatchAdd({items,onAdd,onDraft,disabled}:{
  onDraft:(draft:boolean)=>void;
  items:TransferItem[]; onAdd:(draft:TransferDraft)=>void; disabled:boolean;
}) {
  const trees=useAppStore(s=>s.sqlTrees);
  const refresh=useAppStore(s=>s.refreshSchema);
  const {source,target}=items[0];
  const catalog=useMemo(()=>{
    try {
      const available=(side:'source'|'target')=>{
        const t=items[0][side];
        const tree=trees[t.connectionId];
        if (!tree) throw Error();
        const used=new Set(items.map(item=>item[side].table));
        return erCatalog(tree,t.database).filter(o=>o.schema===t.schema && !used.has(o.table));
      };
      return {sources:available('source'),targets:available('target')};
    } catch {return undefined;}
  },[trees,items]);
  const [from,setFrom]=useState('');
  const [to,setTo]=useState('');
  const [pair,setPair]=useState<{from:Entry;to:Entry}>();
  const [choices,setChoices]=useState<Choices>([]);
  const [mode,setMode]=useState<TransferMode>('append');
  const [loading,setLoading]=useState(false);
  const [error,setError]=useState('');
  const request=useRef(0);
  const valid=!!catalog?.sources.some(t=>t.table===from) && !!catalog.targets.some(t=>t.table===to);
  const {mapping,issue}=pair ? inspectMapping(mode,pair.from.columns,pair.to.columns,choices) : {};
  const load=async()=>{
    const id=++request.current;
    const read=async(item:TransferTable):Promise<Entry>=>{
      const result=await getApi().sql.getTableStructure(item.connectionId,item.database,item.table,item.schema);
      if (result.database!==item.database || result.table!==item.table || result.schema!==item.schema || !result.columns.length)
        throw Error();
      return {item,columns:result.columns};
    };
    setLoading(true);
    setError('');
    try {
      const [a,b]=await Promise.all([read({...source,table:from}),read({...target,table:to})]);
      if (request.current!==id) return;
      setPair({from:a,to:b});
      setChoices(matchingFields(a.columns,b.columns));
    } catch { if (request.current===id) setError('无法核对两端结构，请刷新对象树并重试。'); }
    finally { if (request.current===id) setLoading(false); }
  };
  const reset=()=>{setError('');setPair(undefined);setMode('append');};
  return <fieldset className="min-w-0 space-y-3" disabled={disabled || loading}>
    <p>仅最初选择的表可沿用筛选。新增表按整表传输，预检后按目标外键排列执行顺序。</p>
    <div className="grid grid-cols-2 gap-3">
      <Field label="新增源表">
        <Select value={from} onChange={e=>{
          reset(); setFrom(e.target.value); onDraft(!!e.target.value);
          setTo(catalog?.targets.some(t=>t.table===e.target.value) ? e.target.value : '');
        }}>
          <option value="">请选择</option>
          {catalog?.sources.map(t=><option key={t.id} value={t.table}>{t.table}</option>)}
        </Select>
      </Field>
      <Field label="新增目标表">
        <Select disabled={!from} value={to} onChange={e=>{reset();setTo(e.target.value);}}>
          <option value="">请选择</option>
          {catalog?.targets.map(t=><option key={t.id} value={t.table}>{t.table}</option>)}
        </Select>
      </Field>
    </div>
    {(!catalog || !catalog.sources.length || !catalog.targets.length) && <Alert>未找到更多可用表，请刷新两端目录。</Alert>}
    {pair && valid && <>
      <TransferModeField label="新增表写入策略" value={mode} onChange={setMode} disabled={disabled}/>
      <TransferMappingPanel columns={pair.from.columns} targets={pair.to.columns} choices={choices} change={setChoices}/>
      {issue && <Alert tone="warning">{issue}</Alert>}
    </>}
    {!!error && <Alert tone="danger">{error}</Alert>}
    <div className="cbui-row">
      <Button size="sm" onClick={()=>{reset();void refresh(source.connectionId);void refresh(target.connectionId);}}>刷新两端目录</Button>
      {from && <Button size="sm" onClick={()=>{reset();setFrom('');setTo('');onDraft(false);}}>放弃新增</Button>}
      {!pair ? <Button size="sm" busy={loading} disabled={!valid} onClick={load}>读取字段</Button> :
        <Button size="sm" disabled={!valid || !mapping} onClick={()=>{
          if (!valid || !mapping) return;
          onAdd({item:{source:pair.from.item,target:pair.to.item,mapping,mode},columns:pair.from.columns,targets:pair.to.columns});
          reset();setFrom('');setTo('');
        }}>加入批次</Button>}
    </div>
  </fieldset>;
}
