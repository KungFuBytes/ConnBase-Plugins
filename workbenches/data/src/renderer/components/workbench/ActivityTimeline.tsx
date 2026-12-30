import React, {useState} from 'react';
import type {SlowLogWindow} from '@host/src/shared/types/slowLog';
import type {ActivitySample} from '@host/src/shared/types/sqlActivity';
import {Button,Select} from '@host/src/renderer/design-system/index';
import {sampleLimit,type useActivitySampler} from './useActivitySampler';
import {ActivityArchiveDialog} from './ActivityArchiveDialog';
import {Alert} from '@host/src/renderer/design-system/index';

type Sampler = ReturnType<typeof useActivitySampler>;
const count=(sample:ActivitySample)=>sample.error?'不可用':String(sample.rows.length)+(sample.truncated?'+':'');
function longest(sample:ActivitySample) {
  if(sample.error)return '不可用';
  if(!sample.rows.length)return '—';
  const seconds=sample.rows.flatMap(row=>row.seconds===null?[]:[row.seconds]);
  if(!seconds.length)return '未知';
  return (seconds.length<sample.rows.length || sample.truncated?'≥':'')+Math.max(...seconds);
}

export function ActivityTimeline({sampler:s,onCheckLog,connectionId,name}:{
  sampler:Sampler;onCheckLog:(range:SlowLogWindow)=>void;connectionId:string;name:string;
}) {
  const [expanded,setExpanded]=useState(false);
  const [archiveOpen,setArchiveOpen]=useState(false);
  const [minutes,setMinutes]=useState(5);
  const anchor=s.selected?.snapshot.locks.sampledAt;
  return <>
    <div className="flex flex-wrap items-center gap-2">
      <label className="inline-flex items-center gap-2">
        采样间隔
        <Select aria-label="采样间隔" size="sm" disabled={s.running}
          value={s.seconds} onChange={e=>s.setSeconds(Number(e.target.value))}>
          {[10,30,60].map(n=><option key={n} value={n}>{n} 秒</option>)}
        </Select>
      </label>
      <Button size="sm" disabled={!s.running && (s.loading || !s.records.length)} onClick={s.running?s.pause:s.start}>
        {s.running?'暂停采样':'开始连续采样'}
      </Button>
      <Button size="sm" aria-expanded={expanded} disabled={!s.records.length} onClick={()=>setExpanded(!expanded)}>
        采样记录 {s.records.length}
      </Button>
      <Button size="sm" disabled={s.loading||!s.snapshot} onClick={()=>{s.pause();setArchiveOpen(true);}}>本机摘要</Button>
      {s.archive?.enabled && <span>留存中 · {s.archive.count} 次</span>}
      {s.selected && <Button size="sm" onClick={()=>s.review()}>返回最新</Button>}
    </div>
    {s.archive===null && <Alert tone="warning">本轮摘要未保存，连续采样已暂停。请核对连接和本机工作区。</Alert>}
    {s.archive?.stale && <Alert tone="warning">连接配置有变化，原摘要已隔离。请在「本机摘要」里核对。</Alert>}
    {archiveOpen && s.snapshot && <ActivityArchiveDialog name={name} connectionId={connectionId} database={s.snapshot.database}
      sessionToken={s.snapshot.sessionToken} onState={s.setArchive} onCheckLog={onCheckLog} onClose={()=>setArchiveOpen(false)}/>}
    {expanded && <>
      <p className="text-[var(--cb-secondary)]">
        本窗口保留最近 {sampleLimit} 次详情，关闭后清空。数量按筛选前统计，+ 表示记录被截断。点时间暂停并回看。
      </p>
      <div className="max-h-[24vh] overflow-auto border border-[var(--cb-border)]">
        <table className="cbui-table whitespace-nowrap tabular-nums" aria-label="采样记录">
          <thead className="sticky top-0"><tr>
            <th>采样时间</th><th data-type="number">活动语句</th><th data-type="number">未结束事务</th>
            <th data-type="number">锁等待</th><th data-type="number">最长等待（秒）</th>
          </tr></thead>
          <tbody>{s.records.map(record=>{
            const {queries,transactions,locks}=record.snapshot;
            const time=new Date(locks.sampledAt);
            return <tr key={record.id}>
              <td><Button variant="ghost" size="sm" disabled={s.loading} aria-pressed={record.snapshot===s.snapshot}
                title={time.toLocaleString('zh-CN',{hour12:false})} onClick={()=>s.review(record)}>
                <time className={record.snapshot===s.snapshot?'font-semibold text-[var(--cb-accent)]':'underline'} dateTime={time.toISOString()}>{time.toLocaleTimeString('zh-CN',{hour12:false})}</time>
              </Button></td>
              <td data-type="number">{count(queries)}</td>
              <td data-type="number">{count(transactions)}</td>
              <td data-type="number">{count(locks)}</td>
              <td data-type="number">{longest(locks)}</td>
            </tr>;
          })}</tbody>
        </table>
      </div>
    </>}
    {anchor!==undefined && <div className="flex flex-wrap items-center gap-2">
      <p role="status">正在回看 {new Date(anchor).toLocaleString('zh-CN',{hour12:false})} 的采样，连续采样已暂停。</p>
      <label className="inline-flex items-center gap-2">
        慢日志时间范围
        <Select size="sm" aria-label="慢日志时间范围" value={minutes} disabled={s.loading}
          onChange={e=>setMinutes(Number(e.target.value))}>
          {[1,5,15].map(n=><option key={n} value={n}>±{n} 分钟</option>)}
        </Select>
      </label>
      <Button size="sm" disabled={s.loading} onClick={()=>{
        const span=minutes*60_000;
        onCheckLog({from:anchor-span,to:anchor+span});
      }}>核对同一时段慢日志</Button>
    </div>}
  </>;
}
