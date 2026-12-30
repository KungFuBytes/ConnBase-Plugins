import { Button } from '@host/src/renderer/design-system/index';
import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, Braces, Copy, FileClock, Loader2, RefreshCw, Search, ShieldAlert, ShieldCheck, MessagesSquare, X } from 'lucide-react';
import type { BinlogCheck, BinlogEvent, BinlogFile, BinlogPage } from '@host/src/shared/types/binlog';
import type { LocalTool } from '@host/src/shared/types/localTools';
import type { ScriptResponse } from '@host/src/shared/types/pluginScript';
import {TaskOutput} from '@host/src/renderer/components/tools/TaskOutput';
import type { ConnectionConfig } from '@host/src/shared/types/connection';
import type { WorkspaceTab } from '@host/src/shared/types/workspace';
import { isBinlogTool, connectorFor, matchingConnections, matchingConnectors, toolRequirements, type ToolPlugin } from '@host/src/shared/plugins/catalog';
import { formatError } from '@host/src/shared/utils/formatters';
import { useAppStore } from '@host/src/renderer/store/useAppStore';
import { getApi } from '@host/src/renderer/services/api';
import { filterLabel } from '@host/src/renderer/components/tools/PluginInfo';
import { ScriptOutput, TEXT_LIMIT, textBytes, useScriptRun } from '@host/src/renderer/components/tools/ScriptRunner';
import { BinlogRange, useBinlogScan } from './BinlogRange';
import { LocalBinlogButton } from './LocalBinlog';
import { matchesTable } from './binlogScope';
import { BINLOG_SCAN_MAX_EVENTS } from '@host/src/shared/types/binlog';

type Result = BinlogPage & {scanned: number; file: string; position: number; duration: number};
const subject = (e: BinlogEvent) => [e.database, e.table].filter(Boolean).join('.') || (e.operation?'未知':'');
const message = (err: unknown) => formatError(err).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');

interface HostPolicy {
  disabled(tool:LocalTool):boolean;
  key(tool:LocalTool):string;
  source(conn:ConnectionConfig):object;
  extensions():void;
}

export function BinlogTab({tab,policy}: {tab: WorkspaceTab; policy?:HostPolicy}) {
  const { connections, statuses, plugins, localTools, navigate, connect, openConnectionModal, newConnection, openBinlog, resolveDependency, activeTabId, page } = useAppStore();
  const conn = connections.find(c => c.type === 'mysql' && c.id === tab.connectionId);
  const status = statuses[tab.connectionId];
  const tool = localTools.find(t => t.id === tab.toolId && !t.connector);
  const plugin = plugins.find((p): p is ToolPlugin => p.id === tab.toolId && p.kind === 'tool' && isBinlogTool(p));
  const connector = conn && connectorFor(plugins, conn);
  const options = plugin ? matchingConnections(plugins,plugin,connections) : [];
  const driver = plugin && matchingConnectors(plugins,plugin)[0];
  const compatible = !!conn && options.includes(conn);
  const blocked = !plugin || !tool
    || (plugin.runtime === 'quickjs' && tool?.script !== 'mysql-binlog') ? '工具已卸载'
    : !plugin.available ? plugin.reason || '工具不可用'
    : conn && !compatible ? '当前连接器不支持此工具，请切换连接或在扩展中心检查' : '';
  const online = status?.status === 'connected';
  const needsDriver = conn && plugin?.enabled && !(tool && policy?.disabled(tool)) && !compatible;
  function recover() {
    const taskName = tool?.name ?? 'Binlog';
    if (needsDriver) resolveDependency({
      id:conn.connectorId||'drivers.mysql',taskName,driver:'mysql', requirements:toolRequirements(plugin),
      ...policy?.source(conn),
    });
    else if (tab.toolId) resolveDependency({id:tab.toolId,taskName,binlogTool:true});
    else if(policy)policy.extensions();
    else navigate('extensions');
  }
  return <div className="bl-reader">
    <header className="cb-row">
      <FileClock size={20}/><b>{plugin?.name ?? 'Binlog 工具'}</b>
      {tool && <code>{tool.script==='mysql-binlog' ? '只读 · MySQL' : filterLabel(tool)}</code>}
      <span className="cb-fill"/>
      {!blocked && page === 'workbench' && tab.id === activeTabId && <LocalBinlogButton
        key={[tab.id, status?.status, status?.connectedAt, tool?.version, tool?.scriptHash].join('/')}
        target={tab.database && tab.table ? { database: tab.database, table: tab.table } : undefined}/>}
      <select aria-label="切换 MySQL 连接" value={compatible ? conn.id : ''} disabled={!plugin?.available || !options.length}
        onChange={e => tool && openBinlog(e.target.value, tool.id)}>
        {!compatible && <option disabled value="">选择 MySQL 连接</option>}
        {options.map(c => <option key={c.id} value={c.id}>{c.name} · {c.env.toUpperCase()}</option>)}
      </select>
      {driver && <button className="ct-link" onClick={() => newConnection(driver.id,plugin)}>新建连接</button>}
      <button className="ct-link" onClick={() => navigate('tools')}>工具箱</button>
    </header>
    {blocked || !tool || !plugin ? <div className="bl-state"><ShieldAlert/><b>{blocked}</b>
      <Button onClick={recover}>{needsDriver?'检查 MySQL 连接器':'检查 Binlog 工具'}</Button>
      {conn && <button className="ct-link" onClick={()=>openConnectionModal(conn)}>编辑连接</button>}</div> :
    !conn || !online ? <div className="bl-state"><FileClock/><b>{conn ? '连接后自动检测 Binlog' : '此 MySQL 连接已移除'}</b>
      <p>{status?.error || '已匹配 MySQL 连接器。将只读检查日志列表和一条事件，确认当前账号能否读取。'}</p>
      <div className="cb-row">
        {conn && <Button onClick={() => openConnectionModal(conn,plugin)}>编辑连接</Button>}
        {conn && <Button variant="primary" disabled={status?.status === 'connecting'} onClick={() => void connect(conn.id)}>
          {status?.status === 'connecting' ? '连接中…' : '连接 MySQL'}</Button>}
      </div></div> :
    <Events policy={policy} key={[conn.id,conn.updatedAt,conn.connectorSource,status.connectedAt,connector?.id,connector?.version,tool.id,tool.version,tool.scriptHash,policy?.key(tool)].join('/')}
      tab={tab} conn={conn} tool={tool} plugin={plugin} />}
  </div>;
}

function Events({conn,tool,tab,plugin,policy}: {policy?:HostPolicy; conn: ConnectionConfig; tool: LocalTool; tab: WorkspaceTab; plugin: ToolPlugin}) {
  const record = useAppStore(s => s.recordHistory);
  const active = useAppStore(s => s.activeTabId === tab.id && !s.agentPanelOpen && s.page === 'workbench');
  const ask = useAppStore(s => s.openBinlogAnalysis);
  const connect = useAppStore(s => s.connect);
  const openTab = useAppStore(s => s.openTab);
  const notify = useAppStore(s => s.pushToast);
  const [check, setCheck] = useState<BinlogCheck>();
  const files: BinlogFile[] = check?.ok ? check.files : [];
  const [file, setFile] = useState(tab.binlog?.file ?? '');
  const target = tab.database && tab.table ? { database: tab.database, table: tab.table } : undefined;
  const [pos, setPos] = useState(String(tab.binlog?.position ?? 4));
  const [range,setRange] = useState(tab.binlog ? Boolean(tab.binlog.endPosition) : !!target);
  const [end,setEnd] = useState<string|undefined>(tab.binlog?.endPosition?.toString());
  const [max,setMax] = useState(String(tab.binlog?.maxEvents??5000));
  const [focus,setFocus] = useState(tab.binlog?.focusPosition);
  const [limit, setLimit] = useState(focus ? 500 : 100);
  const scan = useBinlogScan(conn,tool,active);
  const [prev, setPrev] = useState<number[]>([]);
  const [result, setResult] = useState<Result>();
  const [selected, select] = useState<BinlogEvent>();
  const [query, setQuery] = useState('');
  const [operation, setOperation] = useState('');
  const [loading, setBusy] = useState(false);
  const busy = loading || scan.busy;
  const [error, setError] = useState('');
  const seq = useRef(0);
  const started = useRef(false);
  const script = tool.script === 'mysql-binlog';
  const runner = useScriptRun();
  const [text, setText] = useState('');
  const [report, setReport] = useState<Pick<ScriptResponse,'result'|'taskSource'>>();
  const [running, setRunning] = useState(false);
  const [stopped, setStopped] = useState(false);
  const tooLong = script && textBytes(text) > TEXT_LIMIT;
  function stop() {
    seq.current++;
    runner.cancel();
    setRunning(false);
    setBusy(false);
    setStopped(true);
  }

  // Do not retain log details across disconnect, tool revocation or tab disposal.
  useEffect(() => () => { seq.current++; started.current = false; }, []);
  useEffect(() => {
    if (!active && running) stop();
    if (active && !started.current) {
      started.current = true;
      void loadFiles();
    }
  }, [active, running]);

  function clear() {
    setPrev([]); setResult(undefined); select(undefined); setError('');
    runner.forget();setReport(undefined); setStopped(false);
    scan.clear();
  }
  async function loadFiles() {
    const id = ++seq.current;
    clear(); setBusy(true); setCheck(undefined);
    try {
      const result = await getApi().tools.checkBinlog(conn.id, { id: tool.id, version: tool.version });
      if (id !== seq.current) return;
      setCheck(result);
      if (result.ok && !result.files.some(f => f.name === file)) {
        setFile(result.files.filter(f => f.size > 4).at(-1)?.name ?? result.files[result.files.length - 1].name);
        setPos('4'); setEnd(undefined); setFocus(undefined);
        if (file) setError('原日志已轮换，已选中最新文件，请核对后读取。');
      }
    } catch {
      if (id === seq.current) setCheck({ok:false,stage:'connection',reason:'未收到检测结果',hint:'请确认桌面端连接正常后重新检测。'});
    } finally { if (id === seq.current) setBusy(false); }
  }
  async function read(position: number, trail: number[]) {
    if (!file || busy || tooLong || !active) return;
    if (!Number.isSafeInteger(position) || position < 4 || position > 0xffffffff) {
      setError('起始位置应为 4 至 4294967295 之间的整数。'); return;
    }
    const id = ++seq.current;
    scan.clear();
    setBusy(true); setError(''); select(undefined); setPos(String(position)); setResult(undefined);
    runner.forget();setReport(undefined); setStopped(false); setRunning(script);
    const start = performance.now();
    const entry = {
      connectionId: conn.id, connectionName: conn.name, dbType: conn.type,
      statement: tool.name + ' · ' + file + ' @ ' + position,
      binlog: { file, position, toolId: tool.id },
    };
    try {
      const request = {connectionId: conn.id, file, position, limit};
      let page: BinlogPage & {scanned: number};
      if (script) {
        const response = await runner.run(tool, text, request);
        if (!response || id !== seq.current) return;
        if (!response.page) throw new Error('未收到分析对应的事件页，请重新读取。');
        page = {...response.page, scanned: response.page.events.length};
        setReport({result:response.result,taskSource:response.taskSource});
      } else {
        page = await getApi().tools.readBinlog(request, { id: tool.id, version: tool.version });
      }
      if (id !== seq.current) return;
      const duration = Math.round(performance.now() - start);
      setPrev(trail);
      setResult({...page, file, position, duration});
      if (focus) {
        const found = page.events.find(e => e.position === focus && e.operation && matchesTable(e, target));
        select(found);
        if (!found) setError('本页未能核对指定位置的事件。请检查文件是否轮换、表映射是否完整或继续翻页。');
      }
      void record({...entry, status: 'success', durationMs: duration, rowCount: page.events.length});
    } catch (err) {
      if (id !== seq.current) return;
      setError(message(err));
      void record({...entry, status: 'error', durationMs: Math.round(performance.now() - start)});
    } finally { if (id === seq.current) { setBusy(false); setRunning(false); } }
  }

  const term = query.toLowerCase().trim();
  const events = result?.events.filter(e => matchesTable(e, target) && (!operation || e.operation === operation) &&
    [e.eventType,subject(e),e.info,String(e.position)].some(v => v.toLowerCase().includes(term))) ?? [];
  function handoff() {
    if (!result) return;
    const counts = {INSERT:0,UPDATE:0,DELETE:0};
    for (const event of events) if (event.operation) counts[event.operation]++;
    ask({connectionId:conn.id,toolId:tool.id,scope:'page',file:result.file,position:result.position,
      endPosition:result.coveredUntil??result.nextPosition??Math.max(result.position,...result.events.map(e=>e.endPosition)),
      scanned:result.scanned,matched:events.length,counts,partial:false});
  }
  const currentFile = files.find(f => f.name === file);
  const endValue = end ?? currentFile?.size.toString() ?? '';
  async function submit() {
    if (!active || busy || !currentFile) return;
    if (!range) return read(Number(pos),[]);
    if (!Number.isSafeInteger(Number(pos)) || Number(pos)<4 || !Number.isSafeInteger(Number(endValue))
      || Number(endValue)<=Number(pos) || Number(endValue)>Math.min(currentFile.size,0xffffffff)) {
      setError('请从有效事件位置开始。起点至少为 4，结束位置应大于起点，且不超过文件大小和 4294967295。');
      return;
    }
    if (!Number.isSafeInteger(Number(max)) || Number(max)<1 || Number(max)>BINLOG_SCAN_MAX_EVENTS) {
      setError('最多事件数应为 1 至 50000 之间的整数。');
      return;
    }
    setError('');
    try {
      await scan.run({file,position:Number(pos),endPosition:Number(endValue),maxEvents:Number(max),limit});
    } catch (err) { setError(message(err)); }
  }
  if (!check) return <div className="bl-state" role="status">
    <Loader2 className="animate-spin"/><b>正在检测 Binlog</b>
    <p>已匹配 MySQL 连接器，正在检查日志列表和事件读取权限。</p>
  </div>;
  if (!check.ok) return <div className="bl-state">
    <ShieldAlert/>
    <div role="alert"><b>{check.reason}</b><p>{check.hint}</p></div>
    <div className="cb-row">
      <Button variant="primary" disabled={busy} onClick={() => void loadFiles()}><RefreshCw/>重新检测</Button>
      {check.stage === 'capability'
        ? <Button onClick={() => policy ? policy.extensions() : useAppStore.getState().navigate('extensions')}>检查扩展</Button>
        : <Button onClick={() => useAppStore.getState().openConnectionModal(conn,plugin)}>编辑连接</Button>}
      {check.stage === 'connection' && <Button onClick={() => void connect(conn.id)}>重新连接</Button>}
      {check.stage === 'access' && <button className="ct-link" onClick={() => openTab({
        kind:'sql-query',connectionId:conn.id,dbType:'mysql',title:'SQL 查询',database:conn.database
      },false)}>打开 SQL 查询</button>}
    </div>
  </div>;
  const failure = error || (range && scan.report?.error);
  return <>
    <div className="bl-mode" role="group" aria-label="读取方式">
      <button aria-pressed={!range} disabled={busy} onClick={()=>setRange(false)}>逐页读取</button>
      <button aria-pressed={range} disabled={busy} onClick={()=>setRange(true)}>范围扫描</button>
      {target && <span className="break-all">仅显示已识别的 <b>{target.database}.{target.table}</b>，未知库表不计入匹配。
        <button className="ct-link" disabled={busy}
          onClick={() => useAppStore.getState().openBinlog(conn.id, tool.id)}>打开全部库表</button>
      </span>}
      <span>{range?'按事件起始位置统计，结束位置不包含在内。':focus?'核对位置 '+focus+' 的变更。读取后可查看事件详情。':'按文件位置查看原始事件。'}</span>
      {!failure && <span className="bl-verified" role="status" title="已验证 MySQL 连接、Binlog 能力、日志列表和事件读取权限">
        <ShieldCheck size={14}/>检测通过</span>}
    </div>
    <form className="cb-row bl-controls" onSubmit={e => {e.preventDefault();void submit();}}>
      <label className="bl-file">日志文件<select aria-label="日志文件" value={currentFile ? file : ''} disabled={busy || !files.length}
        onChange={e => {clear();setFile(e.target.value);setPos('4');setEnd(undefined);setFocus(undefined);}}>
        {!files.length && <option value="">暂无文件</option>}
        {files.map(f => <option key={f.name} value={f.name}>{f.name} · {f.size.toLocaleString()} B</option>)}
      </select></label>
      <Button type="button" title="刷新日志文件" disabled={busy} onClick={() => void loadFiles()}><RefreshCw/></Button>
      <label>起始位置<input aria-label="起始位置" inputMode="numeric" required pattern="[0-9]+" value={pos}
        onChange={e => {setPos(e.target.value);setFocus(undefined);clear();}} disabled={busy}/></label>
      {range && <>
        <label>结束位置（不含）<input aria-label="结束位置" inputMode="numeric" required pattern="[0-9]+"
          value={endValue} disabled={busy} onChange={e=>{setEnd(e.target.value);clear();}}/></label>
        <label className="bl-cap">最多事件数<input aria-label="最多事件数" inputMode="numeric" required pattern="[0-9]+"
          value={max} disabled={busy} onChange={e=>{setMax(e.target.value);clear();}}/></label>
      </>}
      <label>每页事件<select value={limit} onChange={e => {setLimit(Number(e.target.value));clear();}} disabled={busy}>
        {[50,100,200,500].map(n => <option key={n}>{n}</option>)}</select></label>
      <Button type="submit" variant="primary" disabled={!currentFile || busy || (!range && tooLong)}>
        {busy && <Loader2 className="animate-spin"/>}{range?'开始扫描':'读取事件'}</Button>
    </form>
    {!range && script && <section className="qs-analysis" aria-label="当前页脚本分析">
      <div className="cb-row">
        <label htmlFor={'qs-page-' + tab.id}>分析参数</label>
        <textarea id={'qs-page-' + tab.id} rows={1} placeholder="可选文本，请勿输入密码或密钥" aria-invalid={tooLong}
          readOnly={busy} value={text} spellCheck={false} onChange={e => {runner.forget();setText(e.target.value); setReport(undefined);}}/>
        {running ? <Button onClick={stop}>停止</Button>
          : result && <Button disabled={busy || tooLong} onClick={() => void read(result.position, prev)}>
            <RefreshCw/>重新分析当前页</Button>}
      </div>
      {tooLong && <p role="alert" className="qs-limit">分析参数不能超过 64 KiB。</p>}
      <p>读取或翻页时运行脚本，仅提供输入文本和当前页的事件元数据，不含 Info、SQL 正文或连接凭据。禁止访问网络和文件。</p>
      {result && <p>重新分析将按原位置读取整页。下方筛选仅影响事件列表。</p>}
      {report && <details open={!target}><summary>{target ? '整页脚本分析（含其他库表）' : '分析结果'} · {result?.events.length} 个事件</summary>
        <div className="qs-report"><TaskOutput key={report.taskSource} producer={tool.id} response={report} render={ScriptOutput}/></div></details>}
    </section>}
    {failure && <div className="ct-error bl-error-actions" role="alert"><span>{failure}</span>
      <button className="ct-link" disabled={busy} onClick={() => void loadFiles()}>刷新文件</button>
      {/断开|切换|连接已改变/.test(failure) && <button className="ct-link" disabled={busy} onClick={()=>void connect(conn.id)}>重新连接</button>}
      {/权限|REPLICATION/.test(failure) && <>
        <button className="ct-link" onClick={()=>useAppStore.getState().openConnectionModal(conn,plugin)}>核对账号</button>
        <button className="ct-link" onClick={()=>openTab({kind:'sql-query',connectionId:conn.id,dbType:'mysql',title:'SQL 查询',database:conn.database},false)}>打开 SQL 查询</button>
      </>}
    </div>}
    {range ? <BinlogRange scan={scan} position={Number(pos)} endPosition={Number(endValue)} file={file} target={target}
      connectionId={conn.id} toolId={tool.id} resume={position=>{setPos(String(position));setFocus(undefined);clear();}}/>
    : !result ? <div className="bl-state">
      {busy ? <><Loader2 className="animate-spin"/>{running ? '正在读取并分析当前页…' : '正在读取日志…'}</> : stopped
        ? <p role="status">已停止分析。本次结果已丢弃，连接保持不变。</p> : <>
        <FileClock/><b>只读查看 Binlog 事件</b>
        <p>选择日志文件并点击「读取事件」。位置 4 为文件开头，也可填写已知事件的起始位置。<br/>在线读取仅展示事件元数据。已有原始文件时，选择「本地行预览」核对行值。</p>
      </>}
    </div> : <>
      <div className="cb-row bl-search">
        <div className="cb-row"><Search size={15}/><input value={query} placeholder="筛选当前页的表、类型或内容" onChange={e=>{setQuery(e.target.value);select(undefined);}}/></div>
        <select aria-label="变更类型" value={operation} onChange={e => {setOperation(e.target.value);select(undefined);}}>
          <option value="">全部事件</option>
          {['INSERT','UPDATE','DELETE'].map(k => <option key={k}>{k}</option>)}
        </select>
        <span className="cb-fill"/>
        <Button disabled={!result.scanned} title="仅将当前页事件统计生成草稿，核对后再发送" onClick={handoff}><MessagesSquare/>交给 AI 分析</Button>
      </div>
      <div className="bl-results">
        <div className="bl-table">
          <table className="cbui-table">
            <thead><tr><th>起始位置</th><th>结束位置</th><th>事件</th><th>库表</th><th>Info</th></tr></thead>
            <tbody>{events.map((e,n) => <tr key={n} aria-selected={selected===e} onClick={() => select(e)}>
              <td><button onClick={() => select(e)}>{e.position}</button></td><td>{e.endPosition}</td>
              <td><span data-op={e.operation}>{e.operation ?? e.eventType}</span></td>
              <td>{subject(e) || '—'}</td><td>{e.info || '—'}</td>
            </tr>)}</tbody>
          </table>
          {!events.length && <div className="bl-state"><Braces/><b>本页没有匹配事件</b><p>尝试调整筛选条件、从文件开头读取或翻到下一页。</p></div>}
        </div>
        {selected && <aside>
          <div className="cb-row"><b>事件详情</b><span className="cb-fill"/><button onClick={() => select(undefined)} aria-label="关闭详情"><X size={16}/></button></div>
          <p>{selected.eventType} · Server ID {selected.serverId}</p>
          <p>{result.file}　{selected.position} → {selected.endPosition}</p>
          <p>{subject(selected)}</p><pre>{selected.info || '无 Info 文本'}</pre>
          <button className="ct-link" disabled={!selected.info} onClick={async () => {
            try {await navigator.clipboard.writeText(selected.info);notify({level:'success',title:'已复制事件内容'});}
            catch {notify({level:'warning',title:'请手动选中内容复制'});}
          }}><Copy size={14}/>复制 Info</button>
        </aside>}
      </div>
      <div className="cb-row bl-pager">
        已扫描 {result.scanned} 个事件 · 显示 {events.length} 个 · {result.duration} ms
        <span className="cb-fill"/>
        <Button disabled={!prev.length || tooLong} onClick={() => void read(prev[prev.length - 1],prev.slice(0,-1))}><ArrowLeft/>上一页</Button>
        <Button disabled={result.nextPosition===null || tooLong} onClick={() => void read(result.nextPosition!,[...prev,result.position])}>下一页<ArrowRight/></Button>
      </div>
      <div className="bl-foot">一个事件可能涉及多行。只显示可识别的库表，跨位置读取可能缺少表映射。Info 可能含敏感 SQL。</div>
    </>}
  </>;
}
