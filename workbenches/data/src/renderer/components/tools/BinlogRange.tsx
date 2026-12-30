import { Button } from '@host/src/renderer/design-system/index';
import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, Download, FileClock, Loader2, Search, MessagesSquare, Square } from 'lucide-react';
import type { BinlogReport, BinlogScanProgress, BinlogScanRequest } from '@host/src/shared/types/binlog';
import type { ConnectionConfig } from '@host/src/shared/types/connection';
import type { LocalTool } from '@host/src/shared/types/localTools';
import { getApi } from '@host/src/renderer/services/api';
import { useAppStore } from '@host/src/renderer/store/useAppStore';
import './binlogRange.css';
import { tableReport, type BinlogTable } from '@host/src/renderer/components/tools/binlogScope';

const statusText = {
  complete:'扫描完成', limit:'达到扫描上限', cancelled:'已取消', error:'扫描中断', expired:'日志已变化',
};

export function useBinlogScan(conn:ConnectionConfig, tool:LocalTool, active:boolean) {
  const [report,setReport] = useState<BinlogReport>();
  const [progress,setProgress] = useState<BinlogScanProgress>();
  const [cancelling,setCancelling] = useState(false);
  const job = useRef<string|undefined>(undefined);
  const record = useAppStore(s=>s.recordHistory);
  const busy = Boolean(progress);
  function cancel() {
    if (!job.current || cancelling) return;
    setCancelling(true);
    void getApi().tools.cancelBinlogScan(job.current).catch(()=>setCancelling(false));
  }
  useEffect(()=>{
    const off = getApi().tools.onBinlogProgress(value=>{
      if (value.requestId === job.current) setProgress(value);
    });
    return ()=>{
      off();
      if (job.current) void getApi().tools.cancelBinlogScan(job.current).catch(()=>{});
      job.current = undefined;
    };
  },[]);
  useEffect(()=>{ if (!active && busy) cancel(); },[active,busy]);

  async function run(options:Omit<BinlogScanRequest,'connectionId'|'requestId'>) {
    if (job.current || !active) return;
    const requestId = crypto.randomUUID();
    const {file, position, endPosition, maxEvents} = options;
    const start = performance.now();
    job.current = requestId;
    setReport(undefined);
    setProgress({requestId,scanned:0,matched:0,coveredUntil:position});
    setCancelling(false);
    const entry = {
      connectionId:conn.id, connectionName:conn.name, dbType:conn.type,
      statement:tool.name+' · '+file+' ['+position+', '+endPosition+')',
      binlog:{file,position,endPosition,maxEvents,toolId:tool.id},
    };
    try {
      const result = await getApi().tools.scanBinlog({...options,connectionId:conn.id,requestId},
        {id:tool.id,version:tool.version});
      if (requestId !== job.current) return;
      setReport(result);
      const complete = result.status==='complete';
      void record({...entry,statement:entry.statement+' · '+statusText[result.status],
        status:complete?'success':result.status==='cancelled'?'cancelled':'error',rowCount:result.scanned,durationMs:Math.round(performance.now()-start)});
    } catch(error) {
      if (requestId !== job.current) return;
      void record({...entry,status:'error',durationMs:Math.round(performance.now()-start)});
      throw error;
    } finally {
      if (requestId === job.current) {
        job.current = undefined;
        setCancelling(false);
        setProgress(undefined);
      }
    }
  }
  return {report,progress,cancelling,busy,run,cancel,clear:()=>setReport(undefined)};
}

type Props = {
  target?: BinlogTable;
  scan:ReturnType<typeof useBinlogScan>;
  position:number; endPosition:number; file:string; connectionId:string; toolId:string;
  resume:(position:number)=>void;
};

export function BinlogRange({scan,position,endPosition,file,connectionId,toolId,resume,target}:Props) {
  const {report,progress,cancelling,cancel} = scan;
  if (progress) {
    const ratio = (progress.coveredUntil-position)/(endPosition-position);
    return <section className="bl-state bl-progress" aria-label="扫描进度">
      <Loader2 className="animate-spin"/>
      <b>{cancelling?'正在取消，等待本页结束…':'正在扫描 · '+Math.floor(100*ratio)+'%'}</b>
      <progress value={ratio} max={1} aria-label="按日志位置计算的进度"/>
      <p role="status">已扫描 {progress.scanned} 个事件，覆盖 [{position}, {progress.coveredUntil})</p>
      <Button disabled={cancelling} onClick={cancel}><Square/>取消扫描</Button>
    </section>;
  }
  if (!report) return <section className="bl-state">
    <FileClock/><b>按库表汇总变更事件</b>
    <p>只统计起始位置落在所选范围内的事件。结束位置不包含在内。<br/>
      可选文件开头 4 或已知事件起点。结束位置默认取列表中的文件大小。<br/>
      由桌面端汇总，不执行分析脚本。一个事件可以对应多行。</p>
  </section>;
  return <Report report={tableReport(report,target)} file={file} connectionId={connectionId}
    toolId={toolId} resume={resume} target={target}/>;
}

const pageSize = 50;
function Report({report,file,connectionId,toolId,resume,target}:Pick<Props,'file'|'connectionId'|'toolId'|'resume'|'target'> & {report:BinlogReport}) {
  const [page,setPage] = useState(0);
  const [query,setQuery] = useState('');
  const [saving,setSaving] = useState(false);
  const open = useAppStore(s=>s.openBinlog);
  const ask = useAppStore(s=>s.openBinlogAnalysis);
  const notify = useAppStore(s=>s.pushToast);
  const {position,endPosition,coveredUntil,scanned,matched,counts,groups,status} = report;
  const partial = status!=='complete';
  const confirmed = groups.reduce((sum,g) => sum + g.confirmedEvents, 0);
  const pending = groups.reduce((sum,g) => sum + g.pendingEvents, 0);
  const pendingFrom = groups.find(g => g.pendingEvents)?.pendingFrom;
  const unknown = counts.INSERT + counts.UPDATE + counts.DELETE - confirmed - pending;
  const search = query.trim().toLowerCase();
  const filtered = search ? groups.filter(group=>
    [group.database??'未知',group.table??'未知',group.operation].join('.').toLowerCase().includes(search)) : groups;
  const visible = filtered.slice(page*pageSize,(page+1)*pageSize);
  async function save() {
    setSaving(true);
    try {
      if (await getApi().tools.exportBinlogReport(report)) notify({level:'success',title:'脱敏摘要已导出'});
    } catch {
      notify({level:'error',title:'摘要导出失败',detail:'请检查文件格式及保存目录的写入权限。'});
    } finally {setSaving(false);}
  }
  return <>
    <div className={'bl-coverage'+(partial?' bl-partial':'')} role="status">
      <div className="cb-row">
        <b>{statusText[status]}{partial?' · 部分结果':''}</b>
        <span>已覆盖 [{position}, {coveredUntil})</span>
        {partial && <span>未覆盖 [{coveredUntil}, {endPosition})</span>}
        {(status==='cancelled' || status==='limit') && coveredUntil>position &&
          <button className="ct-link" onClick={()=>resume(coveredUntil)}>从 {coveredUntil} 开始下一段</button>}
      </div>
      <span>扫描 {scanned} 个事件，匹配 {matched} 个。识别到 INSERT {counts.INSERT}、UPDATE {counts.UPDATE}、DELETE {counts.DELETE}。</span>
      {!!(confirmed || pending || unknown) && <div>
        变更事件中，已见完整 BEGIN 至 XID {confirmed} 个，边界未知 {unknown} 个。
        {pending > 0 && <span className="text-[var(--cb-warning)]">起点 {pendingFrom} 的事务有 {pending} 个事件未见完整提交标志，请从该起点扩大范围核对。</span>}
      </div>}
    </div>
    <div className="cb-row bl-search bl-group-actions">
      <div className="cb-row"><Search size={15}/><input placeholder="查找库、表或操作" value={query}
        aria-label="查找汇总结果" onChange={e=>{setQuery(e.target.value);setPage(0);}}/></div>
      <span className="cb-fill"/>
      <Button disabled={!scanned || saving} onClick={()=>void save()}
        title="导出已覆盖范围的统计和位置。隐藏连接名、文件名、库表名、SQL 和行值。"><Download/>导出脱敏摘要</Button>
      <Button disabled={!scanned} title="仅预览已覆盖范围的统计，核对后再发送"
        onClick={()=>ask({connectionId,toolId,file,position,endPosition:coveredUntil,scope:'range',scanned,matched,counts,partial})}>
        <MessagesSquare/>交给 AI 分析</Button>
    </div>
    <div className="bl-results">
      <div className="bl-table bl-groups">
        <table aria-label="变更事件汇总">
          <thead><tr><th>库名</th><th>表名</th><th>操作</th><th>事件数</th><th>首次位置</th><th>末次位置</th><th>核对</th></tr></thead>
          <tbody>{visible.map((group,i)=><tr key={i}>
            <td title={group.database}>{group.database??'未知'}</td>
            <td title={group.table}>{group.table??'未知'}</td>
            <td><span data-op={group.operation}>{group.operation}</span></td>
            <td>{group.count}</td><td>{group.firstPosition}</td><td>{group.lastPosition}</td>
            <td><button className="ct-link" title={'从位置 '+group.sourcePosition+' 查看首个事件'}
              onClick={()=>open(connectionId,toolId,{file,position:group.sourcePosition,focusPosition:group.firstPosition,toolId},target)}>
              查看首条<ArrowRight size={13}/></button></td>
          </tr>)}</tbody>
        </table>
        {!visible.length && <div className="bl-state">
          {groups.length?'没有匹配的汇总项，请调整搜索条件。':'已覆盖范围内未识别到符合条件的变更事件。'}
        </div>}
      </div>
    </div>
    <div className="cb-row bl-pager">
      {filtered.length} 组 · 查找仅影响显示，导出与 AI 统计使用{target ? '已覆盖范围内本表的匹配事件' : '全部已覆盖事件'}
      <span className="cb-fill"/>
      {filtered.length>pageSize && <>
        <Button disabled={!page} onClick={()=>setPage(page-1)}><ArrowLeft/>上一页</Button>
        {page+1} / {Math.ceil(filtered.length/pageSize)}
        <Button disabled={(page+1)*pageSize>=filtered.length} onClick={()=>setPage(page+1)}>下一页<ArrowRight/></Button>
      </>}
    </div>
    <div className="bl-foot">统计单位是事件。缺少表映射时显示未知。导出时使用对象别名，仅保留统计、操作及位置。</div>
  </>;
}
