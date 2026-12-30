import { isProduction } from '@host/src/shared/utils/production';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { DatabaseZap, RefreshCw } from 'lucide-react';
import type { ActiveConnectionState, ConnectionConfig } from '@host/src/shared/types/connection';
import type { ColumnMeta } from '@host/src/shared/types/database';
import type { IoProgress, TransferCounts, TransferMapping, TransferMode, TransferResult, TransferTable } from '@host/src/shared/types/transfer';
import type { ExportFilter } from '@host/src/shared/types/workspace';
import { formatError } from '@host/src/shared/utils/formatters';
import { Alert, Button, Dialog, DialogBody, DialogFooter, Field, Input, Select } from '@host/src/renderer/design-system/index';
import { getApi } from '@host/src/renderer/services/api';
import { useAppStore } from '@host/src/renderer/store/useAppStore';
import { erCatalog } from './erDiagram';
import { pasteCatalog } from './pasteCatalog';
import { inspectMapping, matchingFields, TransferMappingPanel, type Choices } from './TransferMappingPanel';
import { TransferBatchDialog, TransferReportExport } from './TransferBatchDialog';
import { ReplaceTableDialog, type ReplaceTarget } from './ReplaceTableDialog';
import {
  countsText, modes, referenceCheckNotice, TransferModeField, TransferReferences, TransferSamples,
  usePreviewExpiry, validPreview, writeRows,
} from './TransferReview';

interface Props {
  source: TransferTable;
  revision?: string;
  columns: ColumnMeta[];
  matching?: ExportFilter;
  remembered?: TransferMapping[];
  onRemember?: (mapping: TransferMapping[]) => void;
  paste?: { target: TransferTable; stale: boolean; onCreate?: (target: TransferTable) => void };
  onClose: () => void;
}

export const transferEngine = (type: string) => ['mysql', 'postgresql', 'sqlite'].includes(type);
const emptyTarget: TransferTable = { connectionId: '', database: '', table: '' };
const environment = { local: '本地', dev: '开发', staging: '预发布', prod: '生产' };
const path = (c: ConnectionConfig | undefined, t: TransferTable) =>
  [c && environment[c.env], c?.name, c?.type, t.database, t.schema, t.table].filter(Boolean).join(' / ');
const phaseLabel = { preview: '核对中', write: '写入中', commit: '提交中', export: '导出中' };

export function TransferDialog({ source, revision, columns, matching, remembered, onRemember, paste, onClose }: Props) {
  const connections = useAppStore(s => s.connections);
  const sessions = useAppStore(s => s.statuses);
  const trees = useAppStore(s => s.sqlTrees);
  const refresh = useAppStore(s => s.refreshSchema);
  const sourceConnection = connections.find(c => c.id === source.connectionId);
  const sourceSession = useRef(sessions[source.connectionId]);
  const options = connections.filter(c => c.id !== source.connectionId && transferEngine(c.type) &&
    sessions[c.id]?.status === 'connected' && !c.readOnly);
  const [target, setTarget] = useState(paste?.target ?? emptyTarget);
  const { connectionId, database, schema, table } = target;
  const connection = options.find(c => c.id === connectionId);
  const tree = trees[connectionId];
  const refreshing = useAppStore(s => s.loadingSchemas[connectionId]);
  const pasting = !!paste;
  const catalog = useMemo(() => {
    if (pasting) return pasteCatalog(tree, target, connection?.type, source.table);
    try {
      const entries = tree && database ? erCatalog(tree, database) : [];
      const schemas = [...new Set(entries.map(t => t.schema).filter((s): s is string => !!s))];
      return { schemas, tables: entries.filter(t => t.schema === schema).map(t => t.table), error: '', occupied: false };
    } catch (err) { return { schemas: [], tables: [], error: formatError(err), occupied: false }; }
  }, [pasting, tree, target, database, schema, connection?.type, source.table]);
  const { schemas, tables } = catalog;
  const selected = tables.includes(table);
  const chooseSchema = paste && connection?.type === 'postgresql' && !paste.target.schema;
  const production = isProduction(connection,database);
  const [scope, setScope] = useState(matching ? 'matching' : 'table');
  const filter = scope === 'matching' ? matching : undefined;
  const [definition, setDefinition] = useState<{
    columns: ColumnMeta[]; session: ActiveConnectionState; config: ConnectionConfig;
  }>();
  const [choices, setChoices] = useState<Choices>([]);
  const [preview, setPreview] = useState<TransferResult['preview']>();
  const [mode,setMode] = useState<TransferMode>('append');
  const [confirmation, setConfirmation] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [completed, setCompleted] = useState<TransferCounts>();
  const [batch,setBatch] = useState(false);
  const [replacement, setReplacement] = useState<ReplaceTarget>();
  const [reportToken,setReportToken] = useState('');
  const [progress, setProgress] = useState<IoProgress>();
  const [stopping, setStopping] = useState(false);
  const [loading, setLoading] = useState(false);
  const initialFocus = useRef<HTMLSelectElement>(null);
  const review = useRef<HTMLDivElement>(null);
  const alert = useRef<HTMLDivElement>(null);
  const job = useRef('');
  const stale = (paste && (paste.stale || !connection)) || !sourceConnection || sourceConnection.updatedAt !== revision ||
    sourceSession.current?.status !== 'connected' || sourceSession.current !== sessions[source.connectionId] ||
    (definition && (definition.session !== sessions[connectionId] || definition.config.updatedAt !== connection?.updatedAt ||
      definition.config.env !== connection?.env || !connection || !selected));
  const canRead = !!table && (!paste || (selected && !stale && !refreshing));
  const { issue, mapping } = definition ? inspectMapping(mode,columns, definition.columns, choices) : {};
  const writes = preview ? writeRows(preview.counts) : 0;
  const verb = mode==='append'?'追加':'写入';
  const emptyScope = filter?.totalRows === 0;
  const ready = !!mapping && !loading && !refreshing && !stale && !emptyScope &&
    (scope === 'table' || !!matching);
  const dirty = useAppStore(s => s.tabs.some(t => t.kind === 'sql-table' && t.dirty && [source, target].some(side =>
    t.connectionId === side.connectionId && t.database === side.database && t.table === side.table &&
    (t.schema ?? 'public') === (side.schema ?? 'public'))));
  const fullMapping = !!mapping && !!definition && mapping.filter(m => m.target !== null).length === definition.columns.length;
  const canReplace = ready && selected && scope === 'table' && fullMapping;

  useEffect(() => {
    if (error) alert.current?.focus();
    else if (preview) review.current?.focus();
  }, [preview, error]);

  useEffect(() => {
    const io = getApi().io;
    const unsubscribe = io.onProgress(event => {
      if (job.current === event.requestId) setProgress(event);
    });
    return () => {
      unsubscribe();
      const active = job.current;
      job.current = '';
      if (active) void io.cancelJob(active).catch(() => {});
    };
  }, []);

  useEffect(() => {
    if (!canRead) return;
    const current = useAppStore.getState();
    const session = current.statuses[connectionId];
    const config = current.connections.find(c => c.id === connectionId);
    if (!config || session?.status !== 'connected') return;
    let ignored = false;
    setLoading(true);
    getApi().sql.getTableStructure(connectionId, database, table, schema).then(result => {
      if (ignored) return;
      if (result.database !== database || result.table !== table || result.schema !== schema ||
          !result.columns.length || new Set(result.columns.map(c => c.name)).size !== result.columns.length)
        throw new Error('目标表结构与选择不一致或缺少字段，请刷新对象树。');
      setDefinition({ columns: result.columns, session, config });
      setChoices(matchingFields(columns, result.columns));
    }).catch(() => { if (!ignored) setError('目标表结构读取失败，请重试。'); })
      .finally(() => { if (!ignored) setLoading(false); });
    return () => { ignored = true; };
  }, [target, columns, canRead]);

  function reset() {
    setError('');
    setNotice('');
    setPreview(undefined);
    setConfirmation('');
  }

  usePreviewExpiry(preview?.token,()=>{
    if (job.current) return;
    reset();
    setNotice('预览已失效，请重新预览。');
  });

  function select(next: TransferTable) {
    reset();
    setDefinition(undefined);
    setLoading(false);
    setTarget(next);
  }

  function selectSchema(name: string) {
    const next = { connectionId, database, schema: name || undefined, table: '' };
    if (paste && name && pasteCatalog(tree, next, connection?.type, source.table).tables.includes(source.table))
      next.table = source.table;
    select(next);
  }

  async function submit() {
    if (!ready || !mapping || job.current || (preview && (!preview.total || confirmation !== table))) return;
    const requestId = crypto.randomUUID();
    job.current = requestId;
    setProgress({ requestId, phase: preview ? 'write' : 'preview', rows: 0 });
    setError('');
    setNotice('');
    try {
      const result = await getApi().io.transferData(preview
        ? { action: 'apply', requestId, token: preview.token, confirmTable: confirmation }
        : { action: 'preview', requestId, source, target, mapping, mode, filter });
      if (job.current !== requestId) return;
      reset();
      if (result.canceled) return setNotice('已取消传输。');
      if (!result.success) return setError(result.error || '传输未完成，请核对目标表。');
      if (preview) {
        if (result.rowCount !== writes) return setError('写入行数与预览不符，请先回查目标表，勿重复提交。');
        setCompleted(preview.counts);
        setReportToken(result.reportToken ?? '');
        if (writes) void refresh(connectionId);
      } else {
        const plan = result.preview;
        if (plan && filter && plan.total !== filter.totalRows)
          return setError('匹配行数已变化，请刷新源表后重新预览。');
        if (typeof plan?.token!=='string' || !plan.token || Object.hasOwn(plan,'dependsOn') ||
            Object.hasOwn(plan,'satisfiedParents') || Object.hasOwn(plan,'externalParents') || !validPreview(plan,{mode,mapping,filter}))
          return setError('预览策略、行数、外键核对结果或样本不完整，请重新核对。');
        if (!plan.total) return setNotice('此范围没有可传输的记录。');
        setPreview(plan);
      }
    } catch {
      if (job.current !== requestId) return;
      reset();
      setError(preview?'无法确认写入结果，请先回查目标表，勿重复提交。':'无法完成预览，请核对两端连接和读取权限。');
    } finally {
      if (job.current === requestId) {
        job.current = '';
        setProgress(undefined);
        setStopping(false);
      }
    }
  }

  async function stop() {
    const active = job.current;
    if (!active || stopping || progress?.phase === 'commit') return;
    setStopping(true);
    try { await getApi().io.cancelJob(active); }
    catch {
      if (active !== job.current) return;
      setStopping(false);
      setError('停止请求失败，传输可能仍在进行。');
    }
  }

  const close = () => { if (!job.current) onClose(); };
  const targetPath = path(definition?.config ?? connection, target);
  const create = !selected && paste?.onCreate;
  let hint = database && !schemas.length && !tables.length ? '该库未找到已有表。' : '请选择带完整主键的已有表。';
  if (paste && selected) hint = production ? '生产环境 · '+targetPath : '目标 · '+targetPath;
  if (paste && !selected) {
    if (!create) hint = tables.length ? '请选择目标已有表，表名可以不同。' : '请先在目标库建表，再刷新对象树。';
    else if (catalog.occupied) hint = '目标已有同名对象，请选择已有表或在创建时换名。';
    else hint = tables.length ? '请选择已有表，或按来源创建缺表。' : '目标下没有可用表，可按来源创建缺表。';
  }
  if (batch) return <TransferBatchDialog initial={[{item:{source,target,mapping:mapping ?? [],mode,filter},columns,targets:definition?.columns ?? []}]}
    sourcePath={path(sourceConnection,{...source,table:''})}
    targetPath={path(definition?.config ?? connection,{...target,table:''})} production={production}
    stale={!!stale || !mapping} onBack={()=>setBatch(false)} onClose={close} />;
  if (replacement) return <ReplaceTableDialog {...replacement} dirty={dirty}
    stale={!canReplace || production !== replacement.production ||
      JSON.stringify([source, target, mapping]) !== JSON.stringify([replacement.source, replacement.target, replacement.mapping])}
    back={() => setReplacement(undefined)} close={close}/>;
  return (
    <Dialog open title="跨库传输" width={800} initialFocusRef={initialFocus} onClose={close} icon={<DatabaseZap size={16} />}>
      <DialogBody>
        <div className="cbui-stack text-[13px]">
          <p className="break-all">源表　{path(sourceConnection, source)}</p>
          {completed !== undefined ? (
            <Alert tone="success">
              <div className="min-w-0 space-y-1">
                <p className="break-all">{writeRows(completed)?'已'+verb+' '+writeRows(completed)+' 行至 ':'复核完成，未写入 '}{targetPath}</p>
                <p className="tabular-nums">{modes[mode]} · {countsText(completed)}</p>
              </div>
            </Alert>
          ) : <>
            {preview ? (
              <Alert ref={review} tabIndex={-1} tone={production ? 'danger' : 'warning'}>
                <div className="min-w-0 w-full space-y-1">
                  <p className="break-all">{production && '生产环境 · '}{targetPath} · {modes[mode]}</p>
                  <div className="flex flex-wrap items-baseline gap-x-3 tabular-nums">
                    <strong>{writes?'预计写入 '+writes+' 行':'无需写入，仅复核并生成报告'}</strong>
                    <p>源数据 {preview.total} 行 · {countsText(preview.counts)}</p>
                  </div>
                  {(preview.selfReference || preview.verifiedReferences>0) && <>
                    <div className="flex flex-wrap items-baseline gap-x-3">
                      <TransferReferences plan={preview}/>
                    </div>
                    <p>{referenceCheckNotice}</p>
                  </>}
                  <p>样本按源表读取顺序显示，含实际行值，请核对后再确认。</p>
                </div>
              </Alert>
            ) : <>
              <fieldset disabled={!!progress || !!paste?.stale} className="grid grid-cols-2 md:grid-cols-4 gap-3 min-w-0">
                <Field label="目标连接">
                  <Select ref={paste ? undefined : initialFocus} disabled={pasting} value={connectionId} title={connection?.name} onChange={e => {
                    const id = e.target.value;
                    select({ ...emptyTarget, connectionId: id });
                    if (id && !trees[id]) void refresh(id);
                  }}>
                    <option value="">请选择</option>
                    {options.map(c => <option key={c.id} value={c.id}>{environment[c.env]} · {c.name} ({c.type})</option>)}
                  </Select>
                </Field>
                <Field label="目标库">
                  <Select disabled={pasting || !tree || refreshing} value={database} title={database}
                    onChange={e => select({ connectionId, database: e.target.value, table: '' })}>
                    <option value="">请选择</option>
                    {tree?.databases.map(d => <option key={d.name} value={d.name}>{d.name}</option>)}
                  </Select>
                </Field>
                <Field label="目标 Schema">
                  <Select ref={chooseSchema ? initialFocus : undefined}
                    disabled={!schemas.length || (pasting && !chooseSchema)} value={schema ?? ''} title={schema}
                    onChange={e => selectSchema(e.target.value)}>
                    <option value="">{schemas.length ? '请选择' : chooseSchema ? '未载入' : '默认'}</option>
                    {schemas.map(name => <option key={name} value={name}>{name}</option>)}
                  </Select>
                </Field>
                <Field label="目标表">
                  <Select ref={paste && !chooseSchema ? initialFocus : undefined}
                    value={selected ? table : ''} title={selected ? table : ''} disabled={!tables.length}
                    onChange={e => select({ ...target, table: e.target.value })}>
                    <option value="">请选择</option>
                    {tables.map(name => <option key={name} value={name}>{name}</option>)}
                  </Select>
                </Field>
              </fieldset>
              {!options.length && <Alert>请先连接另一个可写的 MySQL、PostgreSQL 或 SQLite 数据库。</Alert>}
              {connection && <div className="cbui-row">
                <span className="text-xs break-all text-[var(--cb-secondary)]">{catalog.error || hint}</span>
                {create && <Button size="sm" disabled={!!stale || !!catalog.error || !!progress || refreshing}
                  onClick={() => create({ ...target, table: source.table })}>按来源创建缺表</Button>}
                {!paste && <Button className="ml-auto" variant="ghost" size="sm" disabled={!!progress} busy={refreshing}
                  onClick={() => { select({ ...target, table: '' }); void refresh(connectionId); }}>
                  <RefreshCw size={14} />刷新对象树
                </Button>}
              </div>}
            </>}
            <TransferModeField value={mode} disabled={!!progress || !!stale} onChange={next=>{
              reset();setMode(next);
              if (preview) setNotice('策略已更改，请重新预览。');
            }}/>
            {matching && !preview ? (
              <Field label="数据范围" className="max-w-xs">
                <Select disabled={!!progress} value={scope} onChange={e => { reset(); setScope(e.target.value); }}>
                  <option value="matching">全部匹配行（上次读取 {matching.totalRows} 行）</option>
                  <option value="table">整表（忽略筛选）</option>
                </Select>
              </Field>
            ) : <p className="text-xs text-[var(--cb-secondary)]">范围 · {filter ? '全部匹配行' : '整表'}</p>}
            {filter && <pre className="cbui-code max-h-24 overflow-auto">WHERE {filter.whereClause}</pre>}
            {emptyScope && <Alert>没有匹配行，请先调整筛选。</Alert>}
            {loading && canRead && <div role="status">读取目标表结构中…</div>}
            {definition && <>
              <div className="cbui-row">
                <strong className="mr-auto">字段映射</strong>
                {!preview && <>
                  {remembered && <Button size="sm" disabled={!!progress} onClick={() => {
                    reset();
                    setChoices(matchingFields(columns, definition.columns, remembered));
                  }}>套用映射</Button>}
                  {onRemember && <Button size="sm" disabled={!mapping || !!progress} title="只在当前标签页记住一套字段名"
                    onClick={() => {
                      if (mapping) onRemember(mapping);
                      setNotice('当前标签页已记住字段映射。关闭标签页后清除。');
                    }}>记住映射</Button>}
                </>}
              </div>
              <fieldset disabled={!!progress} className="cbui-stack">
                {preview && mapping ? <TransferSamples columns={columns} mapping={mapping} plan={preview}/> :
                  <TransferMappingPanel columns={columns} targets={definition.columns} choices={choices}
                    change={next => { reset(); setChoices(next); }}/>}
              </fieldset>
              {issue && <Alert tone="warning">{issue}</Alert>}
              {preview && (production ? (
                <Field label="确认目标表名" hint={'请完整输入「' + table + '」以确认生产环境目标。'}>
                  <Input value={confirmation} disabled={!!progress} autoComplete="off" mono
                    onChange={e => setConfirmation(e.target.value)} />
                </Field>
              ) : (
                <label className="cbui-row">
                  <input type="checkbox" checked={confirmation === table} disabled={!!progress}
                    onChange={e => setConfirmation(e.target.checked ? table : '')} />
                  {writes?'确认向目标表'+verb:'确认复核目标表'}
                </label>
              ))}
            </>}
            {stale && <Alert tone="danger">{paste ? '复制来源或目标已变化，请重新复制。' :
              '连接已变化或目标表不可用，请刷新源表并重新选择目标。'}</Alert>}
            {notice && <Alert>{notice}</Alert>}
            {error && <Alert ref={alert} role="alert" tabIndex={-1} tone="danger">{error}</Alert>}
            {error && table && !definition && !loading && (
              <Button className="self-start" size="sm" disabled={!connection} onClick={() => select({ ...target })}>
                重试读取表结构
              </Button>
            )}
          </>}
        </div>
      </DialogBody>
      <DialogFooter>
        {completed !== undefined ? <>
          {reportToken && <TransferReportExport token={reportToken}/>}
          <Button variant="primary" autoFocus onClick={close}>{paste ? '返回对象树' : '返回表格'}</Button>
        </>
          : progress ? <>
            <span role="status" className="mr-auto text-xs tabular-nums">
              {stopping ? '等待停止' : phaseLabel[progress.phase]} · 已处理 {progress.rows}
              {progress.total !== undefined && ' / ' + progress.total} 行
            </span>
            <Button disabled={progress.phase === 'commit'} busy={stopping} onClick={stop}>停止传输</Button>
          </> : <>
            {!preview && scope === 'table' && selected && definition && <Button className="mr-auto"
              title={dirty ? '请先处理未提交编辑' : !fullMapping ? '覆盖需要映射全部目标字段' : '删除目标表全部记录后写入整表数据'}
              disabled={!canReplace || dirty} onClick={() => {
                if (!canReplace || !mapping || dirty) return;
                reset();
                setReplacement({ source, target, mapping, production, sourcePath: path(sourceConnection, source), targetPath,
                  sqliteTarget: definition.config.type === 'sqlite',
                  fields: definition.columns.map(c => c.name), keys: definition.columns.filter(c => c.primaryKey).map(c => c.name) });
              }}>覆盖整表…</Button>}
            <Button onClick={close}>取消</Button>
            {!preview && <Button disabled={!ready} title="先完成首表映射，再按顺序加入同库的其他表"
              onClick={()=>setBatch(true)}>添加更多表</Button>}
            {preview && <Button onClick={reset}>调整映射</Button>}
            <Button variant={preview && production ? 'danger' : 'primary'}
              disabled={!ready || (!!preview && confirmation !== table)} onClick={submit}>
              {preview ? writes ? '确认'+verb+' ' + writes + ' 行' : '复核并生成报告' : '预览传输'}
            </Button>
          </>}
      </DialogFooter>
    </Dialog>
  );
}
