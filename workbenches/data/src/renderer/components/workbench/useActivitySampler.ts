import {useCallback, useEffect, useRef, useState} from 'react';
import type {ActivityArchiveState,SqlActivitySnapshot} from '@host/src/shared/types/sqlActivity';
import {formatError} from '@host/src/shared/utils/formatters';
import {getApi} from '@host/src/renderer/services/api';

export const sampleLimit = 120;
export type RecordedActivity = {id:string; snapshot:SqlActivitySnapshot};

// One instance per live dialog. The main process checks the session token across
// reads, including a reconnection with the same connection ID and timestamp.
export function useActivitySampler(connectionId:string, database:string, engine:SqlActivitySnapshot['engine']) {
  const [records,setRecords] = useState<RecordedActivity[]>([]);
  const [selected,setSelected] = useState<RecordedActivity>();
  const [archive,setArchive] = useState<ActivityArchiveState|null>();
  const [seconds,setSeconds] = useState(10);
  const [running,setRunning] = useState(false);
  const [loading,setLoading] = useState(true);
  const [error,setError] = useState('');
  const token = useRef<string|null>(null);
  const active = useRef<{id:string;discard:boolean} | null>(null);
  const live = useRef(false);
  const auto = useRef(false);

  const pause=useCallback(()=>{
    auto.current=false;
    setRunning(false);
  },[]);
  const cancel=useCallback(()=>{
    const request=active.current;
    if(request && !request.discard) {
      request.discard=true;
      void getApi().sql.cancelQuery(request.id).catch(()=>{});
    }
  },[]);

  const refresh=useCallback(async()=>{
    if(!live.current || active.current || document.hidden)return;
    const request={id:crypto.randomUUID(),discard:false};
    active.current=request;
    setLoading(true);
    setError('');
    try {
      const snapshot=await getApi().sql.activity({connectionId,database,requestId:request.id,sessionToken:token.current});
      if(!live.current || request.discard)return;
      if(snapshot.engine!==engine || snapshot.database!==database || typeof snapshot.sessionToken!=='string' ||
          !/^[a-f0-9]{64}$/.test(snapshot.sessionToken) ||
          (token.current!==null && token.current!==snapshot.sessionToken)) {
        throw Error('诊断会话已变化，请关闭后重新打开。');
      }
      token.current=snapshot.sessionToken;
      setArchive(snapshot.archive);
      setRecords(previous=>[{id:request.id,snapshot},...previous.slice(0,sampleLimit-1)]);
      setSelected(undefined);
      if(!snapshot.archive || (snapshot.queries.error && snapshot.transactions.error && snapshot.locks.error)) pause();
    } catch(reason) {
      if(live.current && !request.discard) {
        pause();
        setError(formatError(reason));
      }
    } finally {
      if(active.current===request) {
        active.current=null;
        if(live.current)setLoading(false);
      }
    }
  },[connectionId,database,engine,pause]);

  useEffect(()=>{
    live.current=true;
    let disposed=false;
    // React strict mode disposes the initial effect before this microtask.
    queueMicrotask(()=>{if(!disposed)void refresh();});
    const visibility=()=>{
      if(document.hidden) {
        pause();
        cancel();
      }
    };
    document.addEventListener('visibilitychange',visibility);
    return ()=>{
      disposed=true;
      live.current=false;
      auto.current=false;
      document.removeEventListener('visibilitychange',visibility);
      cancel();
    };
  },[refresh,pause,cancel]);

  useEffect(()=>{
    if(!running || loading)return;
    // Measure the interval from completion. A slow server never builds up a queue.
    const timer=window.setTimeout(()=>{if(auto.current)void refresh();},seconds*1000);
    return ()=>window.clearTimeout(timer);
  },[running,loading,seconds,refresh,records]);

  const start=()=>{
    if(document.hidden || active.current)return;
    setSelected(undefined);
    auto.current=true;
    setRunning(true);
  };
  const review=(record?:RecordedActivity)=>{
    pause();
    setSelected(record);
  };
  return {snapshot:(selected ?? records[0])?.snapshot, records, selected, review, loading, error,
    running, pause, start, refresh, seconds, setSeconds, archive, setArchive};
}
