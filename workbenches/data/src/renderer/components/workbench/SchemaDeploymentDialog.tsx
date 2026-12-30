import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { deploymentGroups, deploymentSteps, type DeploymentPlan, type DeploymentReport, type DeploymentTable, type SchemaPair } from '@host/src/shared/types/schemaDeployment';
import { Alert, Button, Dialog, DialogBody, DialogFooter, Field, Input } from '@host/src/renderer/design-system/index';
import { getApi } from '@host/src/renderer/services/api';
import { useAppStore } from '@host/src/renderer/store/useAppStore';
import { CycleChoices, DeploymentChoices, DeploymentPairs, DeploymentResults, newTableIssue, statusText } from './SchemaDeploymentReview';
import { sameTable, type DiffTable } from './tableStructureDiff';
import { isProduction } from '@host/src/shared/utils/production';
import { createdPairs, createdTableDrafts } from './createdTableDrafts';
import { TransferBatchDialog } from './TransferBatchDialog';
import type { TransferDraft } from './TransferMappingPanel';

interface Props extends SchemaPair {
  sourceTables: DiffTable[];
  targetTables: DiffTable[];
  close: () => void;
  invalidate: () => void;
}

const fields = (item: object, keys: string[]) => !!item && typeof item === 'object' && !Array.isArray(item) &&
  Object.keys(item).every(key => keys.includes(key));
const text = (value: unknown) => typeof value === 'string' && value.trim().length > 0;
function list(value: unknown) {
  if (!Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === value.length && keys.every((key, i) => key === String(i));
}

function validClocks(table: DeploymentTable, engine: string) {
  const columns = table.clockColumns;
  if (table.mode !== 'create' || !columns || !fields(columns, ['onInsert', 'onUpdate'])) return false;
  const { onInsert, onUpdate } = columns;
  const names = (values: string[]) => list(values) && values.length <= 512 && new Set(values).size === values.length &&
    values.every(name => typeof name === 'string' && /^[\p{L}\p{N}_$]{1,255}$/u.test(name));
  if (!names(onInsert) || !names(onUpdate) || (engine !== 'mysql' && onUpdate.length)) return false;
  const count = new Set([...onInsert, ...onUpdate]).size;
  return count > 0 && count <= 512;
}

function validPlan(plan: DeploymentPlan, pairs: SchemaPair[], engine: string) {
  if (!fields(plan, ['token', 'expiresAt', 'engine', 'production', 'tables']) ||
      !text(plan.token) || plan.engine !== engine || !Number.isSafeInteger(plan.expiresAt) ||
      typeof plan.production !== 'boolean' || !list(plan.tables) || plan.tables.length !== pairs.length) return false;
  const ids = new Set<string>();
  const references = new Set(pairs.filter(p => p.mode === 'reference').map(p => p.target.table));
  const used = new Set<string>();
  const pending = new Map(pairs.map(p => [p.target.table, p]));
  const valid = plan.tables.every(t => {
    if (!fields(t, ['mode', 'sourceTable', 'targetTable', 'steps', 'blocked', 'existingParents', 'cycle', 'clockColumns'])) return false;
    if (Object.hasOwn(t, 'clockColumns') && !validClocks(t, engine)) return false;
    const pair = pending.get(t.targetTable);
    if (!pair || t.mode !== pair.mode || t.sourceTable !== pair.source.table ||
        !list(t.steps) || !list(t.blocked) || !t.blocked.every(s => typeof s === 'string')) return false;
    pending.delete(t.targetTable);
    if (Object.hasOwn(t, 'existingParents')) {
      const names = t.existingParents;
      if (t.mode !== 'create' || !names || !list(names) || !names.length || new Set(names).size !== names.length ||
          !names.every(name => references.has(name))) return false;
      names.forEach(name => used.add(name));
    }
    if (Object.hasOwn(t, 'cycle') && (t.mode !== 'create' || !list(t.cycle))) return false;
    if (t.mode === 'reference') return !t.steps.length && !t.blocked.length;
    if (t.mode === 'create' && (t.blocked.length || t.steps.length !== (t.cycle && engine !== 'sqlite' ? 2 : 1) ||
        t.steps[0]?.kind !== 'table' || t.steps[0].name !== t.targetTable ||
        (t.steps.length === 2 && (t.steps[1]?.kind !== 'foreign-keys' || t.steps[1].name !== t.targetTable)))) return false;
    const preceding = new Set<string>();
    for (const step of t.steps) {
      if (!fields(step, ['id', 'kind', 'name', 'sql', 'dependsOn']) ||
          !text(step.id) || ids.has(step.id) || (t.mode === 'alter' && !['column', 'index'].includes(step.kind)) ||
          !text(step.name) || !text(step.sql) ||
          !list(step.dependsOn) || new Set(step.dependsOn).size !== step.dependsOn.length ||
          (t.mode === 'alter' && !step.dependsOn.every(id => preceding.has(id)))) return false;
      preceding.add(step.id);
      ids.add(step.id);
    }
    return true;
  });
  if (!valid || pending.size || used.size !== references.size) return false;
  const original = pairs.map(p => plan.tables.find(t => t.targetTable === p.target.table)!);
  // Only the dependency graph can justify a forward reference. Do not trust
  // group names alone, or allow a missing ALTER to turn into a partial plan.
  const groups = deploymentGroups(original);
  return !!groups && groups.flat().every((t, i) => t === plan.tables[i]) && groups.every(group =>
    group.every(t => {
      if (group.length === 1) return !t.cycle;
      if (t.cycle?.length !== group.length || !group.every((g, i) => g.targetTable === t.cycle![i])) return false;
      const keys = t.steps[1];
      return engine === 'sqlite' || (keys.dependsOn.length === group.length &&
        group.every((g, i) => keys.dependsOn[i] === g.steps[0].id));
    }));
}

// A grouped transaction cannot leave a committed prefix. MySQL can, but it
// cannot roll back individual DDL statements or keep executing after failure.
function validCycleOutcomes(report:DeploymentReport, chosen:DeploymentTable[], engine:DeploymentPlan['engine']) {
  for (const t of chosen) {
    if (t.cycle?.[0] !== t.targetTable) continue;
    const statuses = report.steps.filter(s => t.cycle!.includes(s.targetTable)).map(s => s.status);
    const first = report.steps.findIndex(s => s.targetTable === t.targetTable);
    if (!statuses.every(s => s === 'applied') &&
        report.steps.slice(first + statuses.length).some(s => s.status !== 'not-run')) return false;
    if (statuses.every(s => s === statuses[0]) && ['applied', 'not-run', 'unknown'].includes(statuses[0])) continue;
    const mysql = engine === 'mysql';
    const stop = statuses.findIndex(s => s !== (mysql ? 'applied' : 'rolled-back'));
    if (stop < 0) continue;
    if ((statuses[stop] !== 'failed' && !(mysql && statuses[stop] === 'unknown')) ||
        statuses.slice(stop + 1).some(s => s !== 'not-run')) return false;
  }
  return true;
}

function validReport(report: DeploymentReport, chosen: DeploymentTable[], engine: DeploymentPlan['engine']) {
  const expected = deploymentSteps(chosen);
  return fields(report, ['reportToken', 'message', 'completedAt', 'steps', 'transferReady']) &&
    typeof report.transferReady === 'boolean' &&
    text(report.reportToken) && typeof report.message === 'string' && typeof report.completedAt === 'string' &&
    Number.isFinite(Date.parse(report.completedAt)) && list(report.steps) && report.steps.length === expected.length &&
    report.steps.every((s, i) => {
      const { table, step } = expected[i];
      if (!fields(s, ['targetTable', 'kind', 'name', 'status', 'existingParents']) || s.targetTable !== table.targetTable ||
          s.kind !== step.kind || s.name !== step.name || typeof s.status !== 'string' || !Object.hasOwn(statusText, s.status) ||
          (report.transferReady && (s.status !== 'applied' || table.mode !== 'create'))) return false;
      const parents = table.existingParents;
      const names = s.existingParents;
      return !parents ? !Object.hasOwn(s, 'existingParents') : !!names && list(names) &&
        names.length === parents.length && names.every((parent, index) => parent === parents[index]);
    }) && validCycleOutcomes(report, chosen, engine);
}

// Only a confirmed committed prefix followed by untouched tables is recoverable.
// Keep the selected suffix and its direct parents, never the old approval or step ids.
function remainingPairs(report: DeploymentReport, chosen: DeploymentTable[], pairs: SchemaPair[]): SchemaPair[] {
  const split = report.steps.findIndex(s => s.status === 'not-run');
  if (split <= 0 || chosen.some(t => t.cycle) || pairs.some(p => p.mode === 'alter') ||
      !report.steps.every((s, i) => s.kind === 'table' && s.status === (i < split ? 'applied' : 'not-run'))) return [];
  const missing = chosen.slice(split);
  const dependencies = new Set(missing.flatMap(t => t.steps[0].dependsOn));
  const parents = new Set(missing.flatMap(t => t.existingParents ?? []));
  for (const t of chosen.slice(0, split)) if (dependencies.has(t.steps[0].id)) parents.add(t.targetTable);
  const byTarget = new Map(pairs.map(p => [p.target.table, p]));
  return [
    ...missing.map(t => byTarget.get(t.targetTable)!),
    ...Array.from(parents, name => ({ ...byTarget.get(name)!, mode: 'reference' as const })),
  ];
}

function endpoint(table: DiffTable) {
  const { connections, statuses } = useAppStore.getState();
  const config = connections.find(c => c.id === table.connectionId)!;
  const session = statuses[table.connectionId];
  const label = [config.name, table.database, config.type === 'sqlite' ? 'main' : table.schema].filter(Boolean).join(' / ');
  const current = () => {
    const state = useAppStore.getState();
    const next = state.connections.find(c => c.id === table.connectionId);
    return session?.status === 'connected' && session === state.statuses[table.connectionId] &&
      next?.updatedAt === config.updatedAt && next?.type === config.type && next.readOnly === config.readOnly &&
      next.env === config.env && JSON.stringify(next.productionDatabases) === JSON.stringify(config.productionDatabases);
  };
  return { table, label, current, engine: config.type };
}

type Job = { requestId: string; action: 'preview' | 'apply'; stopping: boolean };
const unknown = '无法确认部署结果，请先回查目标表，勿重复提交。';
const expired = '预览已过期，请重新预览。';

export function SchemaDeploymentDialog({ mode, source, target, sourceTables, targetTables, close, invalidate }: Props) {
  const [origin] = useState(() => ({ left: endpoint(source), right: endpoint(target) }));
  const { left, right } = origin;
  const [pairs, setPairs] = useState<SchemaPair[]>([{ mode, source, target }]);
  const [plan, setPlan] = useState<DeploymentPlan>();
  const [selected, setSelected] = useState(new Set<string>());
  const [review, setReview] = useState(false);
  const [names, setNames] = useState<string[]>([]);
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState<Job['action'] | 'export' | 'transfer'>();
  const [drafts,setDrafts]=useState<TransferDraft[]>();
  const [submitted,setSubmitted]=useState(false);
  const reading=useRef(false);
  const [stopping, setStopping] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [report, setReport] = useState<DeploymentReport>();
  const [invalidated, setInvalidated] = useState(false);
  const job = useRef<Job | undefined>(undefined);
  const recovering = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const warning = useRef<HTMLDivElement>(null);
  const pairInputs = useRef<HTMLFieldSetElement>(null);
  const targetTree = useAppStore(s => s.sqlTrees[target.connectionId]);
  const sourceTree = useAppStore(s => s.sqlTrees[source.connectionId]);
  const loading = useAppStore(s => !!(s.loadingSchemas[source.connectionId] || s.loadingSchemas[target.connectionId]));
  const destination = useAppStore(s => s.connections.find(c=>c.id===target.connectionId));
  const present = useMemo(() => pairs.every(p =>
    (!p.source.table || sourceTables.filter(t => sameTable(t, p.source)).length === 1) &&
    (p.mode === 'create' || !p.target.table || targetTables.filter(t => sameTable(t, p.target)).length === 1)
  ), [pairs, sourceTables, targetTables]);
  const issue = useMemo(() => {
    const seen = new Set<string>();
    for (const [i, p] of pairs.entries()) {
      if (!p.target.table) continue;
      const name = right.engine === 'sqlite' ? p.target.table.toLowerCase() : p.target.table;
      if (seen.has(name)) return '目标表名重复，每张表只能部署一次。';
      seen.add(name);
      if (p.mode !== 'create') continue;
      const reason = newTableIssue(p.target, targetTree, right.engine);
      if (reason) return '第 ' + (i + 1) + ' 对表 · ' + reason;
    }
    return '';
  }, [pairs, targetTree, right.engine]);
  const current = () => !invalidated && present && mode === pairs[0].mode &&
    sameTable(source, left.table) && sameTable(target, right.table) &&
    left.current() && right.current();
  const stale = !report && (!current() || (!!issue && (!!plan || !!busy)));
  const incomplete = !!issue || pairs.some(p => !p.source.table || !p.target.table);
  const chosen = plan?.tables.map(t => ({ ...t, steps: t.steps.filter(s => selected.has(s.id)) }))
    .filter(t => t.steps.length) ?? [];
  const confirmed = plan?.production ? chosen.every((t, i) => t.targetTable === names[i]) : checked;
  const shown = review ? chosen : plan?.tables.filter(t => t.mode !== 'reference') ?? [];
  const groups = deploymentGroups(shown) ?? [];
  const withCycles = groups.some(group => group.length > 1);
  const stepNames = new Map(shown.flatMap(t => t.steps.map(s => [s.id, s.name] as const)));
  const hasParents = shown.some(t => t.mode === 'create' && t.steps[0]?.dependsOn.some(id => !t.cycle?.includes(stepNames.get(id)!)));
  const references = new Map(pairs.filter(p => p.mode === 'reference').map(p => [p.target.table, p.source.table]));
  const usesExisting = shown.some(t => t.existingParents?.length);
  const remaining = report ? remainingPairs(report, chosen, pairs) : [];
  const created=report ? createdPairs(report,chosen,pairs) : [];
  const distinct=source.connectionId!==target.connectionId;
  const completeCatalog=created.every(pair=>
    sourceTables.filter(t=>sameTable(t,pair.source)).length===1 &&
    targetTables.filter(t=>sameTable(t,pair.target)).length===1);
  const canTransfer=()=>{
    const state=useAppStore.getState();
    return !!created.length && !!report?.transferReady && distinct && current() && completeCatalog && !!destination && !destination.readOnly &&
      plan?.production===isProduction(destination,target.database) &&
      !state.loadingSchemas[source.connectionId] && !state.loadingSchemas[target.connectionId] &&
      state.sqlTrees[source.connectionId]===sourceTree && state.sqlTrees[target.connectionId]===targetTree;
  };
  async function prepareTransfer(){
    if(submitted || busy || reading.current || !canTransfer())return;
    reading.current=true;
    setBusy('transfer');
    setNotice('');
    setError('');
    try {
      const next=await createdTableDrafts(created,()=>reading.current && canTransfer());
      if(reading.current && canTransfer())setDrafts(next);
    } catch {
      if(reading.current)setError('无法核对新表的完整同名字段和主键。请检查两端结构、连接与读取权限。');
    } finally {
      reading.current=false;
      setBusy(undefined);
    }
  }
  const ready = () => remaining.length > 0 && current() &&
    targetTree === useAppStore.getState().sqlTrees[target.connectionId] &&
    remaining.every(p => p.mode === 'reference'
      ? targetTables.filter(t => sameTable(t, p.target)).length === 1
      : !newTableIssue(p.target, targetTree, right.engine));

  function edit() {
    setReview(false);
    setNames([]);
    setChecked(false);
  }

  function reset(message = '') {
    edit();
    setPlan(undefined);
    setSelected(new Set());
    setError(message);
  }

  function recover() {
    if (busy || job.current || !ready()) return;
    recovering.current = true;
    reset();
    setNotice('');
    setReport(undefined);
    setPairs(remaining);
  }

  function toggle(id: string) {
    if (!plan || review || busy) return;
    const next = new Set(selected);
    // The groups are already topological. A dropped prerequisite must clear
    // every member of a cycle before evaluating any downstream child.
    for (const group of groups) {
      const steps = group.flatMap(t => t.steps);
      if (group.length > 1) {
        const checked = steps.some(s => s.id === id) ? !next.has(id) : next.has(steps[0].id);
        const internal = new Set(steps.map(s => s.id));
        const ready = steps.every(s => s.dependsOn.every(dep => internal.has(dep) || next.has(dep)));
        for (const s of steps) {
          if (checked && ready) next.add(s.id);
          else next.delete(s.id);
        }
      } else for (const s of steps) {
        if (s.id === id) {
          if (next.has(id)) next.delete(id); else next.add(id);
        }
        if (s.dependsOn.some(dep => !next.has(dep))) next.delete(s.id);
      }
    }
    setSelected(next);
  }

  async function run() {
    if (job.current || busy || !current() || incomplete) return;
    if (plan && Date.now() >= plan.expiresAt) return reset(expired);
    if (plan && (!review || !chosen.length || !confirmed)) return;
    const requestId = crypto.randomUUID();
    const task: Job = { requestId, action: plan ? 'apply' : 'preview', stopping: false };
    job.current = task;
    setBusy(task.action);
    setError('');
    try {
      const response = await getApi().sql.schemaDeployment(plan ? {
        action: 'apply', requestId, token: plan.token,
        selected: deploymentSteps(chosen).map(({step}) => step.id),
        confirmTables: chosen.map((t, i) => plan.production ? names[i] : t.targetTable),
      } : { action: 'preview', requestId, pairs });
      if (job.current !== task) return;
      if (!plan && (!current() || task.stopping)) return reset('已放弃本次预览，请重新预览。');
      if (response.kind === 'error') return reset(response.message);
      if (plan) {
        if (response.kind !== 'report' || !validReport(response.report, chosen, plan.engine)) return reset(unknown);
        setReport(response.report);
        return;
      }
      if (response.kind !== 'preview' || !validPlan(response.plan, pairs, right.engine))
        return reset('预览中的表或前置步骤与请求不符，请刷新对象树后重新核对。');
      if (response.plan.expiresAt <= Date.now()) return reset(expired);
      setPlan(response.plan);
    } catch {
      if (job.current === task) reset(plan ? unknown : '无法预览，请核对两端连接和结构读取权限。');
    } finally {
      if (plan && right.current()) void useAppStore.getState().refreshSchema(target.connectionId,true,'automatic');
      if (job.current === task) {
        job.current = undefined;
        setBusy(undefined);
        setStopping('');
        if (plan) invalidate();
      }
    }
  }

  async function stop() {
    const active = job.current;
    if (!active || active.stopping) return;
    active.stopping = true;
    setStopping('正在请求中止…');
    try {
      const result = await getApi().sql.schemaDeployment({ action: 'cancel', requestId: active.requestId });
      if (job.current === active) setStopping(result.kind === 'cancel' && result.accepted
        ? '已请求中止，等待当前步骤结束。' : '未能中止，请等待最终结果。');
    } catch {
      if (job.current === active) setStopping('未能确认中止，请等待最终结果。');
    }
  }

  async function save() {
    if (!report || busy) return;
    setBusy('export');
    setError('');
    setNotice('');
    try {
      const response = await getApi().sql.schemaDeployment({ action: 'export', reportToken: report.reportToken });
      if (response.kind === 'error') setError(response.message);
      else if (response.kind === 'export') setNotice(response.saved ? '已导出审计记录。' : '已取消导出。');
      else setError('无法确认导出结果，请核对保存位置。');
    } catch { setError('无法导出审计记录，请核对保存位置和记录有效期。'); }
    finally { setBusy(undefined); }
  }

  useLayoutEffect(() => {
    let disposed = false;
    queueMicrotask(() => { if (!disposed) void run(); });
    return () => {
      disposed = true;
      reading.current=false;
      const active = job.current;
      job.current = undefined;
      if (active && !active.stopping)
        void getApi().sql.schemaDeployment({ action: 'cancel', requestId: active.requestId }).catch(() => {});
    };
  }, []);
  useLayoutEffect(() => {
    if (!recovering.current) return;
    recovering.current = false;
    if (!plan && !report) void run();
  }, [pairs]);
  useLayoutEffect(() => {
    if (!stale) return;
    setInvalidated(true);
    void stop();
  }, [stale]);
  useEffect(() => {
    if (!plan || report || busy || stale) return;
    const timer = setTimeout(() => reset(expired), Math.max(0, plan.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [busy, plan, report, stale]);
  useLayoutEffect(() => {
    if (error) warning.current?.focus();
    else if (!pairInputs.current?.contains(document.activeElement)) heading.current?.focus();
  }, [error, plan, report, review, stale]);

  if (drafts && report && plan) return <TransferBatchDialog initial={drafts}
    deployment={{reportToken:report.reportToken,onApplied:()=>setSubmitted(true),
      cycles:chosen.flatMap(t=>t.cycle?.[0]===t.targetTable?[t.cycle]:[])}}
    sourcePath={left.label} targetPath={right.label} production={plan.production}
    stale={loading || !canTransfer()} onClose={()=>setDrafts(undefined)}/>;
  return <Dialog open onClose={() => {
    if (busy === 'apply') void stop();
    else if (busy !== 'export') { reading.current=false; close(); }
  }} title="部署结构" width={860}>
    <DialogBody>
      <div className="cbui-stack break-all">
        <h3 ref={heading} tabIndex={-1} className="font-semibold">
          {report ? '部署结果' : review ? '核对部署' : '选择变更'} · {right.engine}
          {plan?.production && <strong className="ml-2 text-[var(--cb-danger)]">生产环境</strong>}
        </h3>
        <div className="space-y-1 select-text">
          <p>参考 · {left.label}</p>
          <p>目标 · <strong>{right.label}</strong></p>
        </div>
        {stale && <Alert tone="warning">连接或表已变化，原预览已失效。{busy === 'apply' ? '请等待部署结果。' : '请返回对比并重新选择。'}</Alert>}
        {error && <Alert ref={warning} tabIndex={-1} tone="danger">{error}</Alert>}
        {report ? <DeploymentResults report={report} hasParents={hasParents || usesExisting} withCycles={withCycles} canResume={ready()}/> : (!stale || busy === 'apply') && <>
          {!review && <fieldset ref={pairInputs} className="min-w-0" disabled={!!busy}>
            {!plan && <p className="mb-2">首对表 · {pairs[0].source.table} → {pairs[0].target.table}</p>}
            <DeploymentPairs pairs={pairs} sourceTables={sourceTables} targetTables={targetTables}
              update={next => { reset(); setPairs(next); }}/>
            {issue && <Alert tone="warning">{issue}</Alert>}
          </fieldset>}
          {plan && <>
            <Alert tone="warning">
              {shown.some(t => t.mode === 'create') && '请核对默认值、索引和约束。只创建空表，不复制行数据，不覆盖已有对象。'}
              {hasParents && '已按外键依赖排列，先创建父表。请核对引用的目标表名及删除、更新规则。'}
              {usesExisting && '本次不写入已有父表。新外键可能限制日后更新或删除父表记录，也可能连带修改或删除子表记录。'}
              {shown.some(t => t.mode === 'alter') && '新增可空列和创建普通索引可能锁表。'}
              {plan.engine === 'mysql' ? 'MySQL 每步独立生效，失败或中止无法回滚已执行的步骤。'
                : withCycles ? '每个循环外键组一起提交，组外各表独立提交。中止时已提交的变更仍生效。'
                : '每表独立提交，中止时放弃尚未提交的当前表，其他已提交的表保持生效。'}
              {plan.production && (usesExisting ? ' 生产环境仅对写入的目标表逐表确认。' : ' 生产环境每张目标表还需在系统弹窗确认。')}
            </Alert>
            {!review && <p>仅部署勾选的步骤。{shown.some(t => t.steps.some(s => s.dependsOn.length)) &&
              '请先勾选前置步骤，取消时依赖项会一并移除。'}</p>}
            {groups.map(group => group.length > 1 ?
              <CycleChoices key={group[0].targetTable} tables={group} names={stepNames} references={references}
                selected={selected} toggle={review ? undefined : toggle}/> :
              <DeploymentChoices key={group[0].targetTable} table={group[0]} names={stepNames} references={references}
                selected={selected} toggle={review ? undefined : toggle}/>)}
            {review && busy !== 'apply' && (plan.production ? chosen.map((t, i) => {
              const value = names[i] ?? '';
              return <Field key={t.targetTable} label={'输入完整目标表名 ' + t.targetTable + ' *'}
                error={value && value !== t.targetTable ? '请按原样输入完整表名，区分大小写。' : undefined}>
                <Input mono required value={value} autoComplete="off" spellCheck={false}
                  onChange={e => { const next = names.slice(); next[i] = e.target.value; setNames(next); }}/>
              </Field>;
            }) : <label className="cbui-row">
              <input type="checkbox" checked={checked} onChange={e => setChecked(e.target.checked)}/>
              已核对上述目标表和 SQL，确认变更结构
            </label>)}
          </>}
        </>}
        {!!created.length && !submitted && <p className="text-xs text-[var(--cb-secondary)]">
          {!distinct ? '同一连接内仅部署结构。跨库传输需要另一个目标连接。' :
            !report?.transferReady ? '建表已生效，未能再次核实新表。请核对目标结构，再从源表打开跨库传输。' :
            !left.current() || !right.current() ? '连接已变化，请回查新表后从源表打开跨库传输。' :
            loading ? '正在刷新表目录…' : !completeCatalog ? '请刷新两端目录，核实新表后再准备传输。' :
            withCycles ? '含循环外键的新表将整组选择，以整批事务传输。写入前须另行预检和确认。' :
            '准备传输会重新读取字段，仅带入本次建成的表。传输前须另行预检和确认。'}
        </p>}
        {submitted && <p role="status">已发起数据传输。请按传输结果核对目标表，勿重复提交。</p>}
        {notice && <p role="status">{notice}</p>}
      </div>
    </DialogBody>
    <DialogFooter>
      {report ? <>
        <Button busy={busy === 'export'} disabled={!!busy} onClick={save}>导出审计记录</Button>
        {ready() && <Button disabled={!!busy} onClick={recover}>重新预览未执行的表</Button>}
        {!!created.length && report.transferReady && !submitted && distinct && left.current() && right.current() && !completeCatalog &&
          <Button disabled={!!busy || loading} onClick={()=>{
            const refresh=useAppStore.getState().refreshSchema;
            void refresh(source.connectionId);
            void refresh(target.connectionId);
          }}>刷新两端目录</Button>}
        {!!created.length && report.transferReady && !submitted && distinct &&
          <Button busy={busy==='transfer'} disabled={!!busy || loading || !canTransfer()} onClick={prepareTransfer}>准备传输新表数据</Button>}
        <Button variant="primary" disabled={!!busy} onClick={close}>返回对比</Button>
      </> : busy ? <>
        <span className="mr-auto text-xs" role="status">{stopping || (busy === 'preview'
          ? '正在读取两端结构…' : '正在部署，关闭会请求中止。已发出的步骤需等待回查。')}</span>
        <Button busy={!!stopping} onClick={stop}>中止{busy === 'preview' ? '预览' : '部署'}</Button>
      </> : <>
        {plan && !stale && <span className="mr-auto text-xs" role="status">已选 {chosen.length} 表 · {selected.size} 步</span>}
        <Button variant="ghost" onClick={close}>返回对比</Button>
        {!stale && (review ? <>
          <Button onClick={edit}>调整选择</Button>
          <Button variant={plan?.production ? 'danger' : 'primary'} disabled={!confirmed} onClick={run}>
            确认部署 {selected.size} 步
          </Button>
        </> : plan ? <Button variant="primary" disabled={!selected.size} onClick={() => {
          if (Date.now() >= plan.expiresAt) reset(expired); else setReview(true);
        }}>核对部署</Button>
          : <Button variant="primary" disabled={incomplete} onClick={run}>重新预览</Button>)}
      </>}
    </DialogFooter>
  </Dialog>;
}
