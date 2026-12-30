import { Button } from '@host/src/renderer/design-system/index';
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Bookmark,
  Bot,
  CheckCircle2,
  Copy,
  FolderOpen,
  Save,
  SaveAll,
  Gauge,
  Loader2,
  Minimize2,
  Play,
  AlignLeft,
} from 'lucide-react';
import type { QueryExecutionResponse, QueryResultSet } from '@host/src/shared/types/database';
import type { WorkspaceTab } from '@host/src/shared/types/workspace';
import { formatDuration, formatError } from '@host/src/shared/utils/formatters';
import { formatSqlPro, minifySql } from '@host/src/shared/utils/sqlFormatter';
import { hasSql } from '@host/src/shared/utils/sqlExecution';
import { sqlParameters, hideParameterDetails, type SqlParameter } from '@host/src/shared/utils/sqlParameters';
import type { DmlPreview } from '@host/src/shared/types/dmlPreview';
import { DmlPreviewDialog } from './DmlPreviewDialog';
import { SqlActivityAction } from './SqlActivityDialog';
import { isSqlDb, splitSqlStatements, type SqlDialect } from '@host/src/shared/utils/sqlUtils';
import { isProduction } from '@host/src/shared/utils/production';
import { getApi } from '@host/src/renderer/services/api';
import { structureCacheKey, useAppStore } from '@host/src/renderer/store/useAppStore';
import { useCatalogDatabases } from '@host/src/renderer/components/workbench/useCatalogDatabases';
import { CodeEditor, type CodeEditorHandle } from '@host/src/renderer/components/common/CodeEditor';
import { createCatalog, inspectLimit, inspectSql, type CatalogTable, type SqlCatalog, type SqlIssue } from '@host/src/renderer/components/common/sqlSemantics';
import { QueryResults } from './QueryResults';
import { useSqlTransaction } from './useSqlTransaction';
import { useSqlScript } from './useSqlScript';
import { SqlParameterDialog, type ParameterPrompt } from './SqlParameterDialog';
import { TemporaryWriteBar } from './TemporaryWriteBar';
import { SaveSnippetModal } from '@host/src/renderer/components/modals/SaveSnippetModal';

interface SqlQueryTabProps {
  tab: WorkspaceTab;
}

function LocalSqlChecks({text,dialect,catalog,onLocate}: {
  text:string; dialect:SqlDialect; catalog:SqlCatalog; onLocate:(offset:number)=>void;
}) {
  const [check,setCheck] = useState<{source:string; catalog:SqlCatalog; issues:SqlIssue[]}>();
  const [index,setIndex] = useState(0);
  useEffect(()=>{
    if (text.length > inspectLimit) return;
    const timer = setTimeout(()=>{
      setCheck({source:text,catalog,issues:inspectSql(text,dialect,catalog)});
      setIndex(0);
    },350);
    return ()=>clearTimeout(timer);
  },[text,dialect,catalog]);
  if (text.length>inspectLimit) return <p className="px-3 py-1 text-xs text-[var(--cb-secondary)]">长脚本已暂停本地列检查。</p>;
  if (!check || check.catalog!==catalog || check.source!==text || !check.issues[index]) return null;
  const issue=check.issues[index];
  return <div className="shrink-0 flex gap-2 items-center px-3 py-1 border-b border-[var(--cb-border)] bg-[var(--cb-panel)] text-xs">
    <AlertCircle size={14} className="shrink-0 text-[var(--cb-warning)]" aria-hidden="true"/>
    <button type="button" className="min-w-0 truncate text-left text-[var(--cb-text)] hover:underline"
      title={issue.message+'，点击定位'} onClick={()=>onLocate(issue.from)}>
      本地检查 · 第 {issue.line} 行 · {issue.message}
    </button>
    {check.issues.length>1 && <Button size="sm" variant="ghost" className="shrink-0"
      onClick={()=>{const next=(index+1)%check.issues.length;setIndex(next);onLocate(check.issues[next].from);}}>
      下一项 ({index+1}/{check.issues.length})
    </Button>}
  </div>;
}

export const SqlQueryTab: React.FC<SqlQueryTabProps> = ({ tab }) => {
  const connections = useAppStore((s) => s.connections);
  const sqlTree = useAppStore((s) => s.sqlTrees[tab.connectionId]);
  const activeSession = useAppStore(s=>s.page==='workbench' && s.activeTabId===tab.id ? s.statuses[tab.connectionId] : undefined);
  const tableStructures = useAppStore((s) => s.tableStructures);
  const settings = useAppStore((s) => s.settings);
  const recordHistory = useAppStore((s) => s.recordHistory);
  const refreshSchema = useAppStore((s) => s.refreshSchema);
  const openAgentWithPrompt = useAppStore((s) => s.openAgentWithPrompt);
  const pushToast = useAppStore((s) => s.pushToast);

  const conn = connections.find((c) => c.id === tab.connectionId);
  const dialect: SqlDialect = isSqlDb(tab.dbType) ? tab.dbType : 'sqlite';

  const editorRef = useRef<CodeEditorHandle | null>(null);
  const [sqlText, setSqlText] = useState(() => (tab.initialSql ?? '').replace(/\r\n?/g,'\n'));
  const [database, setDatabase] = useState(tab.database || conn?.database || sqlTree?.databases[0]?.name || '');
  const online=useCatalogDatabases(tab.connectionId,conn?.deferCatalog && !sqlTree ? activeSession : undefined);
  const databases=sqlTree?.databases.map(d=>d.name) ?? online.names;
  useEffect(()=>{
    if (!database && conn?.type==='sqlite' && databases.length===1) setDatabase(databases[0]);
  },[database,conn?.type,databases]);
  const [running, setRunning] = useState(false);
  const queryId=useRef<string | undefined>(undefined);
  const tx = useSqlTransaction(tab, database, running);
  const script = useSqlScript(tab, database, sqlText);
  const [prompt, setPrompt] = useState<ParameterPrompt>();
  const [impact,setImpact] = useState<{preview:DmlPreview;sql:string}>();
  const previewRequest = useRef<string | undefined>(undefined);
  const [temporaryBusy,setTemporaryBusy] = useState(false);
  const ordinaryBusy = running || tx.changing || !!tx.notice || !!prompt || script.busy;
  const busy = ordinaryBusy || temporaryBusy;
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (!running) return;
    const start = performance.now();
    const timer = setInterval(() => setElapsed(performance.now() - start), 250);
    return () => clearInterval(timer);
  }, [running, tab.connectionId]);
  const cancelQuery=()=>{
    previewRequest.current=undefined;
    if(queryId.current)void getApi().sql.cancelQuery(queryId.current).catch(()=>{});
  };
  useLayoutEffect(()=>()=>{cancelQuery();},[]);
  useLayoutEffect(()=>{
    // An old request can finish even after cancellation. Invalidate it before the next paint.
    if (previewRequest.current) cancelQuery();
    setImpact(undefined);
    setPrompt(previous=>previous?.preview ? undefined : previous);
  },[tab.id,tab.connectionId,tab.database,database,dialect,conn,activeSession]);
  const [response, setResponse] = useState<QueryExecutionResponse | null>(null);
  const [activeResultIdx, setActiveResultIdx] = useState(0);
  const [editorHeightPct, setEditorHeightPct] = useState(44);
  const [saveSnippetOpen, setSaveSnippetOpen] = useState(false);
  const [execution, setExecution] = useState({ id: "", plan: false, database: "" });
  const [pinned, setPinned] = useState<Array<{key:string; data: QueryResultSet; plan:boolean; database:string}>>([]);
  const [pinKey,setPinKey] = useState('');
  const [editedResults,setEditedResults]=useState<string[]>([]);

  const splitContainerRef = useRef<HTMLDivElement | null>(null);

  // Only the already inspected MySQL databases on this connection can supply
  // qualified columns. The editor never queries a database while typing.
  const onlineNames=online.names.length ? online.names : undefined;
  const catalog = useMemo(() => {
    const entries:CatalogTable[]=[];
    const mysql=!!database && conn?.type===dialect && (dialect==='mysql' || dialect==='oceanbase');
    if (mysql && conn?.database && database!==conn.database) return createCatalog([],database);
    const names=sqlTree?.databases.map(d=>d.name) ?? onlineNames ?? [];
    const counts=new Map<string,number>();
    for (const name of names) counts.set(name,(counts.get(name)??0)+1);
    const crossDatabase=mysql && !conn?.database && counts.get(database)===1;
    const inspected=new Set<string>();
    if (crossDatabase || !sqlTree && conn?.deferCatalog) {
      for (const [key,st] of Object.entries(tableStructures)) {
        if (key!==structureCacheKey(tab.connectionId,st.database,st.table,st.schema)) continue;
        if (st.database!==database && (!crossDatabase || st.schema!==undefined || counts.get(st.database)!==1)) continue;
        inspected.add(st.database);
        if (!sqlTree && conn?.deferCatalog) entries.push({
          database:mysql ? st.database : undefined,name:st.table,schema:st.schema,columns:st.columns,
        });
      }
    }
    for (const db of sqlTree?.databases ?? []) {
      if (counts.get(db.name)!==1 || (db.name!==database && !inspected.has(db.name))) continue;
      const allTables = [
        ...(db.tables || []),
        ...(db.views || []),
        ...(db.schemas || []).flatMap(s => [...s.tables,...s.views]
          .filter(t=>t.schema===undefined || t.schema===s.name).map(t=>({...t,schema:s.name}))),
      ];
      for (const tbl of allTables) {
        const st = tableStructures[structureCacheKey(tab.connectionId, db.name, tbl.name, tbl.schema)];
        const columns=st?.database===db.name && st.schema===tbl.schema && st.table===tbl.name ? st.columns : undefined;
        if (db.name!==database && (!columns || tbl.schema!==undefined)) continue;
        entries.push({database:mysql ? db.name : undefined,name:tbl.name,schema:tbl.schema,columns});
      }
    }
    return createCatalog(entries,database,!sqlTree);
  }, [sqlTree,tableStructures,tab.connectionId,database,conn?.deferCatalog,conn?.type,conn?.database,dialect,onlineNames]);

  async function previewImpact(sql:string,params:SqlParameter[]) {
    if (queryId.current || running || tx.token || tx.notice || tx.changing || script.busy || activeSession?.status!=='connected') return;
    const requestId=previewRequest.current=queryId.current=crypto.randomUUID();
    setRunning(true);
    setElapsed(0);
    try {
      const result=await getApi().sql.previewDml({connectionId:tab.connectionId,database,requestId,sql,params});
      if(previewRequest.current===requestId) setImpact({preview:result,sql});
    } catch (error) {
      if(previewRequest.current===requestId)
        pushToast({level:'warning',title:'未完成只读影响预览',detail:formatError(error)});
    } finally {
      previewRequest.current=undefined;
      queryId.current=undefined;
      setRunning(false);
      const before=useAppStore.getState().history;
      void getApi().workspace.getHistory().then(history=>{
        if(useAppStore.getState().history===before) useAppStore.setState({history});
      }).catch(()=>{});
    }
  }

  const runSql = async (targetSql?: string, plan = false, preview = false) => {
    if (queryId.current || busy || ((plan || preview) && tx.token)) return;
    const toRun = (targetSql ?? editorRef.current?.getSelectedOrCurrentSql() ?? '').trim();
    if (!hasSql(toRun)) {
      pushToast({ level: 'info', title: '请选中 SQL 或将光标放在要运行的语句中' });
      return;
    }

    try {
      const names = sqlParameters(toRun,dialect);
      if (names.length) {
        if(!tx.options.bound) throw Error('请安装支持原生参数绑定的连接器并重新连接。');
        setPrompt({names,sql:toRun,dialect,database,transaction:tx.token,plan,preview});
        return;
      }
    } catch (e) {
      pushToast({level:'warning',title:'请检查参数模板',detail:formatError(e)});
      return;
    }
    if (preview) await previewImpact(toRun,[]);
    else await executeSql(toRun,plan);
  };

  const executeSql = async (toRun: string, plan: boolean, params?: SqlParameter[]) => {
    const template=params?toRun:undefined;
    if (queryId.current || running || tx.changing || tx.notice || script.busy || (plan && tx.token)) return;
    if (tx.token && splitSqlStatements(toRun).length !== 1) {
      pushToast({ level: 'warning', title: '手动事务中请一次执行一条语句' });
      return;
    }
    queryId.current=crypto.randomUUID();
    setElapsed(0);
    setRunning(true);
    try {
      const api = getApi().sql;
      const execute = plan ? api.explainQuery : api.executeQuery;
      const response = tx.token ? await tx.execute(toRun,queryId.current,params)
        : await execute(tab.connectionId, toRun, database || undefined, queryId.current,params);
      const res = template ? hideParameterDetails(response,template) : response;
      if (!plan && res.results.some(r => !r.error && /\b(CREATE|ALTER|DROP|RENAME|TRUNCATE)\b/i.test(r.sql))) {
        void refreshSchema(tab.connectionId,true,'automatic');
      }
      if (!res.results.length) throw Error('未收到语句执行结果。');
      for (const result of res.results) {
        if (new Set(result.columns.map(c => c.name)).size !== result.columns.length) {
          throw Error('当前连接器返回了重复列名，无法确认各列的值。请用 AS 设置不同别名。');
        }
      }
      setExecution({ id: queryId.current, plan, database });
      setPinKey('');
      setResponse(res);
      const firstTableIdx = res.results.findIndex((r) => r.columns.length > 0);
      const stopped=res.results.findIndex(r=>r.cancelled);
      const failed = res.results.findIndex(r => r.cancelled || r.error);
      setActiveResultIdx(failed >= 0 ? failed : Math.max(0, firstTableIdx));

      const firstErr = res.results.find((r) => r.error)?.error;
      await recordHistory({
        connectionId: tab.connectionId,
        connectionName: conn?.name || tab.connectionId,
        dbType: tab.dbType,
        database,
        statement: template ?? (plan ? res.results[0].sql : toRun),
        durationMs: res.totalDurationMs,
        status: stopped>=0 ? 'cancelled' : res.hasError ? 'error' : 'success',
        rowCount: res.results.reduce((acc, r) => acc + r.rowCount, 0),
        errorMessage: firstErr,
      });

    } catch (err) {
      pushToast({ level: 'error', title: plan ? '未能获取执行计划' : '执行 SQL 异常',
        detail: template ? '数据库消息可能包含参数值，已隐藏详情。请核对目标、参数和执行结果。' : formatError(err) });
    } finally {
      queryId.current=undefined;
      setRunning(false);
    }
  };

  const handleQuickFormat = () => {
    try { setSqlText(formatSqlPro(sqlText, dialect)); }
    catch { pushToast({level:'warning',title:'无法按当前方言格式化，已保留原文。'}); }
  };

  const handleMinify = () => {
    setSqlText(minifySql(sqlText, dialect));
  };


  const startResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const container = splitContainerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();

    const onMove = (ev: MouseEvent) => {
      const pct = ((ev.clientY - rect.top) / rect.height) * 100;
      setEditorHeightPct(Math.max(20, Math.min(78, pct)));
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const pin = pinned.find(p=>p.key===pinKey);
  const activeResult = pin?.data ?? response?.results[activeResultIdx];
  const currentKey = execution.id + '-' + activeResultIdx;
  const alreadyPinned = pinned.some(item=>item.key === currentKey);

  function togglePin() {
    if (pin || alreadyPinned) {
      setPinned(pinned.filter(p=>p.key !== (pin?.key || currentKey)));
      setPinKey('');
    } else if (activeResult && !activeResult.error && activeResult.columns.length) {
      if (pinned.length>=4 || activeResult.rows.length>10000) {
        pushToast({level:'warning', title:'最多固定 4 个结果，每个最多 10,000 行。请先缩小查询范围。'});
        return;
      }
      setPinned([...pinned,{key:currentKey,data:activeResult,plan:execution.plan,database:execution.database}]);
    }
  }

  return (
    <div className="h-full flex flex-col bg-[var(--cb-canvas)]">
      {/* Toolbar */}
      <div className="min-h-10 shrink-0 flex items-center justify-between px-3 border-b border-[var(--cb-border)] bg-[var(--cb-panel)] gap-2 overflow-x-auto whitespace-nowrap">
        <div className="flex items-center gap-2">
          <button
            onClick={() => runSql()}
            disabled={busy}
            className="flex items-center gap-1.5 px-3 py-1 rounded-md text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 text-white disabled:opacity-50 transition-colors"
            title="执行选区或光标所在语句 (Ctrl+Enter)"
          >
            {running ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Play className="w-3.5 h-3.5 fill-current" />
            )}
            运行
          </button>
          {running && <span className="text-xs text-[var(--cb-secondary)] tabular-nums">{formatDuration(elapsed)}</span>}
          {running && tx.options.cancel && <Button type="button" onClick={cancelQuery}
            title="停止当前查询，已提交的写入不会自动回滚">取消查询</Button>}

          <button
            onClick={() => runSql(sqlText)}
            title="执行整个脚本 (Ctrl+Shift+Enter)"
            disabled={busy || !!tx.token || !sqlText.trim()}
            className="px-2.5 py-1 rounded-md text-xs text-[var(--cb-secondary)] hover:text-[var(--cb-text)] hover:bg-[var(--cb-hover)] border border-[var(--cb-border)]"
          >
            运行全部
          </button>

          {isProduction(conn,database) && <strong className="text-xs text-[var(--cb-danger)]">生产环境</strong>}
          {['mysql','sqlite','postgresql'].includes(dialect) &&
            <Button size="sm" disabled={busy || !!tx.token || !sqlText.trim() || activeSession?.status!=='connected'}
              onClick={()=>runSql(undefined,false,true)}
              title="只读预览单表 INSERT 的拟写值，或 UPDATE、DELETE 的匹配行与样本，不执行写入">影响预览</Button>}
          {online.error && <Button size="sm" disabled={busy} title={online.error}
            onClick={online.retry}>重新读取库名</Button>}
          {(databases.length > 0 || (conn?.deferCatalog && database)) && (
            <select
              disabled={busy || !!tx.token}
              aria-label="当前数据库"
              value={database}
              onChange={(e) => {
                if (pinned.length && !confirm('切换数据库将清除当前标签内的固定结果，继续？')) return;
                setDatabase(e.target.value); setResponse(null); setPinned([]); setPinKey('');
              }}
              className="px-2 py-1 text-xs rounded-md bg-[var(--cb-input)] border border-[var(--cb-border)] text-[var(--cb-text)] outline-none"
            >
              {!databases.includes(database) && <option value={database} disabled>
                {database ? '待核对 · '+database : '连接默认库'}
              </option>}
              {databases.map((name) => (
                <option key={name} value={name}>
                  DB: {name}
                </option>
              ))}
            </select>
          )}
          {conn && (dialect==='mysql' || dialect==='postgresql') && conn.type===dialect &&
            activeSession?.status==='connected' && activeSession.connectionId===conn.id &&
            <SqlActivityAction key={JSON.stringify([conn.id,database,dialect,activeSession.connectedAt])} connectionId={conn.id} engine={dialect}
              name={conn.name} database={database} production={isProduction(conn,database)} />}
          {tx.options.manual && !tx.token && <Button size="sm" disabled={busy} onClick={tx.begin}
            title="固定本标签的连接，每次执行一条读写语句，空闲 5 分钟后回滚">手动事务</Button>}
        </div>

        <div className="flex items-center gap-1.5">
          <Button size="sm" variant="ghost" aria-label="打开脚本" title="打开本地 SQL 脚本到新标签 (Ctrl+O)"
            disabled={busy} onClick={script.open}><FolderOpen size={15}/></Button>
          <Button size="sm" variant="ghost" aria-label="保存脚本" title="保存脚本 (Ctrl+S)"
            disabled={script.busy || !!prompt} onClick={()=>script.save()}><Save size={15}/></Button>
          {tab.scriptFile && <Button size="sm" variant="ghost" aria-label="另存为" title="另存为新脚本 (Ctrl+Shift+S)"
            disabled={script.busy || !!prompt} onClick={()=>script.save(true)}><SaveAll size={15}/></Button>}
          <button
            onClick={() => {
              const target = editorRef.current?.getSelectedOrCurrentSql() ?? '';
              if (!target) {
                openAgentWithPrompt(
                  `请结合当前数据库 ${database || ''} 的表结构，帮我生成常用业务查询 SQL。`,
                  { connectionId: tab.connectionId, connectionName: conn?.name, dbType: tab.dbType, database },
                  false
                );
              } else {
                openAgentWithPrompt(
                  `请先查看相关表结构并执行 EXPLAIN，然后分析并优化下面这段 ${dialect} SQL，给出改写后的 SQL 和索引建议：\n\`\`\`sql\n${target}\n\`\`\``,
                  { connectionId: tab.connectionId, connectionName: conn?.name, dbType: tab.dbType, database },
                  true
                );
              }
            }}
            className="flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium bg-brand-500/15 text-[var(--cb-accent)] border border-brand-500/35 hover:bg-brand-500/25"
            title="调用 AI Agent 分析、执行 EXPLAIN 并优化当前 SQL"
          >
            <Bot className="w-3.5 h-3.5" />
            AI 优化
          </button>

          <button
            onClick={() => runSql(undefined, true)}
            disabled={busy || !!tx.token || !sqlText.trim()}
            className="flex items-center gap-1 px-2.5 py-1 rounded-md text-xs text-[var(--cb-secondary)] hover:text-cyan-400 hover:bg-[var(--cb-hover)] disabled:opacity-40"
            title="仅分析一条 SELECT 或 WITH 查询，不执行脚本"
          >
            <Gauge className="w-3.5 h-3.5 text-cyan-400" />
            执行计划
          </button>

          <button
            onClick={handleQuickFormat}
            disabled={script.busy}
            className="flex items-center gap-1 px-2.5 py-1 rounded-md text-xs text-[var(--cb-secondary)] hover:text-[var(--cb-text)] hover:bg-[var(--cb-hover)]"
            title="按当前方言专业格式化 SQL"
          >
            <AlignLeft className="w-3.5 h-3.5" />
            格式化
          </button>

          <button
            onClick={handleMinify}
            disabled={script.busy}
            className="flex items-center gap-1 px-2 py-1 rounded-md text-xs text-[var(--cb-secondary)] hover:text-[var(--cb-text)] hover:bg-[var(--cb-hover)]"
            title="压缩为单行 SQL"
          >
            <Minimize2 className="w-3.5 h-3.5" />
            压缩
          </button>

          <button
            onClick={() => setSaveSnippetOpen(true)}
            disabled={!sqlText.trim()}
            className="flex items-center gap-1 px-2.5 py-1 rounded-md text-xs text-[var(--cb-secondary)] hover:text-[var(--cb-text)] hover:bg-[var(--cb-hover)] disabled:opacity-40"
          >
            <Bookmark className="w-3.5 h-3.5 text-[var(--cb-accent)]" />
            收藏
          </button>

        </div>
      </div>

      {activeSession?.status==='connected' && activeSession.connectionId===tab.connectionId &&
        conn?.readOnly && conn.type===dialect && (dialect==='mysql' || dialect==='postgresql') && !tx.token &&
        database.trim() && databases.filter(name=>name===database).length===1 &&
        <TemporaryWriteBar tab={tab.id} connection={conn} session={activeSession} database={database}
          disabled={ordinaryBusy || !!pin} onBusy={setTemporaryBusy}
          getSql={()=>editorRef.current?.getSelectedOrCurrentSql() ?? ''}/>}
      {(tx.token || tx.notice) && <div className="flex shrink-0 flex-wrap items-center gap-2 px-3 py-1 text-xs bg-[var(--cb-surface)] border-b border-[var(--cb-border)]">
        {tx.notice ? <>
          <span role="alert" className="text-[var(--cb-warning)]">{tx.notice}</span>
          <Button size="sm" onClick={tx.acknowledge}>返回普通执行</Button>
        </> : <>
          <strong className="text-[var(--cb-warning)]">事务中 · {database || '默认库'}</strong>
          <span className="text-[var(--cb-secondary)]">{running?'正在执行':'空闲 '+tx.remaining+' 秒后回滚'} · 仅单条查询或增删改，出错会结束事务</span>
          <Button size="sm" onClick={()=>tx.finish(false)} disabled={busy}>回滚</Button>
          <Button size="sm" variant="primary" onClick={()=>tx.finish(true)} disabled={busy}>提交事务</Button>
        </>}
      </div>}
      {/* Resizable Split Pane */}
      <div ref={splitContainerRef} className="flex-1 flex flex-col min-h-0">
        {/* Top Editor */}
        <div style={{ height: `${editorHeightPct}%` }} className="min-h-0">
          <CodeEditor
            ref={editorRef}
            value={sqlText}
            onChange={setSqlText}
            language="sql"
            dialect={dialect}
            catalog={catalog}
            theme={settings.theme}
            placeholder="-- Ctrl+Enter 运行当前语句，Ctrl+Shift+Enter 运行全部，:name 输入参数"
            readOnly={script.busy}
            onScript={action=>{
              if (action === 'open') { if (!busy) void script.open(); }
              else if (!prompt) void script.save(action === 'saveAs');
            }}
            onExecute={(txt) => runSql(txt)}
            onExecuteAll={(txt) => { if (!tx.token) void runSql(txt); }}
          />
        </div>

        {/* Splitter */}
        <LocalSqlChecks text={sqlText} dialect={dialect} catalog={catalog}
          onLocate={offset=>editorRef.current?.jumpTo(offset)} />
        <div
          onMouseDown={startResize}
          className="h-1.5 shrink-0 cursor-row-resize bg-[var(--cb-border)] hover:bg-brand-500/60 transition-colors"
        />

        {/* Bottom Result Pane */}
        <div className="flex-1 min-h-0 flex flex-col bg-[var(--cb-panel)]">
          {!response ? (
            <div className="h-full flex items-center justify-center text-xs text-[var(--cb-muted)]">
              按 <kbd className="mx-1 px-1.5 py-0.5 rounded bg-[var(--cb-canvas)] border border-[var(--cb-border-strong)] font-mono-code">Ctrl+Enter</kbd> 运行 SQL 并在此查看结果集
            </div>
          ) : (
            <>
              {/* Result Tabs Header */}
              <div className="h-8 shrink-0 flex items-center justify-between px-2 border-b border-[var(--cb-border)] bg-[var(--cb-sidebar)] text-xs">
                <div className="flex items-center gap-1 overflow-x-auto whitespace-nowrap">
                  {pinned.map((p,i)=><Button size="sm" key={p.key} title={p.data.sql} aria-pressed={p.key===pinKey}
                    variant={p.key===pinKey?'primary':'secondary'} onClick={()=>setPinKey(p.key)}>固定 {i+1} ({p.data.rowCount})</Button>)}
                  {response.results.map((r, idx) => (
                    <button
                      key={idx}
                      title={r.sql}
                      onClick={() => {setPinKey('');setActiveResultIdx(idx);}}
                      className={`flex items-center gap-1.5 px-2.5 py-1 rounded text-[11px] font-medium transition-colors ${
                        !pin && activeResultIdx === idx
                          ? 'bg-[var(--cb-active)] text-[var(--cb-text)]'
                          : 'text-[var(--cb-secondary)] hover:bg-[var(--cb-hover)]'
                      }`}
                    >
                      {r.cancelled ? <span>已取消</span> : r.error ? (
                        <AlertCircle className="w-3 h-3 text-rose-400" />
                      ) : (
                        <CheckCircle2 className="w-3 h-3 text-emerald-400" />
                      )}
                      {r.columns.length > 0 ? `结果 ${idx + 1} (${r.rowCount})` : `语句 ${idx + 1}`}
                    </button>
                  ))}
                </div>

                <div className="flex items-center gap-2 text-[11px] text-[var(--cb-muted)] shrink-0 pr-2">
                  {activeResult && !activeResult.error && !!activeResult.columns.length &&
                    <Button variant="ghost" size="sm" onClick={togglePin}>{pin || alreadyPinned?'取消固定':'固定结果'}</Button>}
                  {pin ? '已固定 · ' + formatDuration(pin.data.durationMs) : '总耗时 ' + formatDuration(response.totalDurationMs)}
                </div>
              </div>

              {/* Result Body */}
              <div className="flex-1 min-h-0 overflow-auto">
                {activeResult?.cancelled ? (
                  <p role="status" className="p-5 text-xs text-[var(--cb-secondary)]">{activeResult.error}</p>
                ) : activeResult?.error ? (
                  <div className="p-4">
                    <div className="p-3.5 rounded-lg border border-rose-500/40 bg-rose-500/10 text-rose-500 dark:text-rose-300 text-xs space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold flex items-center gap-1.5">
                          <AlertCircle className="w-4 h-4" />
                          执行出错
                        </span>
                        <button
                          onClick={() =>
                            openAgentWithPrompt(
                              `下面这条 ${dialect} SQL 执行报错，请先查询相关表结构定位原因并给出修复后的 SQL：\n\nSQL:\n\`\`\`sql\n${activeResult.sql}\n\`\`\`\n\n错误信息:\n${activeResult.error}`,
                              {
                                connectionId: tab.connectionId,
                                connectionName: conn?.name,
                                dbType: tab.dbType,
                                database,
                              },
                              true
                            )
                          }
                          className="flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-semibold bg-[var(--cb-primary)] hover:bg-[var(--cb-primary-hover)] text-white"
                        >
                          <Bot className="w-3.5 h-3.5" />
                          AI 一键修复此 SQL
                        </button>
                      </div>
                      <pre className="font-mono-code text-[11px] whitespace-pre-wrap break-all">
                        {activeResult.error}
                      </pre>
                    </div>
                  </div>
                ) : activeResult && activeResult.columns.length > 0 ? (
                  <QueryResults key={pin?.key ?? currentKey} data={activeResult}
                    edited={editedResults.includes(pin?.key ?? currentKey)}
                    onEdited={()=>setEditedResults([...editedResults.filter(key=>pinned.some(p=>p.key===key)),currentKey])}
                    editingDisabled={pin?'固定结果只读':tx.token || tx.notice?'事务期间只读':
                      conn?.readOnly?'连接只读':execution.database!==database?'所选库已变化，请重新查询':
                      busy?'请等待当前操作完成':!['mysql','postgresql','sqlite'].includes(dialect)?'当前连接器只读展示结果':undefined}
                    plan={pin?.plan ?? execution.plan} dialect={dialect} connectionId={tab.connectionId} database={pin?.database ?? execution.database} />
                ) : activeResult ? (
                  <div className="p-4 text-xs text-emerald-400 flex items-center gap-2">
                    <CheckCircle2 className="w-4 h-4" />
                    <span>
                      {activeResult.message || '执行成功'} · {formatDuration(activeResult.durationMs)}
                    </span>
                    <button
                      onClick={() => navigator.clipboard.writeText(activeResult.sql)}
                      className="ml-auto flex items-center gap-1 text-[11px] text-[var(--cb-muted)] hover:text-[var(--cb-text)]"
                    >
                      <Copy className="w-3 h-3" />
                      复制语句
                    </button>
                  </div>
                ) : null}
              </div>
            </>
          )}
        </div>
      </div>

      {impact && <DmlPreviewDialog preview={impact.preview} sql={impact.sql} onClose={()=>setImpact(undefined)}/>}
      {prompt && <SqlParameterDialog prompt={prompt} onClose={()=>setPrompt(undefined)} onRun={(sql,params)=>{
        setPrompt(undefined);
        if (prompt.transaction !== tx.token || prompt.database !== database || prompt.dialect !== dialect || tx.notice) {
          pushToast({level:'warning',title:'事务或目标已变化，请核对后重新运行。'});
          return;
        }
        if (prompt.preview) void previewImpact(sql,params);
        else void executeSql(sql,prompt.plan,params);
      }}/>}
      {script.dialog}
      <SaveSnippetModal
        open={saveSnippetOpen}
        dbType={tab.dbType}
        connectionId={tab.connectionId}
        database={database}
        content={sqlText}
        onClose={() => setSaveSnippetOpen(false)}
      />

    </div>
  );
};
