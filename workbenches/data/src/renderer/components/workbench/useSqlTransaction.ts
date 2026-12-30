import {useEffect, useRef, useState} from 'react';
import type {WorkspaceTab} from '@host/src/shared/types/workspace';
import {formatError} from '@host/src/shared/utils/formatters';
import {getApi} from '@host/src/renderer/services/api';
import {useAppStore} from '@host/src/renderer/store/useAppStore';

export function useSqlTransaction(tab: WorkspaceTab, database: string, running: boolean) {
  const status = useAppStore(s=>s.statuses[tab.connectionId]);
  const pushToast = useAppStore(s=>s.pushToast);
  const updateTab = useAppStore(s=>s.updateTab);
  const [options,setOptions] = useState({cancel:false,manual:false,bound:false});
  const [token,setToken] = useState('');
  const [changing,setChanging] = useState(false);
  const [notice,setNotice] = useState('');
  const session = useRef('');
  const mounted = useRef(false);
  const last = useRef(0);
  const [remaining,setRemaining] = useState(300);

  useEffect(()=>{
    let active = true;
    getApi().sql.executionOptions(tab.connectionId).then(value=>{
      if (active) setOptions(value);
    }).catch(()=>{ if(active)setOptions({cancel:false,manual:false,bound:false}); });
    return ()=>{active=false;};
  },[tab.connectionId,status]);

  useEffect(()=>{
    mounted.current = true;
    return ()=>{
      mounted.current = false;
      if (session.current) void getApi().sql.finishTransaction(session.current,false).catch(()=>{});
    };
  },[]);

  function release(reason='') {
    session.current='';
    setToken('');
    setNotice(reason);
    updateTab(tab.id,{transactionOpen:false});
  }

  function renew() {
    last.current = Date.now();
    setRemaining(300);
  }

  useEffect(()=>{
    if (!token || changing || running) return;
    let active = true;
    const timer = setInterval(()=>{
      const time = Math.max(0,300-Math.floor((Date.now()-last.current)/1000));
      setRemaining(time);
      if (time%5===0) getApi().sql.transactionActive(token).then(live=>{
        if (active && !live && session.current===token) release('事务已超时或连接已断开，未确认提交。请检查数据。');
      }).catch(()=>{
        if (active && session.current===token) release('无法确认事务状态，请检查连接和数据。');
      });
    },1000);
    return ()=>{active=false;clearInterval(timer);};
  },[token,changing,running]);

  async function begin() {
    if (changing || session.current || running) return;
    setChanging(true);
    updateTab(tab.id,{transactionOpen:true});
    try {
      const next = await getApi().sql.beginTransaction(tab.id,tab.connectionId,database || undefined);
      if (!mounted.current) { await getApi().sql.finishTransaction(next,false); return; }
      session.current = next;
      setToken(next);
      renew();
    } catch (err) {
      release();
      pushToast({level:'error',title:'无法开启手动事务',detail:formatError(err)});
    } finally {setChanging(false);}
  }

  async function finish(commit: boolean) {
    if (changing || running || !token) return;
    setChanging(true);
    try {
      await getApi().sql.finishTransaction(token,commit);
      release();
      pushToast({level:'success',title:commit?'事务已提交':'事务已回滚'});
    } catch (err) {
      if (await getApi().sql.transactionActive(token).catch(()=>false)) {
        pushToast({level:'warning',title:'事务仍可继续或回滚',detail:formatError(err)});
      } else release(formatError(err));
    }
    finally { setChanging(false); }
  }

  async function execute(sql:string, requestId:string, params?:import('@host/src/shared/utils/sqlParameters').SqlParameter[]) {
    try {
      const response = await getApi().sql.executeTransaction(token,sql,requestId,params);
      if (response.hasError || response.results.some(r=>r.error||r.cancelled)) {
        release('事务已因出错或取消而结束，请核对数据。');
      } else renew();
      return response;
    } catch (err) {
      if (await getApi().sql.transactionActive(token).catch(()=>false)) {
        pushToast({level:'warning',title:'语句未执行，当前事务仍可继续或回滚。'});
      } else release('事务不可用，请检查连接和数据。');
      throw err;
    }
  }

  return { options,token,changing,notice,remaining,begin,finish,execute,acknowledge:()=>setNotice('') };
}
