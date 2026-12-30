import React, {useCallback, useEffect, useLayoutEffect, useRef, useState} from 'react';
import {Lock, LockOpen} from 'lucide-react';
import type {ActiveConnectionState, ConnectionConfig} from '@host/src/shared/types/connection';
import {formatError} from '@host/src/shared/utils/formatters';
import {isProduction} from '@host/src/shared/utils/production';
import {splitSqlStatements} from '@host/src/shared/utils/sqlUtils';
import {sqlParameters, type SqlParameter} from '@host/src/shared/utils/sqlParameters';
import {Button, Dialog, DialogBody, DialogFooter, Select} from '@host/src/renderer/design-system/index';
import {getApi} from '@host/src/renderer/services/api';
import {useAppStore} from '@host/src/renderer/store/useAppStore';
import {SqlParameterDialog, type ParameterPrompt} from './SqlParameterDialog';

type Grant = { token: string; expires: number };
type State =
  | { phase:'idle' | 'opening' }
  | { phase:'ready'; grant:Grant }
  | { phase:'parameters'; grant:Grant; prompt:ParameterPrompt }
  | { phase:'review'; grant:Grant; sql:string; params?:SqlParameter[] }
  | { phase:'writing'; grant:Grant; requestId:string };

interface Props {
  tab: string;
  connection: ConnectionConfig;
  session: ActiveConnectionState;
  database: string;
  disabled: boolean;
  getSql: () => string;
  onBusy: (value:boolean) => void;
}

function revoke(token:string) {
  void getApi().sql.revokeTemporaryWrite(token).catch(()=>{
    useAppStore.getState().pushToast({level:'warning',title:'无法确认临时授权已撤销，请断开连接。'});
  });
}

function refreshHistory() {
  // Main process records only the operation summary. Never put SQL or parameters into history here.
  const before = useAppStore.getState().history;
  void getApi().workspace.getHistory().then(history=>{
    if (useAppStore.getState().history === before) useAppStore.setState({history});
  }).catch(()=>{});
}

const secondsLeft = (grant:Grant) => Math.max(0,Math.ceil((grant.expires-Date.now())/1000));
const clock = (seconds:number) => Math.floor(seconds/60)+':'+String(seconds%60).padStart(2,'0');
const uncertain = '无法确认提交结果，请回读数据库，勿重复提交。';
// Only display fixed messages from the host. Driver errors can include SQL and bound values.
const feedback = new Set([
  '已取消临时写入授权。','未能确认临时写入授权。','当前标签页已申请临时写入，请先恢复只读。',
  '请使用支持独立事务的只读 MySQL 或 PostgreSQL 连接。','请指定当前标签页、连接、数据库和 1 或 5 分钟。',
  '已取消生产环境写入。','未获生产写入授权。','临时写入已取消。','临时写入请求无效。',
  '临时写入已失效或连接已变化，请重新核对。','请等待上一次临时写入结束。','临时事务不支持此操作。',
  '仅支持一条简单的 INSERT、UPDATE 或 DELETE。请去掉脚本、注释、跨库引用和特殊转义。',
  '临时写入未完成，请核对语句、权限和约束。','临时写入未完成，请核对连接、授权和语句。',
  '回滚未获确认，请核对数据库，勿重复提交。','无法确认提交结果。请重新读取数据库，勿重复提交。',
  '数据库已确认提交，但授权或会话已结束。请刷新数据，勿重复提交。',
  '临时写入已提交，历史保存失败。请回读确认，勿重复提交。',
]);
function safeMessage(error:unknown, fallback:string) {
  if (typeof error!=='string' && !(error instanceof Error)) return fallback;
  const message = formatError(error).replace(/^(?:WriteError|FinalizingError|ProductionDeclined):\s*/, '');
  return feedback.has(message) ? message : fallback;
}

export function TemporaryWriteBar({tab,connection,session,database,disabled,getSql,onBusy}:Props) {
  const [minutes,setMinutes] = useState<1|5>(1);
  const [seconds,setSeconds] = useState(0);
  const [state,setState] = useState<State>({phase:'idle'});
  const [notice,setNotice] = useState('');
  const [outcome,setOutcome] = useState('');
  const cancel = useRef<HTMLButtonElement>(null);
  // Each transition invalidates outstanding async callbacks, including an open confirmation
  // that resolves after a tab switch, lock, disconnect or session replacement.
  const current = useRef(state);
  const move = useCallback((next:State)=>{
    current.current = next;
    setState(next);
  },[]);
  const grant = 'grant' in state ? state.grant : undefined;
  const busy = state.phase!=='idle' && state.phase!=='ready';
  const target = {tab, connectionId:connection.id, database};
  const production = isProduction(connection,database);

  const clear = useCallback((message:string, hostCleared=false)=>{
    const previous = current.current;
    if (previous.phase==='idle') return;
    move({phase:'idle'});
    if (previous.phase==='writing') {
      void getApi().sql.cancelQuery(previous.requestId).catch(()=>{});
      useAppStore.getState().pushToast({level:'warning',title:'已请求取消临时写入，请核对实际提交状态。'});
    }
    if (!hostCleared && 'grant' in previous) revoke(previous.grant.token);
    setNotice(message);
  },[move]);

  useLayoutEffect(()=>{
    setNotice('');
    setOutcome('');
    const unsubscribe = getApi().sql.onTemporaryWriteCleared(()=>clear('临时授权已失效。',true));
    return ()=>{ unsubscribe(); clear(''); };
  },[tab,connection,session,database,clear]);

  useLayoutEffect(()=>{
    onBusy(busy);
    return ()=>onBusy(false);
  },[busy,onBusy]);

  useEffect(()=>{
    if (!grant) return;
    const tick = ()=>{
      const remaining = secondsLeft(grant);
      if (remaining) setSeconds(remaining);
      else if ('grant' in current.current && current.current.grant===grant) clear('临时授权已到期。');
    };
    tick();
    const timer = setInterval(tick,500);
    return ()=>clearInterval(timer);
  },[grant,clear]);

  async function open() {
    if (disabled || current.current.phase!=='idle') return;
    const opening:State = {phase:'opening'};
    move(opening);
    setNotice('');
    try {
      const next = await getApi().sql.openTemporaryWrite({...target,minutes});
      if (current.current!==opening || !secondsLeft(next)) {
        revoke(next.token);
        if (current.current===opening) clear('临时授权已到期。');
        return;
      }
      setSeconds(secondsLeft(next));
      move({phase:'ready',grant:next});
    } catch (error) {
      if (current.current===opening) clear(safeMessage(error,'未获临时授权，连接保持只读。'));
    }
  }

  function valid() {
    if (current.current!==state || !grant || disabled) return false;
    if (secondsLeft(grant)) return true;
    clear('临时授权已到期。');
    return false;
  }

  function prepare() {
    if (state.phase!=='ready' || !valid()) return;
    const sql = getSql().trim();
    const dialect = connection.type;
    if (dialect!=='mysql' && dialect!=='postgresql') return;
    if (!/^(INSERT|UPDATE|DELETE)\b/i.test(sql) || splitSqlStatements(sql).length!==1) {
      setNotice('请选中一条简单的 INSERT、UPDATE 或 DELETE，或将光标移到该语句。');
      return;
    }
    try {
      const names = sqlParameters(sql,dialect);
      setNotice('');
      if (names.length) move({phase:'parameters',grant:state.grant,
        prompt:{names,sql,dialect,database,transaction:'',plan:false,preview:false,temporary:true}});
      else move({phase:'review',grant:state.grant,sql});
    } catch { setNotice('无法确认命名参数，请检查语句。'); }
  }

  async function submit() {
    if (state.phase!=='review' || !valid()) return;
    if (getSql().trim()!==state.sql) { clear('语句已变化，请重新申请并核对。'); return; }
    const writing:State = {phase:'writing',grant:state.grant,requestId:crypto.randomUUID()};
    move(writing);
    try {
      const response = await getApi().sql.executeTemporaryWrite({...target,token:state.grant.token,
        requestId:writing.requestId,sql:state.sql,...(state.params && {params:state.params})});
      const result = response.results[0];
      const affected = result?.affectedRows;
      if (response.hasError || response.results.length!==1 || result.cancelled || result.error ||
          affected===undefined || !Number.isSafeInteger(affected) || affected<0) throw Error();
      if (current.current!==writing) {
        useAppStore.getState().pushToast({level:'warning',title:'之前的临时写入已确认提交，请刷新数据，勿重复提交。'});
        return;
      }
      const title = '临时写入已提交，影响 '+affected+' 行。';
      setOutcome(title);
      useAppStore.getState().pushToast({level:'success',title});
      move({phase:'ready',grant:state.grant});
      if (!secondsLeft(state.grant)) clear('临时授权已到期。');
    } catch (error) {
      const title = safeMessage(error,uncertain);
      if (current.current!==writing) {
        useAppStore.getState().pushToast({level:'warning',title:'之前的临时写入 · '+title});
        return;
      }
      setOutcome(title);
      useAppStore.getState().pushToast({level:'warning',title});
      move({phase:'ready',grant:state.grant});
      clear('');
    } finally {
      refreshHistory();
    }
  }

  const restore = ()=>clear('已恢复只读。');
  return <div className="shrink-0 border-b border-[var(--cb-border)] bg-[var(--cb-panel)] px-3 py-1 text-xs">
    <div className="flex flex-wrap items-center gap-2">
      {grant ? <>
        <strong className="inline-flex items-center gap-1 text-[var(--cb-warning)]">
          <LockOpen size={14} aria-hidden="true"/>临时写入 <span role="timer" aria-label="授权剩余时间" className="tabular-nums">{clock(seconds)}</span>
        </strong>
        <Button size="sm" onClick={prepare} disabled={disabled || busy} busy={state.phase==='writing'}
          title="核对选区或光标所在的一条增删改语句">核对写入</Button>
        <Button size="sm" onClick={restore}>{state.phase==='writing'?'取消写入并恢复只读':'恢复只读'}</Button>
        <span className="min-w-0 truncate text-[var(--cb-secondary)]" title={connection.name+' / '+database}>
          {database} · 普通运行和快捷键仍只读
        </span>
      </> : <>
        <span className="inline-flex items-center gap-1"><Lock size={14} aria-hidden="true"/>只读</span>
        <Select aria-label="临时写入时长" size="sm" className="max-w-24" value={minutes} disabled={busy || disabled}
          onChange={e=>setMinutes(e.target.value==='5'?5:1)}>
          <option value={1}>1 分钟</option><option value={5}>5 分钟</option>
        </Select>
        <Button size="sm" onClick={open} disabled={disabled} busy={state.phase==='opening'}>申请临时写入</Button>
        <span className="text-[var(--cb-secondary)]">仅限本标签和当前库。切换标签或数据库即撤销。</span>
      </>}
    </div>
    {notice && <p role="status" className="mt-1 break-all">{notice}</p>}
    {outcome && <p role="status" aria-label="最近一次提交结果" className="mt-1 break-all">{outcome}</p>}
    {state.phase==='parameters' && <SqlParameterDialog prompt={state.prompt} onClose={restore}
      onRun={(sql,params)=>{ if (valid()) move({phase:'review',grant:state.grant,sql,params}); }}/>}
    {state.phase==='review' && <Dialog open title="核对临时写入" width={640} onClose={restore} initialFocusRef={cancel}>
      <DialogBody>
        <div className="space-y-3 text-xs">
          <p className="break-all">{production && <strong className="text-[var(--cb-danger)]">生产环境 · </strong>}
            {connection.name} / {database} · 剩余 {clock(seconds)}</p>
          <pre className="whitespace-pre-wrap break-all max-h-48 overflow-auto p-2 rounded bg-[var(--cb-surface)]">{state.sql}</pre>
          {state.params && <dl className="space-y-1 font-mono-code">
            {state.params.map(param=><div key={param.name} className="flex gap-2 break-all">
              <dt>:{param.name}</dt><dd className="whitespace-pre-wrap">{param.type==='null'?'NULL':
                param.type==='text'?JSON.stringify(param.value):param.value}</dd>
            </div>)}
          </dl>}
          <p>点击「提交」将在独立事务中执行并提交这条语句。{production && '生产环境还需系统确认。'}历史仅保存操作摘要。</p>
        </div>
      </DialogBody>
      <DialogFooter>
        <Button ref={cancel} onClick={restore}>取消并恢复只读</Button>
        <Button variant="danger" disabled={disabled} onClick={submit}>提交</Button>
      </DialogFooter>
    </Dialog>}
  </div>;
}
