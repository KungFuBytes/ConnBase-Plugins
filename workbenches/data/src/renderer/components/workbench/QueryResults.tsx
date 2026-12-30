import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { QueryResultSet } from '@host/src/shared/types/database';
import type { SqlDialect } from '@host/src/shared/utils/sqlUtils';
import {formatCellValue} from '@host/src/shared/utils/formatters';
import { Button, Input, Dialog, DialogBody, DialogFooter } from '@host/src/renderer/design-system/index';
import {useAppStore} from '@host/src/renderer/store/useAppStore';
import {ExportModal} from '../modals/ExportModal';
import {PluginSnapshotDialog} from './PluginSnapshotDialog';
import {snapshotLimits} from '@host/src/shared/types/pluginSnapshot';
import {usePluginResult} from './usePluginResult';
import {QueryEditAction} from './QueryEditAction';
import {explainRows, resultOrder, resultSlice, rowHeight, type ResultSort} from './queryResultModel';

interface Props {
  data: QueryResultSet;
  dialect: SqlDialect;
  plan: boolean;
  connectionId: string;
  database: string;
  editingDisabled?: string;
  edited?: boolean;
  onEdited?: ()=>void;
}

export function QueryResults({data,dialect,plan,connectionId,database,editingDisabled,edited,onEdited}: Props) {
  const viewport = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(360);
  const [top, setTop] = useState(0);
  const [filter, setFilter] = useState('');
  const [sort, setSort] = useState<ResultSort>();
  const [selected, setSelected] = useState(new Set<number>());
  const [exporting, setExporting] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [updated,setUpdated] = useState(false);
  const [cell, setCell] = useState<{name:string; text:string}>();
  const [raw, setRaw] = useState(false);
  const pushToast = useAppStore(s=>s.pushToast);
  const steps = useMemo(()=>plan ? explainRows(dialect,data.rows) : [], [data,dialect,plan]);
  const showPlan = !!steps.length && !raw;
  const order = useMemo(()=>resultOrder(data.rows,filter,sort),[data,filter,sort]);
  const {start,end} = resultSlice(order.length,top,height);
  const resultView=usePluginResult({connectionId,source:plan||updated||edited?undefined:data.snapshotSource,
    columns:data.columns,rows:selected.size && selected.size<=snapshotLimits.rows?order.filter(i=>selected.has(i)):[]});
  const viewing=!!resultView.panel;
  useLayoutEffect(()=>{
    const el=viewport.current;
    if (!el) return;
    const observer=new ResizeObserver(()=>setHeight(el.clientHeight));
    observer.observe(el);
    return ()=>observer.disconnect();
  },[showPlan,viewing]);
  useLayoutEffect(()=>{
    if (viewport.current) viewport.current.scrollTop = 0;
    setTop(0);
  },[filter,sort,showPlan]);
  const copy = async (text:string) => {
    try {
      await navigator.clipboard.writeText(text);
      pushToast({level:'info', title:'已复制单元格内容'});
    } catch { pushToast({level:'error', title:'无法写入剪贴板'}); }
  };
  function toggleSort(name:string) {
    setSort(sort?.name !== name ? {name, direction:1} : sort.direction === 1 ? {name,direction:-1} : undefined);
  }
  const span = data.columns.length+1;
  if(resultView.panel)return resultView.panel;
  const spacer = (n:number) => n>0 && <tr aria-hidden="true"><td colSpan={span} style={{padding:0,height:n*rowHeight}} /></tr>;
  return <div className="h-full min-h-0 flex flex-col">
    <div className="shrink-0 flex items-center gap-2 px-2 py-1 border-b border-[var(--cb-border)] overflow-x-auto whitespace-nowrap text-xs">
      {!!steps.length && <Button size="sm" onClick={()=>setRaw(!raw)}>{showPlan?'原始计划':'查看计划树'}</Button>}
      {showPlan ? <span>共 {steps.length} 项 · 行数为优化器估算</span> : <>
        <div className="w-48 shrink-0"><Input aria-label="筛选当前结果" placeholder="筛选当前结果" value={filter}
          onChange={e=>{setFilter(e.target.value);setSelected(new Set());}} /></div>
        <span>{order.length} / {data.rows.length} 行</span>
        {(updated || edited) && <span role="status" className="text-[var(--cb-warning)]">已提交 1 行 · 此处仍是原结果，请重新查询</span>}
        {!plan && !updated && !edited && selected.size===1 && (editingDisabled || !data.snapshotSource
          ? <span className="text-[var(--cb-secondary)]">{editingDisabled || '快照不可用，请缩小范围后重新查询'}</span>
          : <QueryEditAction key={data.snapshotSource+'-'+[...selected][0]} source={data.snapshotSource} row={[...selected][0]}
              onUpdated={()=>{setUpdated(true);setSelected(new Set());onEdited?.();}}/>)}
        {selected.size>0 && <Button size="sm" variant="ghost" onClick={()=>setSelected(new Set())}>取消选择 ({selected.size})</Button>}
        {selected.size>0 && <Button size="sm" onClick={()=>setSharing(true)}>工具快照</Button>}
        {resultView.picker}
      </>}
      <Button size="sm" className="ml-auto" disabled={!(showPlan?data.rows.length:order.length)}
        onClick={()=>setExporting(true)}>导出结果</Button>
    </div>
    {showPlan ? <ol aria-label="执行计划步骤" className="flex-1 overflow-auto text-xs font-mono-code">
      {steps.map((step,i)=><li className="flex gap-3 py-2 border-b border-[var(--cb-border)] whitespace-nowrap items-baseline"
        key={i} style={{paddingLeft:12+Math.min(step.depth,24)*18}}>
        <span className="text-[var(--cb-muted)]">{i+1}{step.depth>0?' └':''}</span>
        <strong className={step.scan?'text-[var(--cb-warning)]':''}>{step.operation}</strong>
        {step.target && <span>{step.target}</span>}
        {step.estimate && <span>约 {step.estimate} 行</span>}
        {step.notes && <span className="text-[var(--cb-secondary)]">{step.notes}</span>}
      </li>)}
    </ol> : <div ref={viewport} onScroll={e=>setTop(e.currentTarget.scrollTop)} className="flex-1 min-h-0 overflow-auto">
      <table className="w-full border-collapse text-xs font-mono-code" aria-rowcount={order.length+1} style={{tableLayout:'fixed',minWidth:68+data.columns.length*155}}>
        <thead className="sticky top-0 z-10 bg-[var(--cb-surface)]"><tr>
          <th className="w-[68px] text-[var(--cb-muted)]">#</th>
          {data.columns.map(col=><th key={col.name} className="border-r border-b border-[var(--cb-border)] text-left"
            aria-sort={sort?.name===col.name ? (sort.direction===1?'ascending':'descending') : 'none'}>
            <button className="w-full truncate px-2 py-1 text-left" title={col.name} onClick={()=>toggleSort(col.name)}>
              {col.name}{sort?.name===col.name && (sort.direction===1?' ↑':' ↓')}
            </button>
          </th>)}
        </tr></thead>
        <tbody>
          {spacer(start)}
          {order.slice(start,end).map((id,idx)=><tr key={id} aria-rowindex={start+idx+2} style={{height:rowHeight}}
            className={selected.has(id)?'bg-[var(--cb-active)]':'hover:bg-[var(--cb-hover)] even:bg-[var(--cb-stripe)]'}>
            <td className="text-right px-1 text-[var(--cb-muted)] border-r border-b border-[var(--cb-border)]">
              <label><input type="checkbox" aria-label={`选择第 ${id+1} 行`} checked={selected.has(id)}
                onChange={()=>setSelected(prev=>{const next=new Set(prev);if(next.has(id))next.delete(id);else next.add(id);return next;})}/> {id+1}</label>
            </td>
            {data.columns.map(col=>{
              const value = data.rows[id][col.name];
              const formatted = formatCellValue(value);
              const text = formatted.isNull?'NULL':formatted.text;
              return <td key={col.name} className="px-2 truncate whitespace-nowrap border-b border-r border-[var(--cb-border)]"
                title="双击复制，右键或按 Enter 查看完整值" tabIndex={0}
                onDoubleClick={()=>copy(formatted.isNull?'':text)}
                onContextMenu={event=>{event.preventDefault();setCell({name:col.name,text});}}
                onKeyDown={e=>{if(e.key==='Enter')setCell({name:col.name,text});}}>
                <span className={formatted.isNull?'italic text-[var(--cb-muted)]':''}>{text}</span>
              </td>;
            })}
          </tr>)}
          {spacer(order.length-end)}
        </tbody>
      </table>
      {!order.length && <p className="p-3 text-xs text-[var(--cb-muted)]">{filter?'没有匹配行，请调整筛选条件':'查询返回 0 行'}</p>}
    </div>}
    <Dialog open={!!cell} title={cell?.name} onClose={()=>setCell(undefined)}>
      <DialogBody><pre className="whitespace-pre-wrap break-all text-xs">{cell?.text}</pre></DialogBody>
      <DialogFooter><Button onClick={()=>copy(cell?.text??'')}>复制值</Button></DialogFooter>
    </Dialog>
    {resultView.dialog}
    {sharing && !showPlan && selected.size>0 && <PluginSnapshotDialog source={data.snapshotSource}
      columns={data.columns} rows={order.filter(i=>selected.has(i))} onClose={()=>setSharing(false)} />}
    {exporting && <ExportModal open connectionId={connectionId} dbType={dialect} database={database}
      tableOrCollection="query_result" currentRows={showPlan?data.rows:order.map(i=>data.rows[i])}
      selectedRows={!showPlan && selected.size?order.filter(i=>selected.has(i)).map(i=>data.rows[i]):undefined}
      allowWholeTable={false} onClose={()=>setExporting(false)} />}
  </div>;
}
