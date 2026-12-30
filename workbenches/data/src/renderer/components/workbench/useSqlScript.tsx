import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { WorkspaceTab } from '@host/src/shared/types/workspace';
import { formatError } from '@host/src/shared/utils/formatters';
import { getApi } from '@host/src/renderer/services/api';
import { continueWorkspaceClose, useAppStore } from '@host/src/renderer/store/useAppStore';
import { Alert, Button, Dialog, DialogBody, DialogFooter } from '@host/src/renderer/design-system/index';

export function useSqlScript(tab: WorkspaceTab, database: string, text: string) {
  const updateTab = useAppStore(s => s.updateTab);
  const pushToast = useAppStore(s => s.pushToast);
  const close = useAppStore(s => s.gridCloseRequest?.id === tab.id ? s.gridCloseRequest : undefined);
  const cancel = useAppStore(s => s.cancelGridClose);
  const [baseline, setBaseline] = useState(text);
  const [busy, setBusy] = useState(false);
  const [error,setError] = useState('');
  const inFlight = useRef(false);
  const currentText = useRef(text);
  const mounted = useRef(false);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const dirty = baseline !== text;
  currentText.current = text;

  useLayoutEffect(() => {
    updateTab(tab.id,{dirty});
    if (!dirty && useAppStore.getState().gridCloseRequest?.id === tab.id) cancel();
  },[dirty,tab.id,updateTab,cancel]);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  },[]);
  useEffect(() => {
    const handle = tab.scriptFile?.id;
    return () => {
      if (handle && !useAppStore.getState().tabs.some(t=>t.scriptFile?.id===handle)) {
        void getApi().sql.releaseScript(handle).catch(()=>{});
      }
    };
  },[tab.scriptFile?.id]);

  function finishClose(saved = false) {
    if (!close || useAppStore.getState().gridCloseRequest !== close) return;
    cancel();
    updateTab(tab.id,{dirty:false});
    // A later tab may veto the window close. Keep saved tabs in that case,
    // and never leave a discarded buffer marked clean.
    if (close.target === 'tab' || !saved) useAppStore.getState().closeTab(tab.id);
    if (close.target !== 'tab') continueWorkspaceClose(close.target);
  }

  async function save(asNew = false, thenClose = false) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError('');
    try {
      const file = await getApi().sql.saveScript(asNew ? null : tab.scriptFile?.id ?? null, text);
      if (!file) return;
      if (!mounted.current) {
        void getApi().sql.releaseScript(file.id).catch(()=>{});
        return;
      }
      setBaseline(text);
      updateTab(tab.id,{title:file.name,scriptFile:file,initialSql:text,dirty:currentText.current!==text});
      if (thenClose && text === currentText.current) {
        finishClose(true);
        if (file.id !== tab.scriptFile?.id && !useAppStore.getState().tabs.some(t=>t.id===tab.id)) {
          void getApi().sql.releaseScript(file.id).catch(()=>{});
        }
      }
      else pushToast({level:'success',title:'已保存 ' + file.name});
    } catch (e) {
      const message = formatError(e);
      if (thenClose) setError(message);
      else pushToast({level:'error',title:'保存脚本失败',detail:message});
    } finally { setBusy(false); inFlight.current = false; }
  }

  async function open() {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      const script = await getApi().sql.openScript();
      if (!script) return;
      if (!mounted.current) {
        void getApi().sql.releaseScript(script.file.id).catch(()=>{});
        return;
      }
      useAppStore.getState().openTab({
        kind:'sql-query',title:script.file.name,dbType:tab.dbType,connectionId:tab.connectionId,
        database,initialSql:script.text,scriptFile:script.file,
      },false);
    } catch (e) {
      pushToast({level:'error',title:'无法打开脚本',detail:formatError(e)});
    } finally { setBusy(false); inFlight.current = false; }
  }

  const stay = () => {
    if (!inFlight.current) { cancel(); setError(''); }
  };
  const action = close && {tab:'关闭标签页',window:'关闭窗口',reload:'重新加载工作台'}[close.target];
  const dialog = close && dirty && <Dialog open title="脚本尚未保存" onClose={stay} initialFocusRef={cancelRef}>
    <DialogBody>
      <p className="break-all text-sm">{action}前，保存「{tab.title}」的更改吗？</p>
      {error && <Alert tone="danger">{error}</Alert>}
    </DialogBody>
    <DialogFooter>
      <div className="flex flex-wrap gap-2">
        <Button ref={cancelRef} onClick={stay} disabled={busy}>取消</Button>
        <Button variant="danger" onClick={()=>finishClose()} disabled={busy}>放弃更改</Button>
        {tab.scriptFile && <Button disabled={busy} onClick={()=>save(true,true)}>另存为</Button>}
        <Button variant="primary" onClick={()=>save(false,true)} disabled={busy}>保存并继续</Button>
      </div>
    </DialogFooter>
  </Dialog>;
  return {busy,dirty,dialog,save,open};
}
