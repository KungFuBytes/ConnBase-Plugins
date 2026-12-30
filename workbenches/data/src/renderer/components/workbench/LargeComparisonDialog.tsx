import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowLeftRight, ChevronLeft, ChevronRight, Download } from 'lucide-react';
import {
  comparisonIdleMs, comparisonLabels, comparisonPageSize, differenceTypes, type ComparisonPage, type ComparisonSummary,
  syncSelectionLimit, type ComparisonKeyChoices, type ComparisonMatch, type DifferenceFilter, type LargeComparisonRequest,
  type ComparisonMapping, type ComparisonMappingChoices, type SelectedSyncPreview, type SelectedDeletePreview,
} from '@host/src/shared/types/rowComparison';
import type { IoProgress } from '@host/src/shared/types/transfer';
import { isKeyConversion } from '@host/src/shared/utils/comparisonConversion';
import { Alert, Button, Dialog, DialogBody, DialogFooter, Input, Select } from '@host/src/renderer/design-system/index';
import { getApi } from '@host/src/renderer/services/api';
import { useAppStore } from '@host/src/renderer/store/useAppStore';
import { sameTable, type CompareTable } from './rowComparison';
import { SyncChoices, SyncReview, sameList, validPage, validSyncPreview, type Selection } from './SelectedSync';
import { DeleteReview, validDeletePreview } from './SelectedDelete';
import { ComparisonMappingEditor, matchesMapping, OmittedColumns, validMappingChoices } from './ComparisonMappingEditor';
import { fieldLabel } from './ComparisonRows';

const path = (t: CompareTable) => [t.connectionName, t.database, t.schema, t.table].filter(Boolean).join(' / ');
const reference = ({ connectionId, database, schema, table }: CompareTable) => ({ connectionId, database, schema, table });
const initialFilter: DifferenceFilter = { query: '', filter: 'differences' };
const stages = ['读取左方', '读取右方', '按匹配键核对', '搜索差异'];
const unknown = '无法确认同步结果，请回查右方并重新全表对比，勿重复提交。';

function validKeys(choices: ComparisonKeyChoices) {
  const name = (v: unknown) => typeof v === 'string' && !!v.trim();
  return Array.isArray(choices.options) && typeof choices.stamp === 'string' && (!choices.options.length || name(choices.stamp)) &&
    choices.options.every(key =>
    key && name(key.leftIndex) && name(key.rightIndex) && Array.isArray(key.fields) && key.fields.length &&
    key.fields.every(name) && new Set(key.fields).size === key.fields.length);
}

function matches(report: ComparisonSummary, expected: ComparisonMatch) {
  const actual = report.match;
  if (expected.kind === 'primary') return actual?.kind === 'primary';
  const fields = JSON.stringify(expected.fields);
  return actual?.kind === 'unique' && actual.stamp === expected.stamp && actual.leftIndex === expected.leftIndex &&
    actual.rightIndex === expected.rightIndex && JSON.stringify(actual.fields) === fields && JSON.stringify(report.keys) === fields;
}

function bind(table: CompareTable) {
  const id = table.connectionId;
  const session = useAppStore.getState().statuses[id];
  const config = useAppStore.getState().connections.find(c => c.id === id);
  return (next: CompareTable) => {
    const state = useAppStore.getState();
    const current = state.connections.find(c => c.id === id);
    return sameTable(table, next) && session?.status === 'connected' && state.statuses[id] === session &&
      !!config && !!current && current.type === table.dialect && current.updatedAt === config.updatedAt &&
      current.readOnly === config.readOnly && current.env === config.env &&
      JSON.stringify(current.productionDatabases) === JSON.stringify(config.productionDatabases);
  };
}

interface Props {
  left: CompareTable;
  right: CompareTable;
  onBack: () => void;
  onClose: () => void;
}

export function LargeComparisonDialog({ left, right, onBack, onClose }: Props) {
  const [mapping, setMapping] = useState<ComparisonMapping>({ kind: 'names' });
  const [recheckMapping, setRecheckMapping] = useState(false);
  const [editor, setEditor] = useState<ComparisonMappingChoices>();
  const customKey = mapping.kind === 'names' ? undefined : mapping.key;
  const label = (name: string) => fieldLabel(name, mapping);
  const available = (name: string) => mapping.kind === 'names' || mapping.pairs.some(pair => pair.left === name);
  const converted = new Set(mapping.kind === 'names' ? [] : mapping.pairs.filter(p => p.conversion).map(p => p.left));
  const blockedKeys = new Set(mapping.kind === 'names' ? [] :
    mapping.pairs.filter(p => p.conversion && !isKeyConversion(p.conversion)).map(p => p.left));
  const [choices, setChoices] = useState<ComparisonKeyChoices>();
  const [matchId, setMatchId] = useState('primary');
  const business = matchId.startsWith('unique:') ? choices?.options[Number(matchId.slice('unique:'.length))] : undefined;
  const match: ComparisonMatch | undefined = matchId === 'primary' ? { kind: 'primary' } :
    business && choices ? { kind: 'unique', leftIndex: business.leftIndex, rightIndex: business.rightIndex,
      fields: business.fields, stamp: choices.stamp } : undefined;
  const [ordinary, setOrdinary] = useState<string[]>();
  const [ignored, setIgnored] = useState<string[]>([]);
  const [choosing, setChoosing] = useState(false);
  const [report, setReport] = useState<ComparisonSummary>();
  const [page, setPage] = useState<ComparisonPage>();
  const [filter, setFilter] = useState(initialFilter);
  const [exportFormat, setExportFormat] = useState<'json' | 'xlsx'>('json');
  const [query, setQuery] = useState('');
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [stopping, setStopping] = useState(false);
  const [selected, setSelected] = useState<Selection>(new Map());
  const [fields, setFields] = useState(new Set<string>());
  const [plan, setPlan] = useState<SelectedSyncPreview | SelectedDeletePreview>();
  const [deleting, setDeleting] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [endpoints] = useState(() => [bind(left), bind(right)]);
  const invalidated = useRef(false);
  const current = () => !invalidated.current && endpoints[0](left) && endpoints[1](right);
  const stale = useAppStore(() => !current());
  const alive = useRef(false);
  const active = useRef<LargeComparisonRequest | undefined>(undefined);
  const canceling = useRef('');
  const token = useRef('');
  const releasing = useRef<Promise<void>>(Promise.resolve());
  const message = useRef<HTMLDivElement>(null);
  const preview = useRef<HTMLButtonElement>(null);
  const mapButton = useRef<HTMLButtonElement>(null);
  const busy = !!progress;
  const changed = filter.query !== query;
  const pages = Math.max(1, Math.ceil((page?.matched ?? 0) / comparisonPageSize));
  const updates = [...selected.values()].filter(row => row.status === 'changed');
  const unmatched = updates.filter(row => !row.different.some(k => fields.has(k)));
  const canPreview = !!report && !!page && !report.sync.disabled && !changed && !stale &&
    selected.size > 0 && selected.size <= syncSelectionLimit && !unmatched.length;

  function release() {
    if (!token.current) return;
    releasing.current = getApi().io.compareRows({ action: 'release', token: token.current, requestId: crypto.randomUUID() })
      .then(() => {}, () => {});
    token.current = '';
  }

  function clearReport() {
    setDeleting(false);
    setPlan(undefined);
    setSelected(new Map());
    setFields(new Set());
    setReport(undefined);
    setPage(undefined);
    setQuery('');
    setFilter(initialFilter);
  }

  function resetColumns() {
    setOrdinary(undefined);
    setIgnored([]);
    setChoosing(false);
  }

  function changeIgnored(names: string[]) {
    if (active.current || !current()) return;
    if (mapping.kind === 'partial' && business && names.length + business.fields.length >= mapping.pairs.length) return;
    release();
    clearReport();
    setIgnored(names);
    setError('');
    setNotice('');
  }

  function changeMatch(value: string) {
    if (active.current || !current()) return;
    release();
    clearReport();
    resetColumns();
    setMatchId(value);
    setError('');
    setNotice('');
  }

  function closeEditor() {
    setEditor(undefined);
    requestAnimationFrame(() => mapButton.current?.focus());
  }

  function changeMapping(next: ComparisonMapping) {
    if (active.current || !current()) return;
    changeMatch(next.kind !== 'names' && next.key === 'unique' ? '' : 'primary');
    setChoices(undefined);
    setMapping(next);
    setRecheckMapping(false);
    closeEditor();
  }

  function expire() {
    setPlan(undefined);
    setError('同步预览已过期，请重新预览。');
  }

  useLayoutEffect(() => {
    alive.current = true;
    const remove = getApi().io.onProgress((event: IoProgress) => {
      const req = active.current;
      if (!req || event.requestId !== req.requestId) return;
      const phase = event.phase === 'export' ? '导出差异' : event.phase === 'commit' ? '正在提交，无法中止' :
        req.action === 'deletePreview' || req.action === 'deleteApply' ? '复核待删记录' :
        event.phase === 'write' ? '写入右方' : req.action === 'syncPreview' || req.action === 'syncApply'
          ? '复核勾选记录' : stages[event.tableIndex ?? 0];
      if (event.phase === 'commit') setCommitting(true);
      setProgress(phase + ' · ' + event.rows + (event.total === undefined ? '' : ' / ' + event.total) + ' 行');
    });
    return () => {
      alive.current = false;
      remove();
      if (active.current) void getApi().io.cancelJob(active.current.requestId).catch(() => {});
      else release();
    };
  }, []);

  useLayoutEffect(() => {
    if (!stale) return;
    invalidated.current = true;
    setEditor(undefined);
    setMapping({ kind: 'names' });
    setRecheckMapping(false);
    setChoices(undefined);
    resetColumns();
    clearReport();
    if (active.current) void getApi().io.cancelJob(active.current.requestId).catch(() => {});
    else release();
  }, [stale]);

  useLayoutEffect(() => {
    if (error || notice) message.current?.focus();
  }, [error, notice]);

  useEffect(() => {
    if (!report || busy) return;
    const timer = setTimeout(() => {
      release();
      clearReport();
      setError('');
      setNotice('闲置 15 分钟，已清理对比结果。');
    }, comparisonIdleMs);
    return () => clearTimeout(timer);
  }, [report, busy]);

  useEffect(() => {
    if (!plan || busy) return;
    const timer = setTimeout(expire, Math.max(0, plan.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [plan, busy]);

  function stop() {
    if (!active.current || canceling.current || committing) return;
    const id = active.current.requestId;
    canceling.current = id;
    setStopping(true);
    void getApi().io.cancelJob(id).catch(() => {
      if (active.current?.requestId !== id || !alive.current) return;
      canceling.current = '';
      setStopping(false);
      setError('取消请求未送达，请重试。');
    });
  }

  async function run(req: LargeComparisonRequest) {
    if (active.current || !current()) return;
    if (recheckMapping && req.action !== 'mapping') return;
    const applying = req.action === 'syncApply' || req.action === 'deleteApply';
    active.current = req;
    setError('');
    setNotice('');
    setProgress(req.action === 'mapping' ? '正在读取两侧列名和类型…'
      : req.action === 'fields' ? '正在读取两表可忽略的普通列…'
      : req.action === 'keys' ? '正在核实两侧唯一索引…' : req.action === 'export' ? '准备导出…'
      : applying ? '正在同步到右方…' : '正在核对…');
    if (req.action === 'compare' || req.action === 'keys') {
      release();
      clearReport();
      setChoosing(false);
      if (req.action === 'keys') {
        resetColumns();
        setChoices(undefined);
        if (business) setMatchId('');
      }
    }
    let summary = report;
    try {
      // The host serializes all comparison work, including disposal, per window.
      if (req.action === 'compare' || req.action === 'keys' || req.action === 'fields' || req.action === 'mapping') {
        await releasing.current;
        if (!alive.current || !current()) return;
        if (canceling.current) return setNotice('操作已取消。');
      }
      let result = await getApi().io.compareRows(req);
      if (req.action === 'compare' && result.kind === 'report') {
        token.current = result.token;
        if (!alive.current || !current()) return;
        if (canceling.current) {
          release();
          return setNotice('操作已取消。');
        }
        if (!result.token || typeof result.sync?.production !== 'boolean' ||
            (result.sync.disabled !== undefined && (typeof result.sync.disabled !== 'string' || !result.sync.disabled)) ||
            !result.keys.length || new Set([...result.keys, ...result.fields]).size !== result.keys.length + result.fields.length) {
          release();
          return setError('对比报告缺少同步权限或字段信息，请重新对比。');
        }
        if (!matches(result, req.match)) {
          release();
          return setError('对比报告与所选匹配键不一致，请重新对比。');
        }
        const included = new Set([...result.keys, ...result.fields, ...result.excluded]);
        if (!sameList(result.ignored, req.ignored) || result.ignored.some(name => included.has(name))) {
          release();
          return setError('对比报告与所选忽略列不一致，请重新对比。');
        }
        if (!matchesMapping(result, req.mapping)) {
          release();
          return setError('对比报告与字段映射不一致，请重新核对。');
        }
        if (ordinary && !sameList(ordinary.filter(name => !ignored.includes(name)), result.fields)) setOrdinary(undefined);
        summary = result;
        setReport(result);
        setFields(new Set(result.fields));
        req = { action: 'page', token: result.token, page: 1, requestId: req.requestId, ...initialFilter };
        active.current = req;
        result = await getApi().io.compareRows(req);
      }
      if (!alive.current || !current()) return;
      if (result.kind === 'error') return setError(result.message + (applying ? ' 请重新全表对比。' : ''));
      if (result.kind === 'canceled' ||
          (canceling.current && (req.action === 'syncPreview' || req.action === 'deletePreview' || req.action === 'keys' ||
            req.action === 'fields' || req.action === 'mapping')))
        return setNotice(applying ? '同步已取消，请重新全表对比。' : '操作已取消。');
      if (req.action === 'mapping') {
        if (result.kind !== 'mapping' || !validMappingChoices(result) ||
            result.engine !== left.dialect || result.engine !== right.dialect)
          return setError('字段映射信息无效，请重新读取表结构。');
        setEditor(result);
        return;
      }
      if (req.action === 'fields') {
        const keys = business?.fields ?? report?.keys ?? [];
        if (result.kind !== 'fields' || !Array.isArray(result.fields) ||
            result.fields.some(f => typeof f !== 'string' || !f.length || keys.includes(f) || !available(f)) ||
            (mapping.kind === 'partial' && !sameList(result.fields, mapping.pairs.map(p => p.left).filter(f => !keys.includes(f)))) ||
            new Set(result.fields).size !== result.fields.length) {
          return setError('忽略列列表无效，请重新加载。');
        }
        if (!sameList(result.fields.filter(name => ignored.includes(name)), ignored))
          return setError('可忽略的列已变化，请清空忽略后重新选择。');
        setOrdinary(result.fields);
        setChoosing(true);
        return;
      }
      if (req.action === 'keys') {
        if (result.kind !== 'keys' || !validKeys(result) || !result.options.every(key =>
          key.fields.every(f => available(f) && !blockedKeys.has(f)) &&
          (mapping.kind !== 'partial' || key.fields.length < mapping.pairs.length)))
          return setError('业务键列表无效，请重新加载。');
        setChoices(result);
        if (!result.options.length) setNotice(mapping.kind === 'partial'
          ? '请调整映射，完整配对两侧业务唯一键并保留至少一个非键字段。'
          : '两表没有可共同使用的业务唯一键。');
        return;
      }
      if (req.action === 'deleteApply') {
        if (!deleting || plan?.kind !== 'deletePreview' || result.kind !== 'deleted' ||
          result.deleted !== plan.rows.length || result.deleted !== selected.size) return setError(unknown);
        return setNotice('已删除右方独有记录 ' + result.deleted + ' 行。请刷新右方表并重新全表对比。');
      }
      if (req.action === 'deletePreview') {
        if (!deleting || result.kind !== 'deletePreview' || !summary || !validDeletePreview(result, summary, selected))
          return setError('删除预览与勾选的右方记录不符，请重新对比。');
        if (result.expiresAt <= Date.now()) return expire();
        return setPlan(result);
      }
      if (applying) {
        if (result.kind !== 'synced' || plan?.kind !== 'syncPreview' || result.insert !== plan.insert || result.update !== plan.update)
          return setError(unknown);
        return setNotice('已同步 ' + (result.insert + result.update) + ' 行 · 新增 ' + result.insert +
          ' · 更新 ' + result.update + '。已打开的右方表请手动刷新。再次同步前请重新全表对比。');
      }
      if (req.action === 'syncPreview') {
        if (result.kind !== 'syncPreview' || !summary || !validSyncPreview(result, summary, selected, req.fields))
          return setError('同步预览与勾选的记录或字段不符，请重新对比。');
        if (result.expiresAt <= Date.now()) return expire();
        return setPlan(result);
      }
      if (result.kind === 'page' && req.action === 'page' && summary) {
        if (result.page !== req.page || !validPage(result, summary, selected)) {
          release();
          clearReport();
          return setError('差异页缺少行标识或记录不一致，请重新对比。');
        }
        setFilter({ query: req.query, filter: req.filter });
        return setPage(result);
      }
      if (req.action === 'export') {
        if (result.kind !== 'export' || result.format !== req.format || !Number.isSafeInteger(result.rows) ||
            result.rows <= 0 || result.rows !== page?.matched) {
          return setError('导出格式或记录数与当前筛选不符，请核对目标文件。');
        }
        return setNotice('已导出 ' + result.rows + ' 条差异。');
      }
      setError('对比结果不符合请求，请重新对比。');
    } catch {
      if (alive.current && current()) setError(applying ? unknown : '对比请求未完成，请检查连接与工作空间。');
    } finally {
      active.current = undefined;
      canceling.current = '';
      if (applying || !alive.current || !current()) release();
      if (alive.current) {
        if (applying) {
          clearReport();
          // A write may invalidate the table revision. Keep the choices for review, never reuse the old stamp.
          if (customKey && current()) {
            setRecheckMapping(true);
            setChoices(undefined);
            setMatchId(customKey === 'primary' ? 'primary' : '');
            resetColumns();
          }
        }
        setStopping(false);
        setCommitting(false);
        setProgress('');
      }
    }
  }

  function load(page: number, status = filter.filter) {
    if (report) void run({ action: 'page', requestId: crypto.randomUUID(), token: report.token, query, filter: status, page });
  }

  function readColumns() {
    if (match) void run({ action: 'fields', left: reference(left), right: reference(right), match, mapping,
      requestId: crypto.randomUUID() });
  }

  function edit() {
    setPlan(undefined);
    requestAnimationFrame(() => preview.current?.focus());
  }

  const status = <>
    {progress && <Alert>{stopping && !committing ? '正在停止，等待当前操作结束…' : progress}</Alert>}
    {error && <Alert ref={message} tabIndex={-1} tone="danger">{error}</Alert>}
    {notice && <Alert ref={message} tabIndex={-1}>{notice}</Alert>}
  </>;
  const cancel = <Button variant="primary" disabled={stopping || committing} onClick={stop}>
    {committing ? '提交中，无法停止' : '停止任务'}
  </Button>;

  return (
    <Dialog open title="大表全量对比" icon={<ArrowLeftRight size={16} />} width={970}
      onClose={() => { if (!busy) { if (editor) closeEditor(); else if (plan) edit(); else onClose(); } }}>
      {editor && !stale ? <ComparisonMappingEditor source={editor} mapping={mapping}
        mode={customKey ?? match?.kind ?? 'primary'} left={path(left)} right={path(right)}
        cancel={closeEditor} apply={changeMapping}/>
      : plan?.kind === 'deletePreview' && report && !stale ? <DeleteReview key={plan.approval} plan={plan}
        report={report} left={path(left)} right={path(right)} table={right.table}
        progress={progress} stop={cancel} message={status} edit={edit} apply={confirmTable => {
          if (busy || !deleting || !canPreview || confirmTable !== right.table) return;
          if (plan.expiresAt <= Date.now()) return expire();
          void run({ action: 'deleteApply', requestId: crypto.randomUUID(), token: report.token,
            approval: plan.approval, confirmTable, confirmRows: plan.rows.length });
        }}/>
      : plan?.kind === 'syncPreview' && report && !stale ? <SyncReview key={plan.approval} plan={plan} match={report.match} mapping={report.mapping}
        ignored={report.ignored} left={path(left)} right={path(right)} table={right.table} selected={selected}
        progress={progress} stop={cancel} message={status} edit={edit} apply={confirmTable => {
          if (busy || !canPreview || confirmTable !== right.table) return;
          if (plan.expiresAt <= Date.now()) return expire();
          void run({ action: 'syncApply', requestId: crypto.randomUUID(), token: report.token,
            approval: plan.approval, confirmTable });
        }}/> : <>
      <DialogBody>
        <div className="cbui-stack text-xs">
          <div className="grid gap-1 break-all">
            <span>左方 · {path(left)}</span>
            <span>右方 · {path(right)}</span>
          </div>
          {!stale && <>
            <div className="cbui-row">
              <Button size="sm" ref={mapButton} disabled={busy} onClick={() => run({
                action: 'mapping', requestId: crypto.randomUUID(), left: reference(left), right: reference(right),
              })}>字段映射</Button>
              {mapping.kind === 'names' ? <span>自动按同名列匹配</span> : <>
                <span>{mapping.kind === 'partial' ? '局部业务键映射' : mapping.key === 'primary' ? '自定义主键映射' : '自定义业务键映射'} · {mapping.pairs.length} 列</span>
                <Button size="sm" disabled={busy} onClick={() => changeMapping({ kind: 'names' })}>恢复同名匹配</Button>
              </>}
            </div>
            {recheckMapping && <Alert tone="warning">同步后需重新核对自定义映射。请点击“字段映射”读取两侧最新列定义。</Alert>}
            {mapping.kind !== 'names' && <div className="max-h-24 overflow-auto break-all">
              {mapping.pairs.map(p => <span className="inline-block max-w-full mr-3" key={p.left}>{label(p.left)}</span>)}
            </div>}
            {converted.size > 0 && <p>类型变化 {converted.size} 列 · 按右方类型比较和写入，忽略列不参与比较。</p>}
            {mapping.kind === 'partial' && <div>
              <OmittedColumns omitted={mapping.omitted} />
              <p>未映射列不参与对比或更新。忽略列从已映射的非键字段中选择，至少保留一个非键字段参与对比。</p>
            </div>}
            <div className="cbui-row">
              <label className="flex min-w-0 flex-1 items-center gap-2">
                <span className="shrink-0">匹配键</span>
                <Select aria-label="全表匹配键" size="sm" className="min-w-0" value={matchId}
                  disabled={busy || recheckMapping} onChange={e => changeMatch(e.target.value)}>
                  {!matchId && <option disabled value="">{customKey === 'unique' ? '请加载并选择业务键' : '请重新选择匹配键'}</option>}
                  {customKey !== 'unique' && <option value="primary">完整主键</option>}
                  {choices?.options.map((key, i) => <option key={i} value={'unique:' + i}>
                    业务键 · {key.fields.map(label).join('、')}（左 {key.leftIndex} / 右 {key.rightIndex}）
                  </option>)}
                </Select>
              </label>
              {customKey !== 'primary' && <Button size="sm" disabled={busy || recheckMapping} onClick={() => run({
                action: 'keys', requestId: crypto.randomUUID(), left: reference(left), right: reference(right), mapping,
              })}>{choices ? '刷新业务键' : '加载业务键'}</Button>}
            </div>
            {report && <p className="text-[var(--cb-secondary)]">更改映射、切换匹配键、重新加载索引或变更忽略列会清除当前差异和勾选。</p>}
            {match?.kind === 'primary' && mapping.kind === 'pairs' && converted.size > 0 &&
              left.connectionId !== right.connectionId && <p className="text-[var(--cb-secondary)]">
                主键涉及类型转换时，将请求确认后再向对方数据库发送未配对的键值。
              </p>}
            {business && <div className="space-y-1 break-all">
              <p>业务键 {business.fields.map(label).join('、')} · 左方唯一索引 {business.leftIndex} · 右方唯一索引 {business.rightIndex}</p>
              <Alert tone="warning">核实未配对的记录时，会将业务键值发送至对方数据库进行参数查询。
                {left.connectionId !== right.connectionId && '跨连接核对前还需在系统弹窗确认。'}
                仅更新已匹配记录，业务键和两侧主键均不修改。
              </Alert>
            </div>}
            <div className="space-y-2 break-all">
              <div className="cbui-row">
                <Button size="sm" disabled={!match || busy || recheckMapping} aria-expanded={choosing}
                  onClick={() => ordinary ? setChoosing(!choosing) : readColumns()}>
                  {choosing ? '收起忽略列' : '选择忽略列'}
                </Button>
                <span>{ignored.length ? '已忽略 ' + ignored.length + ' 列：' + ignored.map(label).join('、') : '未忽略任何列'}</span>
                {choosing && ordinary && <>
                  {mapping.kind !== 'partial' && <Button size="sm" disabled={busy || ignored.length === ordinary.length}
                    onClick={() => changeIgnored(ordinary)}>忽略全部列</Button>}
                  <Button size="sm" disabled={busy} onClick={readColumns}>刷新列</Button>
                </>}
                {!!ignored.length && <Button size="sm" disabled={busy} onClick={() => changeIgnored([])}>清空忽略</Button>}
              </div>
              {choosing && ordinary && (ordinary.length ? <fieldset className="min-w-0" disabled={busy}>
                <legend>选择要忽略的普通列，主键和当前匹配键不可忽略。</legend>
                <div className="cbui-row max-h-28 overflow-auto">
                  {ordinary.map(name => <label key={name} className="flex min-w-0 items-center gap-1">
                    <input type="checkbox" aria-label={'忽略列 ' + name} checked={ignored.includes(name)}
                      disabled={mapping.kind === 'partial' && !ignored.includes(name) && ignored.length + 1 >= ordinary.length}
                      onChange={e => changeIgnored(ordinary.filter(f => f === name ? e.target.checked : ignored.includes(f)))}/>
                    {label(name)}
                  </label>)}
                </div>
              </fieldset> : <p>两表没有可忽略的普通列。</p>)}
              {(choosing || !!ignored.length) && <p>
                忽略列的值不参与对比、搜索、导出或更新。
                {!business && <strong>仅左方整行新增仍写入忽略列。</strong>}
                {!!ignored.length && (report ? !report.fields.length : ignored.length === ordinary?.length) &&
                  '已忽略全部普通列，仅核对记录是否存在。'}
              </p>}
            </div>
          </>}
          <p className="text-[var(--cb-secondary)]">
            读取各自会话可见的数据，忽略筛选和草稿。两表没有共同快照，行数不变的并发更新可能影响结果。
            {left.dialect === 'sqlite' && 'SQLite 只比较 main，可能包含未提交的修改。'}
            每侧最多 100 万行、256 MiB，单行最多 64 KiB。临时文件加密，返回或闲置 15 分钟后清理。
          </p>
          {status}
          {stale && <Alert tone="warning">连接或表已变化，请返回选表并重新对比。若已提交同步，请先回查右方。</Alert>}
          {report && <>
            <div className="break-all">
              已核对左方 {report.leftRows} 行、右方 {report.rightRows} 行 · {business ? '业务键' : '主键'} {report.keys.map(label).join('、')} ·
              比较 {report.fields.length} 个非键字段
            </div>
            {!!report.excluded.length && <Alert tone="warning">名称或类型不同，已排除 {report.excluded.join('、')}。</Alert>}
            <div className="flex flex-wrap gap-4 tabular-nums" aria-label="全表对比统计">
              {[...differenceTypes, 'same' as const].map(s =>
                <span key={s}>{comparisonLabels[s]} <strong>{report.counts[s]}</strong></span>)}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Select aria-label="差异类型" size="sm" className="max-w-40" disabled={busy || deleting} value={filter.filter}
                onChange={e => load(1, e.target.value as DifferenceFilter['filter'])}>
                <option value="differences">全部差异</option>
                {differenceTypes.map(s => <option key={s} value={s}>{comparisonLabels[s]}</option>)}
              </Select>
              <Input aria-label="搜索全表差异" size="sm" className="max-w-60" disabled={busy} maxLength={200}
                placeholder={customKey ? '键、左方列名或值' : business ? '业务键、字段名或值' : '主键、字段名或值'}
                value={query} onChange={e => setQuery(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) load(1); }} />
              <Button size="sm" disabled={busy} onClick={() => load(1)}>搜索差异</Button>
              {page && <>
                <span>{changed ? '按回车应用搜索条件' : '匹配 ' + page.matched + ' 条'}</span>
                <div className="ml-auto flex gap-2 items-center">
                  <Button size="sm" aria-label="差异上一页" disabled={busy || changed || page.page === 1}
                    onClick={() => load(page.page - 1)}><ChevronLeft size={14} /></Button>
                  {page.page} / {pages}
                  <Button size="sm" aria-label="差异下一页" disabled={busy || changed || page.page >= pages}
                    onClick={() => load(page.page + 1)}><ChevronRight size={14} /></Button>
                </div>
              </>}
            </div>
            {page && <>
              <div className="flex flex-wrap gap-2 items-center">
                <Select aria-label="差异导出格式" size="sm" className="max-w-36" disabled={busy} value={exportFormat}
                  onChange={e => {
                    setExportFormat(e.target.value as 'json' | 'xlsx');
                    setError('');
                    setNotice('');
                  }}>
                  <option value="json">JSON</option>
                  <option value="xlsx">Excel (.xlsx)</option>
                </Select>
                <Button size="sm" disabled={busy || changed || !page.matched}
                  onClick={() => run({ action: 'export', requestId: crypto.randomUUID(), token: report.token,
                    format: exportFormat, ...filter })}>
                  <Download size={14} />导出匹配差异 {exportFormat === 'xlsx' ? 'Excel' : 'JSON'} ({page.matched})
                </Button>
                <span className="text-[var(--cb-secondary)]">
                  {exportFormat === 'xlsx' && 'Excel 长表每个字段一行，最多 32 MiB。'}
                  {customKey && '导出以左方列名为准，含两侧映射。Excel 另列右方字段名。'}
                  {mapping.kind === 'partial' && '未映射列和忽略列只列出列名，不导出值。'}
                  导出当前筛选的所有匹配页，忽略同步勾选。文件含明文数据，请妥善保管敏感信息。
                </span>
              </div>
              <SyncChoices report={report} page={page} selected={selected} fields={fields} unmatched={unmatched}
                deleting={deleting} switchMode={() => {
                  if (busy || changed || selected.size || !report.deletion || report.deletion.disabled) return;
                  setDeleting(!deleting);
                  load(1, deleting ? 'differences' : 'right');
                }}
                setSelected={setSelected} setFields={setFields} disabled={busy || changed}/>
            </>}
          </>}
        </div>
      </DialogBody>
      <DialogFooter>
        <Button disabled={busy} onClick={onBack}>返回选表</Button>
        <Button disabled={busy} onClick={onClose}>返回表格</Button>
        {busy ? cancel : !stale && <>
          <Button disabled={!match || recheckMapping} variant={selected.size ? 'secondary' : 'primary'} onClick={() => match && run({
            action: 'compare', requestId: crypto.randomUUID(), left: reference(left), right: reference(right),
            match, ignored, mapping,
          })}>{report ? '重新全表对比' : '开始全表对比'}</Button>
          {report && page && !report.sync.disabled && (deleting ?
            <Button ref={preview} disabled={!canPreview || filter.filter !== 'right'} variant="danger" onClick={() => run({
              action: 'deletePreview', requestId: crypto.randomUUID(), token: report.token, selected: [...selected.keys()],
            })}>预览删除</Button> : <Button ref={preview} disabled={!canPreview}
            variant={selected.size ? 'primary' : 'secondary'} onClick={() => run({
              action: 'syncPreview', requestId: crypto.randomUUID(), token: report.token, selected: [...selected.keys()],
              fields: updates.length ? report.fields.filter(k => fields.has(k)) : [],
            })}>预览同步</Button>)}
        </>}
      </DialogFooter>
      </>}
    </Dialog>
  );
}
