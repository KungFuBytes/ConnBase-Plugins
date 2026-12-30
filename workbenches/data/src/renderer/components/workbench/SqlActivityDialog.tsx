import React, { useEffect, useRef, useState } from 'react';
import { Activity, RefreshCw } from 'lucide-react';
import type { ActivityKind, ActivityRow } from '@host/src/shared/types/sqlActivity';
import type { SlowLogWindow } from '@host/src/shared/types/slowLog';
import { ActivityTimeline } from './ActivityTimeline';
import { Alert, Button, Dialog, DialogBody, DialogFooter, Input, Select } from '@host/src/renderer/design-system/index';
import { useActivitySampler } from './useActivitySampler';
import { SlowLogDialog } from './SlowLogDialog';

interface Props {
  engine: 'mysql' | 'postgresql';
  connectionId: string;
  name: string;
  database: string;
  production: boolean;
}

const kinds: ActivityKind[] = ['queries','transactions','locks'];
const labels = {queries:'慢查询',transactions:'长事务',locks:'锁等待'};
const sources = {
  mysql: {
    queries:'performance_schema.events_statements_current · 只含已采集的在跑语句',
    transactions:'information_schema.innodb_trx · 只含 InnoDB 事务',
    locks:'performance_schema.data_lock_waits · 只含 InnoDB 数据锁',
  },
  postgresql: {
    queries:'pg_stat_activity.query_start · 只含正在执行的客户端语句',
    transactions:'pg_stat_activity.xact_start · 包含事务内空闲会话',
    locks:'pg_locks.waitstart · pg_blocking_pids() · 客户端锁等待',
  },
};

export function SqlActivityAction(props:Props) {
  const [open,setOpen] = useState(false);
  return <>
    <Button size="sm" disabled={!props.database} onClick={()=>setOpen(true)}
      title={props.database ? '只读查看慢查询、长事务和锁等待' : '请先选择数据库'}>
      <Activity size={14} aria-hidden="true"/>会话诊断
    </Button>
    {open && <SqlActivityDialog {...props} onClose={()=>setOpen(false)} />}
  </>;
}

function SqlActivityDialog({connectionId,name,database,production,engine,onClose}:Props & {onClose:()=>void}) {
  const close = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const sampler=useActivitySampler(connectionId,database,engine);
  const {snapshot,error,loading}=sampler;
  const initial=useRef(true);
  const [kind,setKind] = useState<ActivityKind>('queries');
  // Undefined closes the dialog. Null is the explicit whole-file request.
  const [logWindow, setLogWindow] = useState<SlowLogWindow|null>();
  const openLog = (range:SlowLogWindow|null) => {
    sampler.pause();
    setLogWindow(range);
  };
  const [minimum,setMinimum] = useState({queries:5,transactions:60,locks:0});
  const [session,setSession] = useState('');
  useEffect(()=>{
    if (!snapshot || !initial.current) return;
    initial.current=false;
    if (snapshot.locks.rows.length) setKind('locks');
  },[snapshot]);

  const sample = snapshot?.[kind];
  const filter = (group:ActivityKind) => (snapshot?.[group].rows ?? []).filter(row=>
    (!session || String(row.session)===session || (row.blocker!==undefined && String(row.blocker)===session)) &&
    (!minimum[group] || (row.seconds !== null && row.seconds >= minimum[group])));
  const rows = filter(kind);
  const transactionLink = (id:number) =>
    <Button size="sm" variant="ghost" title={'查看会话 '+id+' 的事务'} onClick={()=>{
      setMinimum({...minimum,transactions:0});
      setSession(String(id));
      setKind('transactions');
      search.current?.focus();
    }}>{id}</Button>;
  const relation = (row:ActivityRow) => {
    const waits = snapshot!.locks;
    if (waits.error) return '无法核对';
    const blocked = waits.rows.filter(r=>r.blocker===row.session);
    const waiting = waits.rows.some(r=>r.session===row.session);
    return [waiting && '等待中', blocked.length && '阻塞 '+new Set(blocked.map(r=>r.session)).size+' 个会话']
      .filter(Boolean).join(' · ') || '—';
  };

  return <><Dialog open title="会话诊断" icon={<Activity size={18}/>} width={820} onClose={onClose} initialFocusRef={close}>
    <DialogBody>
      <div className="space-y-3 text-xs">
        <div className="flex flex-wrap gap-2 items-center">
          {production && <strong className="text-[var(--cb-danger)]">生产环境</strong>}
          <strong className="min-w-0 max-w-full flex gap-1"><span className="min-w-0 truncate" title={name}>{name}</span><span className="shrink-0">/</span><span className="shrink-0 max-w-[65%] truncate" title={database}>{database}</span></strong>
          <span className="text-[var(--cb-secondary)]">只读采样 · 隐藏 SQL 原文和账号</span>
        </div>
        <ActivityTimeline sampler={sampler} connectionId={connectionId} name={name} onCheckLog={openLog}/>
        {loading && <p role="status">正在读取当前库的会话与锁…</p>}
        {error && <Alert tone="danger">{error}{snapshot && ' 已停止采样，下方保留之前的结果。'}</Alert>}
        {snapshot && sample && <>
          {snapshot.notice && <Alert tone="warning">{snapshot.notice}</Alert>}
          <div className="cbui-tabs" role="group" aria-label="诊断类别">
            {kinds.map(k=><button type="button" className="cbui-tab" key={k} aria-pressed={k===kind}
              onClick={()=>setKind(k)}>{labels[k]} {snapshot[k].error ? '不可用' : filter(k).length}</button>)}
          </div>
          <div className="flex flex-wrap gap-3 items-center">
            {kind!=='locks' && <label className="flex gap-2 items-center whitespace-nowrap">
              持续时间
              <Select size="sm" value={minimum[kind]} onChange={e=>setMinimum({...minimum,[kind]:Number(e.target.value)})}>
                {[0,1,5,10,30,60,300,600].map(n=><option key={n} value={n}>{n ? '至少 '+n+' 秒' : '全部'}</option>)}
              </Select>
            </label>}
            <div className="w-44">
              <Input ref={search} size="sm" type="search" inputMode="numeric" aria-label="筛选会话编号"
                placeholder="会话或阻塞方编号" value={session} onChange={e=>setSession(e.target.value.trim())}/>
            </div>
            <time className="ml-auto text-[var(--cb-secondary)]" dateTime={new Date(sample.sampledAt).toISOString()}>
              {sample.error?'读取':'采样'}于 {new Date(sample.sampledAt).toLocaleString('zh-CN',{hour12:false})}
            </time>
          </div>
          {sample.error ? <Alert tone="danger">{sample.error}</Alert> : <>
            {(sample.truncated || (kind!=='locks' && snapshot.locks.truncated)) &&
              <Alert tone="warning">每项仅保留耗时最长的前 100 条。筛选与阻塞关系限于这批记录。</Alert>}
            {!!minimum[kind] && sample.rows.some(row=>row.seconds===null) &&
              <Alert tone="warning">部分记录无计时。选择「全部」查看。</Alert>}
            {rows.length ? <div className="overflow-auto max-h-[42vh] border border-[var(--cb-border)]">
              <table className="cbui-table whitespace-nowrap tabular-nums" aria-label={labels[kind]}>
                <thead className="sticky top-0"><tr>
                  <th data-type="number">{kind==='locks'?'等待方':'会话'}</th>
                  {kind==='locks' && <th data-type="number">阻塞方</th>}
                  <th data-type="number">{kind==='locks'?'等待':'持续'}（秒）</th>
                  {kind==='queries' && <th>语句类型</th>}
                  <th>{kind==='locks'?'锁类型':'状态'}</th>
                  {kind!=='locks' && <th>锁等待关联</th>}
                </tr></thead>
                <tbody>{rows.map((row,i)=><tr key={i}>
                  <td data-type="number">{kind==='locks'?transactionLink(row.session):row.session}</td>
                  {kind==='locks' && <td data-type="number">
                    {row.blocker===undefined ? '未知' : row.blocker===0 ? '预备事务' : transactionLink(row.blocker)}
                  </td>}
                  <td data-type="number">{row.seconds ?? '未知'}</td>
                  {kind==='queries' && <td>{row.operation}</td>}
                  <td>{row.state}</td>
                  {kind!=='locks' && <td>{relation(row)}</td>}
                </tr>)}</tbody>
              </table>
            </div> : <p role="status" className="py-4 text-center text-[var(--cb-secondary)]">
              {session?'未找到对应记录，请清除编号或刷新核对。':'当前可见范围内没有匹配记录，可刷新核对。'}
            </p>}
            <p className="break-all text-[var(--cb-secondary)]">{sources[snapshot.engine][kind]}</p>
            {kind==='locks' && rows.length>0 && <p>点击会话编号核对当前库的事务。各项分开采样，已结束或跨库的事务可能不在列表中。</p>}
          </>}
        </>}
      </div>
    </DialogBody>
    <DialogFooter>
      <Button ref={close} onClick={onClose}>关闭诊断</Button>
      <Button onClick={()=>openLog(null)}>历史慢日志</Button>
      <Button variant="primary" busy={loading} onClick={()=>void sampler.refresh()}>
        {!loading && <RefreshCw size={14} aria-hidden="true"/>}刷新诊断
      </Button>
    </DialogFooter>
  </Dialog>
  {logWindow!==undefined && <SlowLogDialog initial={engine} range={logWindow} onClose={()=>setLogWindow(undefined)}/>}
  </>;
}
