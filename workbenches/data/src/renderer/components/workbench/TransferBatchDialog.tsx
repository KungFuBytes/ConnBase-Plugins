import React, {useEffect, useRef, useState} from 'react';
import {
  transferBatchLimit, type IoProgress, type TransferBatchPreview, type TransferBatchRequest,
  type TransferRecoveryRef, type TransferReport, type TransferTable,
} from '@host/src/shared/types/transfer';
import { Alert, Button, Dialog, DialogBody, DialogFooter, Field, Input } from '@host/src/renderer/design-system/index';
import { getApi } from '@host/src/renderer/services/api';
import { useAppStore } from '@host/src/renderer/store/useAppStore';
import { TransferBatchAdd } from './TransferBatchAdd';
import { inspectMapping, type TransferDraft } from './TransferMappingPanel';
import {
  countsText, modes, referenceCheckNotice, TransferModeField, TransferReferences, TransferSamples,
  usePreviewExpiry, validCheck, validPreview, writeRows,
} from './TransferReview';

export const transferStatuses={committed:'已提交',failed:'失败',unknown:'提交结果未知',stopped:'已停止', 'not-run':'未执行'};
const stages={preview:'预检',write:'写入',commit:'提交',export:'导出'};

function validNames(names:string[]) {
  return Array.isArray(names) && new Set(names).size===names.length &&
    Array.from(names).every(name=>typeof name==='string' && name.length>0 && !name.includes('\0'));
}

function hasParents(table:TransferBatchPreview['tables'][number]) {
  return table.selfReference || table.dependsOn.length>0 || table.satisfiedParents.length>0 || table.externalParents.length>0;
}

// Each segment counts source rows, including matches that need no write.
function validateSegments({atomic,tables}:TransferBatchPreview) {
  const nonempty=tables.filter(t=>t.total>0).length;
  if (!atomic || !nonempty || !Number.isSafeInteger(atomic.segments) || atomic.segments<nonempty ||
      !Array.isArray(atomic.first) || atomic.first.length!==Math.min(atomic.segments,8)) throw Error();
  const remaining=new Map(tables.map(t=>[t.targetTable,t.total]));
  for (const {table,rows} of atomic.first) {
    const available=remaining.get(table);
    if (!available || !Number.isSafeInteger(rows) || rows<=0 || rows>available) throw Error();
    remaining.set(table,available-rows);
  }
  const hidden=atomic.segments-atomic.first.length;
  const rest=[...remaining.values()].filter(n=>n>0);
  if (hidden<rest.length || hidden>rest.reduce((n,r)=>n+r,0)) throw Error();
}

// Independent plans sort whole drafts by parent table. Atomic plans keep the
// original order for confirmation and carry a separate, possibly interleaved schedule.
function orderedReview(plan:TransferBatchPreview, drafts:TransferDraft[],atomic:boolean) {
  if (typeof plan.token!=='string' || !plan.token || !Array.isArray(plan.tables) ||
      plan.tables.length!==drafts.length || Object.hasOwn(plan,'atomic')!==atomic) throw Error();
  const targets=new Map(drafts.map(entry=>[entry.item.target.table,entry]));
  const seen=new Set<string>();
  const entries:TransferDraft[]=[];
  for (const [i,table] of plan.tables.entries()) {
    const entry=targets.get(table.targetTable);
    if (!entry || seen.has(table.targetTable) || (atomic && drafts[i]!==entry) || entry.item.source.table!==table.sourceTable ||
        !validPreview(table,entry.item) || (!table.total && (!atomic || entry.item.filter || table.verifiedReferences!==0)) ||
        !validNames(table.externalParents) ||
        !validNames(table.dependsOn) || !table.dependsOn.every(parent=>atomic ?
          parent!==table.targetTable && targets.has(parent):seen.has(parent)) ||
        !Object.hasOwn(table,'satisfiedParents') || !validNames(table.satisfiedParents) ||
        table.satisfiedParents.some(parent=>parent===table.targetTable || !targets.has(parent) || table.dependsOn.includes(parent)) ||
        (table.verifiedReferences>0 && !hasParents(table))) throw Error();
    seen.add(table.targetTable);
    entries.push(entry);
  }
  if (atomic) validateSegments(plan);
  return {token:plan.token,tables:plan.tables,entries,atomic:plan.atomic};
}

function AtomicSummary({report}:{report:TransferReport}) {
  const status=report.checks[0].status;
  if (status==='unknown') return <Alert tone="danger">整批提交结果未知。请重新连接并核对全部目标表，勿直接重试。</Alert>;
  if (status!=='committed') return <Alert tone="warning">
    整批未提交。{status==='stopped'?'操作已停止。':report.failure?
      '写入「'+report.checks[report.failure.index].targetTable+'」失败。'+report.failure.message:
      '请核对数据变化、约束和连接状态。'}再次执行前请重新预检全部表。
  </Alert>;
  const rows=report.checks.reduce((n,t)=>n+t.expectedRows,0);
  return <Alert tone="success">整批已提交。已核对 {report.checks.length} 张表，写入 {rows} 行。</Alert>;
}

export function TransferReportExport({token}:{token:string}) {
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState('');
  async function save() {
    setBusy(true);
    setMessage('');
    try {
      if (await getApi().io.exportTransferReport(token)) setMessage('已导出校验记录。');
    } catch { setMessage('校验记录已失效或导出失败，请核对保存位置。'); }
    finally { setBusy(false); }
  }
  return <>
    {message && <span className="text-xs break-all" role="status">{message}</span>}
    <Button busy={busy} title="JSON 含表名、策略、范围类别、行数、状态和完成时间，不含行值" onClick={save}>导出校验记录</Button>
  </>;
}

function Checks({report}:{report:TransferReport}) {
  return <div className="space-y-2">
    <div className="overflow-auto">
      <table className="cbui-table" aria-label="传输结果">
        <thead><tr><th>源表 → 目标表</th><th>策略与预检行数</th><th>状态</th><th data-type="number">校验通过 / 预计写入</th></tr></thead>
        <tbody>{report.checks.map(c=><tr key={c.targetTable}>
          <td className="break-all">{c.sourceTable} → {c.targetTable}</td>
          <td><strong>{modes[c.mode]}</strong><p className="whitespace-nowrap">{countsText(c.counts)}</p></td>
          <td className="whitespace-nowrap">{c.status==='committed' && !c.expectedRows?'已复核，未写入':
            report.atomic && c.status==='failed'?'未提交':transferStatuses[c.status]}</td>
          <td data-type="number">{c.verifiedRows ?? '—'} / {c.expectedRows}</td>
        </tr>)}</tbody>
      </table>
    </div>
    <div className="cbui-row">
      <span className="mr-auto text-xs">{new Date(report.completedAt).toLocaleString('zh-CN')}</span>
      <TransferReportExport token={report.reportToken}/>
    </div>
  </div>;
}

interface Props {
  initial:TransferDraft[];
  recovery?:TransferRecoveryRef;
  deployment?:{reportToken:string;onApplied:()=>void;cycles?:string[][]};
  sourcePath:string;
  targetPath:string;
  production:boolean;
  stale:boolean;
  onBack?:()=>void;
  onClose:()=>void;
}

export function TransferBatchDialog({initial,deployment,recovery,sourcePath,targetPath,production,stale,onBack,onClose}:Props) {
  const [draftEntries,setEntries]=useState(initial);
  const [omitted,setOmitted]=useState(new Set<string>());
  const [review,setReview]=useState<ReturnType<typeof orderedReview>>();
  const entries=review?.entries ?? draftEntries;
  const items=entries.map(entry=>entry.item);
  const [report,setReport]=useState<TransferReport>();
  const [history,setHistory]=useState<TransferReport[]>([]);
  const [manualAtomic,setAtomic]=useState(false);
  const cycles=deployment?.cycles??[];
  const linked=cycles.some(group=>group.some(name=>!omitted.has(name)));
  const atomic=linked || manualAtomic;
  const [acknowledged,setAcknowledged]=useState(false);
  const [persist,setPersist]=useState(false);
  const [confirmed,setConfirmed]=useState<string[]>([]);
  const [progress,setProgress]=useState<IoProgress>();
  const [stopping,setStopping]=useState(false);
  const [error,setError]=useState('');
  const [uncertain,setUncertain]=useState(false);
  const [draft,setDraft]=useState(false);
  const active=useRef('');
  const notified=useRef(false);
  const summary=useRef<HTMLDivElement>(null);
  const tabs=useAppStore(s=>s.tabs);
  const refresh=useAppStore(s=>s.refreshSchema);
  const dirty=(item:TransferTable)=>tabs.some(tab=>tab.kind==='sql-table' && tab.dirty &&
    tab.connectionId===item.connectionId && tab.database===item.database && tab.table===item.table && tab.schema===item.schema);
  const resume=history.length ? history.at(-1)?.recovery : recovery;
  const editable=!recovery && !review && !report && !history.length && !uncertain;
  const canSave=!atomic && !recovery && !deployment && !report && !history.length && !uncertain && items.length>=2;
  const wholeTables=items.every(item=>!item.filter);
  // A retry can only narrow the last approved plan. Never reselect entries from the original receipt.
  const included=items.map((item,i)=>report ? report.checks[i].status==='not-run' :
    !deployment || !editable || !omitted.has(item.target.table));
  const selected=entries.filter((_,i)=>included[i]);
  const pendingDraft=selected.some(({item})=>dirty(item.source) || dirty(item.target));
  const issues=entries.map(({item,columns,targets},i)=>{
    if (!included[i]) return;
    if (deployment && (item.mode!=='append' || Object.hasOwn(item,'filter') || columns.length!==targets.length ||
        item.mapping.some((m,j)=>m.source!==columns[j]?.name || m.target!==m.source))) {
      return '新表的同名字段映射或写入范围不完整。';
    }
    return inspectMapping(item.mode,columns,targets,item.mapping.map(m=>m.target)).issue;
  });
  const ready=!stale && !pendingDraft && !progress && !uncertain && !draft && !issues.some(Boolean) &&
    selected.length>=(atomic || (editable && !deployment) ? 2 : 1) && selected.length<=transferBatchLimit;
  const writes=review?.tables.reduce((n,t)=>n+writeRows(t.counts),0) ?? 0;
  const orderedByParents=review?.tables.some(t=>t.dependsOn.length>0);
  const appendOnly=items.every(item=>item.mode==='append');
  const pending=report?.checks.filter(c=>c.status==='not-run') ?? [];
  const activeIndex=progress?.tableIndex ?? 0;
  const activeTable=selected[activeIndex]?.item.target.table;
  const complete=(!atomic || acknowledged) && items.every((item,i)=>confirmed[i]===item.target.table);
  const finish=()=>{
    if (active.current) return;
    if (report || history.length || uncertain) void refresh(initial[0].item.target.connectionId);
    onClose();
  };
  function markApplied() {
    if (!deployment || notified.current) return;
    notified.current=true;
    deployment.onApplied();
  }
  useEffect(()=>{summary.current?.focus();},[review,report,error]);
  function resetReview() {
    setReview(undefined);
    setConfirmed([]);
    setAcknowledged(false);
    setError('');
  }
  usePreviewExpiry(review?.token,()=>{
    if (active.current) return;
    resetReview();
    setError(history.length && !resume?'本次重试预览已失效，请回查记录后重新选择未执行表。':'预览已失效，请重新预检。');
  });
  useEffect(()=>{
    const io=getApi().io;
    const unsubscribe=io.onProgress(event=>{if (active.current===event.requestId) setProgress(event);});
    return ()=>{
      unsubscribe();
      const id=active.current;
      active.current='';
      if (id) void io.cancelJob(id).catch(()=>{});
    };
  },[]);

  async function submit() {
    if (active.current || !ready || (review && !complete)) return;
    const requestId=crypto.randomUUID();
    const transaction=atomic?{atomic:true as const}:{};
    const request:TransferBatchRequest=review ? {action:'apply',token:review.token,confirmTables:confirmed,requestId,...transaction,
          ...(canSave && wholeTables && persist ? {persist:true as const} : {})}
      : report ? {action:'retry',reportToken:report.reportToken,requestId}
      : resume ? {action:'resume',id:resume.id,revision:resume.revision,requestId}
      : deployment ? {action:'preview-created',requestId,reportToken:deployment.reportToken,...transaction,
          items:selected.map(({item})=>({source:item.source,target:item.target,mode:item.mode,mapping:item.mapping}))}
      : {action:'preview',items,requestId,...transaction};
    active.current=requestId;
    setProgress({requestId,phase:review?'write':'preview',rows:0});
    setError('');
    try {
      const next=await getApi().io.transferBatch(request);
      if (active.current!==requestId) return;
      if (next.kind==='error') {
        resetReview();
        const unknown = review && next.beforeWrite!==true && next.message!=='预览或记录已失效，请重新核对。';
        if (unknown) {setEntries(entries);setUncertain(true);markApplied();}
        setError(unknown ? '批次未获完整确认，请先回查目标表，勿重复提交。' + next.message : next.message);
        return;
      }
      if (next.kind==='preview' && !review) {
        const ordered=orderedReview(next.preview,selected,atomic);
        if (report) {
          setHistory([...history,report]);
          setEntries(selected);
          setReport(undefined);
        }
        setReview(ordered);
      } else if (next.kind==='report' && review) {
        const {reportToken,checks,failure}=next.report;
        if (!reportToken || !Array.isArray(checks) || checks.length!==items.length ||
            (failure!==undefined && (!atomic || !failure || !Number.isInteger(failure.index) ||
              checks[failure.index]?.status!=='failed' || typeof failure.message!=='string' || !failure.message)) ||
            (atomic ? next.report.atomic!==true || Object.hasOwn(next.report,'recovery') : Object.hasOwn(next.report,'atomic')) ||
            items.some((item,i)=>checks[i].targetTable!==item.target.table || checks[i].sourceTable!==item.source.table ||
              !validCheck(checks[i],review.tables[i],item) ||
              (atomic ? checks[i].status==='not-run' || checks[i].status!==checks[0].status :
                i>0 && checks[i-1].status!=='committed' && checks[i].status!=='not-run'))) throw Error();
        setEntries(entries);
        setReport(next.report);
        setReview(undefined);
        markApplied();
      } else throw Error('传输状态无法确认，请回查目标表。');
      setConfirmed([]);
      setAcknowledged(false);
    } catch {
      if (active.current!==requestId) return;
      setError(review?'未收到完整的提交记录，请先回查目标表，勿直接重试。':'预检表清单、外键核对结果、策略或样本不完整，请重新核对。');
      if (review) {setEntries(entries);setReview(undefined);setConfirmed([]);setUncertain(true);markApplied();}
    } finally {
      if (active.current===requestId) {active.current='';setProgress(undefined);setStopping(false);}
    }
  }
  async function stop() {
    if (!active.current || stopping) return;
    setStopping(true);
    try { await getApi().io.cancelJob(active.current); }
    catch { setStopping(false);setError('停止请求未送达，请等待执行结果。'); }
  }

  return <Dialog open title={deployment?'新表数据传输':recovery?'续做多表传输':'多表传输'} width={800} onClose={finish} initialFocusRef={summary}>
    <DialogBody>
      <div className="space-y-3 text-[13px]">
        <div className="space-y-1 break-all" tabIndex={-1} ref={summary}>
          <p>来源　{sourcePath}</p>
          <p>目标　{targetPath}</p>
          {editable && <label className="cbui-row">
            <input type="checkbox" checked={atomic} disabled={linked || !!progress || stale || (!atomic && selected.length<2)}
              onChange={e=>{setAtomic(e.target.checked);setPersist(false);resetReview();}}/>
            整批事务
          </label>}
          <p className="text-xs text-[var(--cb-secondary)]">
            {deployment && '仅向本次新建的表按同名字段整表严格追加。'}
            {linked && '循环外键组须整组选择并使用整批事务。'}
            {atomic ? '整批事务 · 在目标库一次提交全部表。失败整批回滚，不保存续做记录。' :
              '同一对库和 Schema，每表按选定策略独立提交。失败即停，已提交的表保留。'}
          </p>
          {editable && atomic && selected.length<2 && <p>整批事务至少需要两张表。请增加表或取消勾选「整批事务」。</p>}
        </div>
        {history.map((previous,i)=><details key={previous.reportToken}>
          <summary>第 {i+1} 次传输记录</summary><Checks report={previous}/>
        </details>)}
        {report ? <>
          {report.atomic ? <AtomicSummary report={report}/> : report.checks.every(c=>c.status==='committed') ? <Alert tone="success">
            {report.checks.some(c=>c.expectedRows)?'本次各表已完成校验，写入 '+report.checks.reduce((sum,c)=>sum+c.expectedRows,0)+' 行。':'本次各表已复核，未写入。'}
          </Alert> :
            <Alert tone="warning">已停止后续传输。请回查失败或提交结果未知的目标表，核对主键、约束、触发器和源数据变化。仅未执行项可重新预检。</Alert>}
          <Checks report={report}/>
          {report.recovery && <p className="text-xs">续做记录已加密保存在本机。重启后可从「执行历史」打开「恢复多表传输」。</p>}
        </> : <>
          {resume && <p>仅处理记录中明确未执行的表。将重新读取数据并核对外键，沿用原字段映射和写入策略。</p>}
          {canSave && (wholeTables ? <div className="space-y-1">
            <label className="cbui-row">
              <input type="checkbox" checked={persist} disabled={!!progress || stale}
                onChange={e=>{setPersist(e.target.checked);setConfirmed([]);}}/>
              在本机加密保存续做记录
            </label>
            <p className="text-xs text-[var(--cb-secondary)]">仅限整表。中断后从「执行历史」重新预检未执行的表。最多保存 20 份，删除相关连接会清除记录。</p>
          </div> : <p className="text-xs text-[var(--cb-secondary)]">批次包含筛选条件，不能保存整表续做记录。</p>)}
          <Alert tone={review && production?'danger':'warning'}>
            <div className="space-y-1">
              <p>{production && '生产环境 · '}{atomic?'整批最多 10 万条源记录、100 万个映射值和 32 MiB 映射数据。':'每表最多 10 万条源记录。'}
                预检会核对主键和所需的父键。类型转换、排序规则和唯一约束仍可能引发冲突。</p>
              {atomic && production && <p>请逐表确认生产操作，全部批准后才会写入。</p>}
              {review && <p>{writes?'预计写入 '+writes+' 行。':'无需写入，仅复核并生成报告。'}样本按源表读取顺序显示，含实际行值，请逐表核对。</p>}
            </div>
          </Alert>
          {deployment && editable && <p>已选 {selected.length} / {items.length} 张表。{atomic
            ? '来源为空的表仍会核对，不写入数据。'
            : '取消勾选空表前，请先核对外键依赖。'}</p>}
          {review && <div className="space-y-1">
            {review.atomic ? <>
              <strong>执行顺序 · 共 {review.atomic.segments} 段{review.atomic.segments>8 && '，仅显示前 8 段'}</strong>
              <p className="break-all tabular-nums">{review.atomic.first.map(part=>part.table+'（'+part.rows+' 行）').join(' → ')}</p>
              <p className="text-xs text-[var(--cb-secondary)]">各段按外键依赖处理，行数包含跳过和相同的记录。下方按添加顺序核对表名。</p>
            </> : <strong>执行顺序{orderedByParents && ' · 先处理本次写入依赖的父表'}</strong>}
            {review.tables.some(t=>t.satisfiedParents.length>0) &&
              <p className="text-xs text-[var(--cb-secondary)]">无需等待的父表仍会传输。本次写入没有非空引用，或目标库已存在所需父键。</p>}
            {review.tables.some(hasParents) &&
              <p className="text-xs text-[var(--cb-secondary)]">{referenceCheckNotice}</p>}
          </div>}
          {items.map((item,i)=>{
            const table=review?.tables[i];
            return <div key={item.target.table} className="space-y-2 border-b border-[var(--cb-border)] pb-3">
              <div className="flex items-center gap-2">
                {deployment && editable && <input type="checkbox" aria-label={'传输目标表 '+item.target.table}
                  disabled={!!progress || stale} checked={included[i]} onChange={e=>{
                    const next=new Set(omitted);
                    const members=cycles.find(group=>group.includes(item.target.table))??[item.target.table];
                    for (const name of members) {
                      if (e.target.checked) next.delete(name); else next.add(name);
                    }
                    setOmitted(next);setError('');
                  }}/>}
                <strong className="min-w-0 flex-1 break-all">{i+1}. {item.source.table} → {item.target.table}</strong>
                <span>{item.filter?'匹配行':'整表'}{table && ' · '+table.total+' 行'}</span>
                {table?.total===0 && <span>来源为空，仅核对结构和依赖</span>}
                {editable && !deployment && i>0 && <Button size="sm" disabled={!!progress} onClick={()=>{
                  setEntries(entries.filter((_,index)=>index!==i));setError('');setPersist(false);
                }}>移除</Button>}
              </div>
              {deployment && editable && cycles.some(group=>group.includes(item.target.table)) &&
                <p className="text-xs break-all">循环外键组　{cycles.find(group=>group.includes(item.target.table))?.join('、')}</p>}
              {table && table.dependsOn.length>0 &&
                <p className="text-xs break-all">{atomic?'关联的批内父表':'需先处理的批内父表'}　{table.dependsOn.join('、')}</p>}
              {table && table.satisfiedParents.length>0 &&
                <p className="text-xs break-all">无需等待的批内父表　{table.satisfiedParents.join('、')}</p>}
              {table && table.externalParents.length>0 && <Alert tone="warning">
                <div className="min-w-0 space-y-1">
                  <p className="break-all">批外父表　{table.externalParents.join('、')}</p>
                  <p>批外父表仅供核对，本次不会写入。</p>
                </div>
              </Alert>}
              {table && hasParents(table) && <TransferReferences plan={table}/>}
              <TransferModeField label={'第 '+(i+1)+' 张表写入策略'} value={item.mode}
                disabled={!!recovery || !!deployment || !!progress || stale || uncertain || !!history.length}
                onChange={mode=>{
                  resetReview();
                  setPersist(false);
                  setEntries(draftEntries.map(entry=>entry.item===item?{...entry,item:{...item,mode}}:entry));
                }}/>
              {issues[i] && <Alert tone="warning">{issues[i]}{deployment?'请取消勾选此表，核对依赖后再预检。':
                i?'请移除此表后重新添加。':'请返回单表调整映射。'}</Alert>}
              {table && <p className="text-xs tabular-nums">{countsText(table.counts)} · 预计写入 {writeRows(table.counts)} 行</p>}
              {item.filter && <pre className="cbui-code max-h-24 overflow-auto">WHERE {item.filter.whereClause}</pre>}
              <details key={review?.token ?? 'mapping'}>
                <summary>字段映射{!!table?.total && '与预览样本'}</summary>
                {table?.total ? <TransferSamples plan={table} columns={entries[i].columns} mapping={item.mapping} label={'第 '+(i+1)+' 张表预览记录'}/> :
                  <div className="text-xs break-all">{item.mapping.map(m=><p key={m.source}>{m.source} → {m.target ?? '跳过'}</p>)}</div>}
              </details>
              {review && (production || atomic) && <Field label={'确认第 '+(i+1)+' 张目标表名'}>
                <Input mono autoComplete="off" disabled={!!progress} value={confirmed[i] ?? ''} onChange={event=>{
                  const next=[...confirmed];next[i]=event.target.value;setConfirmed(next);
                }}/>
              </Field>}
            </div>;
          })}
          {editable && !deployment && items.length<transferBatchLimit && <TransferBatchAdd items={items} disabled={!!progress || stale}
            onDraft={setDraft} onAdd={entry=>{setEntries([...entries,entry]);setDraft(false);setError('');setPersist(false);}}/>}
          {review && atomic && <label className="cbui-row">
            <input type="checkbox" checked={acknowledged} disabled={!!progress}
              onChange={e=>setAcknowledged(e.target.checked)}/>
            确认整批提交
          </label>}
          {review && !production && !atomic && <label className="cbui-row">
            <input type="checkbox" checked={complete} disabled={!!progress}
              onChange={e=>setConfirmed(e.target.checked ? items.map(item=>item.target.table) : [])}/>
            {writes?'确认逐表独立提交':'确认逐表复核'}
          </label>}
        </>}
        {stale && <Alert tone="danger">连接或表已变化，请关闭并刷新后重新选择。</Alert>}
        {pendingDraft && <Alert tone="danger">请先处理源表或目标表中的未提交编辑。</Alert>}
        {error && <Alert tone="danger">{error}</Alert>}
      </div>
    </DialogBody>
    <DialogFooter>
      {progress ? <>
        <span role="status" className="mr-auto min-w-0 text-xs">
          {atomic && progress.phase==='commit' ? '正在提交整批事务，请等待结果。' : <>
            第 {activeIndex+1} 张 · {stages[progress.phase]} · 已处理 {progress.rows} 行
            <span className="block max-w-48 truncate" title={activeTable}>{activeTable}</span>
          </>}
        </span>
        {(!atomic || progress.phase!=='commit') &&
          <Button busy={stopping} onClick={stop}>{progress.phase==='commit'?'本表提交后停止':'停止批次'}</Button>}
      </> : <>
        <Button onClick={finish}>{deployment?'返回部署结果':'关闭批次'}</Button>
        {editable && !deployment && onBack && <Button onClick={onBack}>返回单表</Button>}
        {review && !history.length && !recovery && <Button onClick={resetReview}>调整批次</Button>}
        {review && resume && <Button onClick={resetReview}>返回核对</Button>}
        {review ? <Button variant={production?'danger':'primary'} disabled={!ready || !complete} onClick={submit}>
          {atomic?'确认整批提交 '+items.length+' 张表':writes?'确认'+(appendOnly?'追加':'写入')+' '+items.length+' 张表':'复核并生成报告'}
        </Button> : report ? pending.length>0 &&
          <Button variant="primary" disabled={!ready} onClick={submit}>重新预检 {pending.length} 张未执行表</Button> :
          resume && !uncertain ? <Button variant="primary" disabled={!ready} onClick={submit}>重新预检 {selected.length} 张未执行表</Button> :
          editable && <Button variant="primary" disabled={!ready} onClick={submit}>预检批次</Button>}
      </>}
    </DialogFooter>
  </Dialog>;
}
