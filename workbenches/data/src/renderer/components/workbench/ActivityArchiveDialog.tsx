import {useCallback, useEffect, useRef, useState} from 'react';
import {
  activityPointLimit, type ActivityArchiveRequest, type ActivityArchiveState, type ActivityArchiveView, type ActivityKind,
  type ActivityPoint,
} from '@host/src/shared/types/sqlActivity';
import type {SlowLogWindow} from '@host/src/shared/types/slowLog';
import {formatError} from '@host/src/shared/utils/formatters';
import {getApi} from '@host/src/renderer/services/api';
import {Alert, Button, Dialog, DialogBody, DialogFooter, Select} from '@host/src/renderer/design-system/index';

interface Props {
  connectionId:string;
  name:string;
  database:string;
  sessionToken:string;
  onState:(state:ActivityArchiveState)=>void;
  onCheckLog:(range:SlowLogWindow)=>void;
  onClose:()=>void;
}
const size=50;
const count=(p:ActivityPoint,k:ActivityKind)=>p[k]===null?'不可用':String(p[k])+(p.truncated.includes(k)?'+':'');
const wait=(p:ActivityPoint)=>p.locks===null?'不可用':p.locks===0?'—':p.maxWait===null?'未知':
  (p.lowerBound?'≥':'')+p.maxWait;

export function ActivityArchiveDialog({connectionId,name,database,sessionToken,onState,onCheckLog,onClose}:Props) {
  const close=useRef<HTMLButtonElement>(null);
  const [view,setView]=useState<ActivityArchiveView>();
  const [busy,setBusy]=useState(true);
  const [error,setError]=useState('');
  const [confirm,setConfirm]=useState(false);
  const [page,setPage]=useState(0);
  const [locks,setLocks]=useState(false);
  const [minutes,setMinutes]=useState(5);
  const live=useRef(false);
  const load=useCallback(async(action:ActivityArchiveRequest['action'],version:string|null)=>{
    setBusy(true);
    setError('');
    setConfirm(false);
    try{
      const result=await getApi().sql.activityArchive({connectionId,database,sessionToken,action,version});
      if(!live.current)return;
      const {points,...state}=result;
      setView(result);
      onState(state);
      if(!points.length){setLocks(false);setPage(0);}
    }catch(reason){
      if(live.current)setError(formatError(reason));
    }finally{
      if(live.current)setBusy(false);
    }
  },[connectionId,database,sessionToken,onState]);
  useEffect(()=>{
    live.current=true;
    let cancelled=false;
    queueMicrotask(()=>{if(!cancelled)void load('list',null);});
    return ()=>{live.current=false;cancelled=true;};
  },[load]);
  const visible=view?.points.filter(p=>!locks||!!p.locks)??[];
  const start=page*size;
  const blocked=busy||!!error;
  const leave=()=>{if(!busy||!view)onClose();};
  return <Dialog open title="本机采样摘要" width={830} initialFocusRef={close} onClose={leave}>
    <DialogBody>
      <div className="space-y-3 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <strong className="break-all">{name} / {database}</strong>
          <span className="text-[var(--cb-secondary)]">已暂停连续采样</span>
        </div>
        {error && <Alert tone="danger">{error}</Alert>}
        {busy && <p role="status">正在处理本机摘要…</p>}
        {view && <>
          {view.stale ? <Alert tone="warning">
            连接配置已变化，原配置的 {view.count} 条摘要已隔离。本库已停止留存，清除旧摘要后可重新开启。
          </Alert> : <>
            <p>在本机加密保存最近 {activityPointLimit} 次采样的时间、数量、最长等待和可见范围。不会保存 SQL、账号或会话编号。
              关闭诊断后停止采样，重启后沿用留存设置。</p>
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" disabled={blocked||confirm} onClick={()=>void load(view.enabled?'disable':'enable',view.version)}>
                {view.enabled?'停止留存':'开启本库留存'}
              </Button>
              <span role="status">{view.enabled?'已开启，后续采样将自动保存。':view.count?
                '已停止留存，已有摘要仍可查看。':'开启后从下一次采样开始保存。'}</span>
            </div>
          </>}
          {!!view.points.length && <>
            <div className="flex flex-wrap items-center gap-3">
              <label className="inline-flex items-center gap-1"><input type="checkbox" checked={locks}
                onChange={e=>{setLocks(e.target.checked);setPage(0);}}/>只看锁等待</label>
              <label className="inline-flex items-center gap-2">慢日志时间范围
                <Select aria-label="慢日志时间范围" size="sm" value={minutes} onChange={e=>setMinutes(Number(e.target.value))}>
                  {[1,5,15].map(n=><option key={n} value={n}>±{n} 分钟</option>)}
                </Select>
              </label>
              <span>点时间核对同一时段的本地慢日志。</span>
            </div>
            {!visible.length?<p>已保存的采样中未观察到锁等待。</p>:<>
              <div className="max-h-[38vh] overflow-auto border border-[var(--cb-border)]">
                <table className="cbui-table whitespace-nowrap tabular-nums" aria-label="本机采样记录">
                  <thead className="sticky top-0"><tr>
                    <th>采样时间（本机）</th><th data-type="number">活动语句</th><th data-type="number">未结束事务</th>
                    <th data-type="number">锁等待</th><th data-type="number">最长等待（秒）</th>
                  </tr></thead>
                  <tbody>{visible.slice(start,start+size).map((p,i)=>{
                    const date=new Date(p.at);
                    return <tr key={start+i}>
                      <td><Button size="sm" variant="ghost" disabled={busy||confirm} onClick={()=>{
                        const span=minutes*60000;
                        onCheckLog({from:p.at-span,to:p.at+span});
                      }}>
                        <time className="underline" dateTime={date.toISOString()}>{date.toLocaleString('zh-CN',{hour12:false})}</time>
                      </Button>{p.limited&&' 可见范围受限'}</td>
                      <td data-type="number">{count(p,'queries')}</td>
                      <td data-type="number">{count(p,'transactions')}</td>
                      <td data-type="number">{count(p,'locks')}</td>
                      <td data-type="number">{wait(p)}</td>
                    </tr>;
                  })}</tbody>
                </table>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <span>{start+1}–{Math.min(visible.length,start+size)} / {visible.length} 次</span>
                <Button size="sm" disabled={!page} onClick={()=>setPage(page-1)}>上一页</Button>
                <Button size="sm" disabled={start+size>=visible.length} onClick={()=>setPage(page+1)}>下一页</Button>
                <span className="text-[var(--cb-secondary)]">+ 表示截断，≥ 表示下限。采样间的空档不代表没有等待。</span>
              </div>
            </>}
          </>}
          {confirm && <Alert tone="warning">将停止留存并清除本库全部 {view.count} 条摘要。清除后无法恢复。</Alert>}
        </>}
      </div>
    </DialogBody>
    <DialogFooter>
      {view?.version && (confirm ? <>
        <Button onClick={()=>setConfirm(false)}>取消清除</Button>
        <Button variant="danger" disabled={blocked} onClick={()=>void load('clear',view.version)}>确认清除</Button>
      </>:<Button variant="ghost" disabled={blocked} onClick={()=>setConfirm(true)}>清除本库摘要</Button>)}
      <Button ref={close} disabled={busy&&!!view} onClick={leave}>返回诊断</Button>
    </DialogFooter>
  </Dialog>;
}
