import React, {useEffect, useRef, useState} from 'react';
import type { ColumnMeta } from '@host/src/shared/types/database';
import type { TransferCheck, TransferConversion, TransferCounts, TransferItem, TransferMapping, TransferMode, TransferPreview } from '@host/src/shared/types/transfer';
import {Select} from '@host/src/renderer/design-system/index';

export const modes: Record<TransferMode,string> = {
  append:'严格追加', skip:'跳过已有主键', update:'仅更新已有主键', upsert:'新增或更新',
};
const descriptions: Record<TransferMode,string> = {
  append:'仅新增，主键冲突时整表回滚。',
  skip:'仅新增缺失行，保留已有行。',
  update:'跳过缺失行，只更新已映射的非主键字段。',
  upsert:'新增缺失行，已有行只更新已映射的非主键字段。',
};
const actions = {insert:'新增',update:'更新',skip:'跳过',unchanged:'相同'};
const keys = Object.keys(actions) as (keyof TransferCounts)[];
export const writeRows = (counts:TransferCounts)=>counts.insert+counts.update;

export function TransferModeField({value,onChange,disabled,label='写入策略'}:{
  value:TransferMode; onChange:(mode:TransferMode)=>void; disabled:boolean; label?:string;
}) {
  return <div className="flex flex-wrap items-center gap-2 text-xs">
    <label className="inline-flex min-w-0 items-center gap-2">
      <span className="shrink-0 whitespace-nowrap">写入策略</span>
      <Select size="sm" value={value} aria-label={label} disabled={disabled} className="max-w-48 min-w-0"
        onChange={e=>onChange(e.target.value as TransferMode)}>
        {Object.entries(modes).map(([mode,title])=><option key={mode} value={mode}>{title}</option>)}
      </Select>
    </label>
    <span className="text-[var(--cb-secondary)]">{descriptions[value]}不删除目标行。</span>
  </div>;
}

export function countsText(counts:TransferCounts) {
  return keys.map(k=>actions[k]+' '+counts[k]).join(' · ');
}

export const referenceCheckNotice='写入前会再次核对父键，最终由数据库执行外键约束。';

export function TransferReferences({plan}:{plan:TransferPreview}) {
  return <>
    {plan.selfReference && <p>自引用 · 先写父行，再写子行</p>}
    <p className="text-xs tabular-nums">已核对父键 {plan.verifiedReferences} 次</p>
  </>;
}

function validCounts(counts:TransferCounts, mode:TransferMode) {
  return counts && Object.keys(counts).length===keys.length &&
    keys.every(k=>Object.hasOwn(counts,k) && Number.isSafeInteger(counts[k]) && counts[k]>=0) &&
    (mode!=='append' || (!counts.skip && !counts.update && !counts.unchanged)) &&
    (mode!=='skip' || (!counts.update && !counts.unchanged)) &&
    (mode!=='update' || !counts.insert) && (mode!=='upsert' || !counts.skip);
}

// A whole-table replacement sends declarations only. Other previews also
// supply one original value per sample, in the same order as the proposal.
export function validConversions(changes:Omit<TransferConversion,'samples'>[]|undefined,mapping:TransferMapping[],count?:number) {
  if (changes===undefined) return true;
  if (!Array.isArray(changes) || !changes.length || changes.length>mapping.length) return false;
  const sources=new Set<string>();
  for (const change of changes) {
    if (!change || typeof change!=='object' || Array.isArray(change) ||
        ![change.from,change.to,change.source,change.target].every(name=>typeof name==='string' && !!name.trim()) ||
        !mapping.some(m=>m.source===change.source && m.target===change.target) || sources.has(change.source)) return false;
    sources.add(change.source);
    if (count===undefined) {
      if (Object.keys(change).length!==4 || 'samples' in change) return false;
    } else {
      if (Object.keys(change).length!==5 || !('samples' in change) || !Array.isArray(change.samples) ||
          change.samples.length!==count || Object.keys(change.samples).length!==count ||
          !change.samples.every(v=>v===null || typeof v==='string' || Number.isSafeInteger(v))) return false;
    }
  }
  return true;
}

// A decision must refer to the sample at the same index and to the selected strategy.
// Reject incomplete evidence rather than showing a guessed before-value or write count.
export function validPreview(plan:TransferPreview,item:Pick<TransferItem,'mode'|'mapping'|'filter'>) {
  if (!plan || plan.mode!==item.mode || !Object.hasOwn(modes,plan.mode) || !validCounts(plan.counts,plan.mode) ||
      !Object.hasOwn(plan,'selfReference') || typeof plan.selfReference!=='boolean' ||
      !Object.hasOwn(plan,'verifiedReferences') || !Number.isSafeInteger(plan.verifiedReferences) ||
      plan.verifiedReferences<0 || (plan.verifiedReferences>0 && !writeRows(plan.counts)) ||
      !Number.isSafeInteger(plan.total) || plan.total<0 || (item.filter && item.filter.totalRows!==plan.total) ||
      plan.total!==keys.reduce((n,k)=>n+plan.counts[k],0) ||
      !Array.isArray(plan.sample) || !Array.isArray(plan.decisions) ||
      plan.sample.length!==Math.min(plan.total,5) || plan.sample.length!==plan.decisions.length ||
      !validConversions(plan.conversions,item.mapping,plan.sample.length)) return false;
  const remaining = {...plan.counts};
  const fields = item.mapping.flatMap(m=>m.target===null?[]:[m.target]);
  const complete = (row:Record<string,unknown>)=>row && typeof row==='object' && !Array.isArray(row) &&
    fields.every(f=>Object.hasOwn(row,f) && row[f]!==undefined);
  for (let i=0;i<plan.sample.length;i++) {
    const decision=plan.decisions[i];
    if (!decision || !complete(plan.sample[i]) || !Object.hasOwn(actions,decision.action) ||
        --remaining[decision.action]<0) return false;
    const exists=decision.action==='update' || decision.action==='unchanged' ||
      (decision.action==='skip' && plan.mode==='skip');
    if (exists ? !decision.before || !complete(decision.before) : decision.before!==null) return false;
  }
  return true;
}

export function validCheck(check:TransferCheck,plan:TransferPreview,item:TransferItem) {
  return check.mode===item.mode && check.scope===(item.filter?'matching':'table') &&
    validCounts(check.counts,check.mode) && keys.every(k=>check.counts[k]===plan.counts[k]) &&
    check.expectedRows===writeRows(plan.counts) && (check.status==='committed' ?
      check.verifiedRows===check.expectedRows :
      ['failed','unknown','stopped','not-run'].includes(check.status) && check.verifiedRows===null);
}

// The host expires the single-use plan after five minutes and checks it again on apply.
export function usePreviewExpiry(token:string|undefined, expire:()=>void) {
  const callback=useRef(expire);
  callback.current=expire;
  useEffect(()=>{
    if (!token) return;
    const timer=setTimeout(()=>callback.current(),300_000);
    return ()=>clearTimeout(timer);
  },[token]);
}

function display(value:unknown) {
  if (value===undefined) return '—';
  if (value===null) return 'NULL';
  return JSON.stringify(value);
}

export function TransferSamples({plan,columns,mapping,label='预览记录'}:{
  plan:TransferPreview; columns:ColumnMeta[]; mapping:TransferMapping[]; label?:string;
}) {
  const [index,setIndex]=useState(0);
  const row = plan.sample[index];
  const {action,before} = plan.decisions[index];
  const writing=action==='insert' || action==='update';
  const primary = new Set(columns.filter(c=>c.primaryKey).map(c=>c.name));
  const conversions=new Map(plan.conversions?.map(c=>[c.source,c]));
  return <div className="space-y-2 text-xs">
    <div className="flex flex-wrap gap-2 items-center">
      <Select size="sm" aria-label={label} className="max-w-44" value={index}
        onChange={e=>setIndex(Number(e.target.value))}>
        {plan.decisions.map((d,i)=><option key={i} value={i}>第 {i+1} 行 · {actions[d.action]}</option>)}
      </Select>
      <strong className={writing?'text-[var(--cb-accent)]':'text-[var(--cb-secondary)]'}>
        {before===null?'目标无此主键':'目标已有主键'} · {writing?'将'+actions[action]:actions[action]+'，不写入'}
      </strong>
    </div>
    <div className="overflow-auto max-h-[36vh]">
      <table className="cbui-table table-fixed min-w-[450px]" aria-label="字段与行值预览">
        <thead className="sticky top-0 z-10"><tr>
          <th>源字段 → 目标字段</th><th>目标原值</th><th>{writing?'拟写值':conversions.size?'映射值（不写入）':'源值（不写入）'}</th>
        </tr></thead>
        <tbody>{mapping.map(({source,target})=>{
          const change=conversions.get(source);
          return <tr key={source}>
          <td className="break-all">{source} → {target ?? '跳过字段'}
            {primary.has(source) && <span className="text-[var(--cb-secondary)]"> · 主键{action==='update'?'定位':''}</span>}
            {change && <>
              <div className="text-[var(--cb-accent)]">{change.from} → {change.to}</div>
              <pre className="font-mono-code whitespace-pre-wrap break-all max-h-28 overflow-auto">源值 {display(change.samples[index])}</pre>
            </>}
          </td>
          {[target===null?undefined:before?.[target],target===null?undefined:row[target]].map((value,j)=>
            <td key={j}><pre className="font-mono-code whitespace-pre-wrap break-all max-h-28 overflow-auto">{display(value)}</pre></td>)}
        </tr>})}</tbody>
      </table>
    </div>
  </div>;
}
