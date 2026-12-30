import { useMemo } from 'react';
import {
  deploymentSteps, schemaTableLimit, type DeploymentReport, type DeploymentStatus, type DeploymentTable, type SchemaPair,
} from '@host/src/shared/types/schemaDeployment';
import type { DatabaseTree, TableMeta } from '@host/src/shared/types/database';
import { Alert, Button, Field, Input, Select } from '@host/src/renderer/design-system/index';
import { sameTable, type DiffTable } from './tableStructureDiff';

// The catalog can rule out a name. Only the host can prove it is available.
export function newTableIssue(target: DiffTable, tree: DatabaseTree | undefined, engine: string) {
  const databases = tree?.databases.filter(db => db.name === target.database);
  if (!target.database || databases?.length !== 1) return '请选择唯一可见的目标数据库，必要时先加载完整目录。';
  const db = databases[0];
  const schemas = db.schemas?.filter(s => s.name === target.schema);
  if (engine === 'postgresql' && (!target.schema || schemas?.length !== 1)) return '请选择唯一可见的目标 Schema。';
  if (!/^[\p{L}\p{N}_$]{1,255}$/u.test(target.table)) return '新表名仅允许字母、数字、下划线和美元符号，最多 255 个字符。';
  const fold = (name: string) => engine === 'sqlite' ? name.toLowerCase() : name;
  const name = fold(target.table);
  const existing = (t: TableMeta) => fold(t.name) === name;
  const inScope = (t: TableMeta) => t.schema === target.schema && existing(t);
  const schema = schemas?.[0];
  return db.tables?.some(inScope) || db.views?.some(inScope) || schema?.tables.some(existing) || schema?.views.some(existing)
    ? '目标已有同名表或视图，请更换新表名。' : '';
}

export function TargetOperation({ mode, index, change }: {
  mode: SchemaPair['mode']; index?: number; change: (mode: SchemaPair['mode']) => void;
}) {
  return <Field label={index ? '目标操作 ' + index : '目标操作'}>
    <Select size="sm" value={mode} onChange={e => {
      const next = e.target.value;
      if (next === 'create' || next === 'alter' || (index && next === 'reference')) change(next);
    }}>
      <option value="alter">变更已有表</option>
      <option value="create">创建缺表</option>
      {index && <option value="reference">引用已有父表</option>}
    </Select>
  </Field>;
}

interface PairsProps {
  pairs: SchemaPair[];
  sourceTables: DiffTable[];
  targetTables: DiffTable[];
  update: (pairs: SchemaPair[]) => void;
}

function uniqueNames(scope: DiffTable, tables: DiffTable[]) {
  const names = new Map<string, number>();
  for (const t of tables) if (t.database === scope.database && t.schema === scope.schema)
    names.set(t.table, (names.get(t.table) ?? 0) + 1);
  return [...names.keys()].filter(n => names.get(n) === 1);
}

export function DeploymentPairs({ pairs, sourceTables, targetTables, update }: PairsProps) {
  const { source, target } = pairs[0];
  const sources = useMemo(() => uniqueNames(source, sourceTables), [source, sourceTables]);
  const targets = useMemo(() => uniqueNames(target, targetTables), [target, targetTables]);
  const used = pairs.flatMap(p => [p.source, p.target]);
  const available = (base: DiffTable, names: string[], self?: DiffTable) =>
    names.filter(table => table === self?.table || !used.some(t => sameTable(t, { ...base, table })));
  const pending = pairs.some(p => !p.source.table || !p.target.table);
  const canAdd = !pending && pairs.length < schemaTableLimit && available(source, sources).length > 0;
  return <div className="space-y-2">
    <div className="cbui-row">
      <strong>部署范围 · {pairs.length} / {schemaTableLimit} 对表</strong>
      <span className="text-xs text-[var(--cb-secondary)]">仅限两侧当前库和 Schema，每张表限选一次。</span>
      {canAdd && <Button size="sm" onClick={() => update([...pairs, {
        mode: pairs[0].mode,
        source: { ...source, table: '' }, target: { ...target, table: '' },
      }])}>添加表对</Button>}
    </div>
    {pairs.slice(1).map(({ mode, source: from, target: to }, index) => {
      const position = index + 1;
      const options = available(target, targets, to);
      const replace = (left: string, right: string, operation = mode) => update(pairs.map((pair, i) => i !== position ? pair : {
        mode: operation,
        source: { ...source, table: left }, target: { ...target, table: right },
      }));
      const suggest = (name: string, operation: SchemaPair['mode']) => {
        if (operation === 'reference') return '';
        return operation === 'create' || (options.includes(name) && !sameTable({ ...source, table: name }, { ...target, table: name })) ? name : '';
      };
      return <div key={position} className="grid grid-cols-2 sm:grid-cols-[1fr_1fr_1fr_auto] gap-2 items-end">
        <Field label={'参考表 ' + (position + 1) + ' *'}>
          <Select size="sm" value={from.table} onChange={e => {
            const name = e.target.value;
            replace(name, suggest(name, mode));
          }}>
            <option value="">请选择</option>
            {available(source, sources, from).map(n => <option key={n} value={n}>{n}</option>)}
          </Select>
        </Field>
        <TargetOperation mode={mode} index={position + 1}
          change={next => replace(from.table, suggest(from.table, next), next)}/>
        {mode === 'create' ? <Field label={'新建目标表名 ' + (position + 1) + ' *'}>
          <Input size="sm" mono required autoComplete="off" spellCheck={false} value={to.table} disabled={!from.table}
            onChange={e => replace(from.table, e.target.value)} />
        </Field> : <Field label={'目标表 ' + (position + 1) + ' *'}>
          <Select size="sm" value={to.table} disabled={!from.table} onChange={e => replace(from.table, e.target.value)}>
            <option value="">请选择</option>
            {options.map(n => <option key={n} value={n}>{n}</option>)}
          </Select>
        </Field>}
        <Button size="sm" aria-label={'移除表对 ' + (position + 1)} onClick={() => update(pairs.filter((_, i) => i !== position))}>移除</Button>
      </div>;
    })}
    {pairs.some(p => p.mode === 'reference') && <p>请手选新表外键引用的已有父表。引用关系会在预览时核对。</p>}
    {pending && <p>请选齐参考表和目标表后重新预览。</p>}
  </div>;
}

const stepKind = { table: '新建表', 'foreign-keys': '补加外键', column: '新增列', index: '新建索引' };

function ClockNotes({table}: {table:DeploymentTable}) {
  const columns = table.clockColumns;
  if (!columns) return null;
  return <div className="mt-1 select-text text-xs text-[var(--cb-secondary)]">
    {!!columns.onInsert.length && <p>新增时默认使用目标库的当前日期或时间 · {columns.onInsert.join('、')}</p>}
    {!!columns.onUpdate.length && <p>行内容变化时自动记录更新时间 · {columns.onUpdate.join('、')}</p>}
  </div>;
}

interface SelectionProps {
  names: ReadonlyMap<string,string>; selected: Set<string>; toggle?: (id: string) => void;
  references: ReadonlyMap<string,string>;
}

export function CycleChoices({tables, names, references, selected, toggle}: SelectionProps & {tables:DeploymentTable[]}) {
  const members = new Set(tables.map(t => t.steps[0].id));
  const parents = [...new Set(tables.flatMap(t => t.steps[0].dependsOn.filter(id => !members.has(id))))];
  const missing = parents.filter(id => !selected.has(id));
  const steps = deploymentSteps(tables);
  return <section className="space-y-1 break-all">
    <strong>循环外键 · {tables.length} 张表一起创建</strong>
    <p>{steps.length > tables.length ? '先建组内全部空表和索引，再补加组内外键。' : '建表时同时声明外键，整组建成后校验。'}
      {toggle && '勾选或取消任一表会同步整组。'}</p>
    {!!parents.length && <p className="text-xs text-[var(--cb-secondary)]">
      {missing.length ? '请先勾选 ' : '依赖 '}{(missing.length ? missing : parents).map(id => names.get(id)).join('、')}
    </p>}
    <table className="cbui-table table-fixed" aria-label={'循环外键组 ' + tables.map(t => t.targetTable).join('、')}>
      <thead><tr><th className="w-2/5">参考表与目标表</th><th>执行顺序与 SQL</th></tr></thead>
      <tbody>{steps.map(({table,step},i) => {
        const create = step.kind === 'table';
        const label = stepKind[step.kind] + ' ' + step.name;
        return <tr key={step.id} aria-selected={toggle && selected.has(step.id)}>
          <td>
            {create && <p>{table.sourceTable} → {table.targetTable}</p>}
            {create && toggle ? <label className="flex items-start gap-2">
              <input type="checkbox" className="mt-0.5" checked={selected.has(step.id)} disabled={!!missing.length}
                aria-label={table.targetTable + ' · ' + label} onChange={() => toggle(step.id)}/>
              {i+1}. {label}
            </label> : <p>{i+1}. {label}</p>}
            {create && table.existingParents?.map(parent => <p className="text-xs" key={parent}>
              引用已有父表 {references.get(parent)} → {parent}
            </p>)}
            {create && <ClockNotes table={table}/>}
          </td>
          <td className="select-text whitespace-pre-wrap font-mono-code [word-break:normal] [overflow-wrap:anywhere]">{step.sql}</td>
        </tr>;
      })}</tbody>
    </table>
  </section>;
}

export function DeploymentChoices({ table, names, references, selected, toggle }: SelectionProps & {table:DeploymentTable}) {
  return <section className="space-y-1 break-all">
    <strong>{table.mode === 'create' ? '创建缺表' : '变更已有表'} · {table.sourceTable} → {table.targetTable}</strong>
    {table.existingParents?.map(parent => <p key={parent}>引用已有父表 {references.get(parent)} → {parent}</p>)}
    {toggle && table.blocked.map((reason, i) => <p key={i} className="text-xs text-[var(--cb-warning)]">无法部署 · {reason}</p>)}
    {!table.steps.length && <p className="text-[var(--cb-secondary)]">此表没有可部署的变更。</p>}
    {!!table.steps.length && <table className="cbui-table table-fixed" aria-label={'变更步骤 ' + table.targetTable}>
      <thead><tr><th className="w-2/5">变更与前置步骤</th><th>执行顺序与 SQL</th></tr></thead>
      <tbody>{table.steps.map(s => {
        const missing = s.dependsOn.filter(id => !selected.has(id));
        const label = stepKind[s.kind] + ' ' + s.name;
        return <tr key={s.id} aria-selected={toggle && selected.has(s.id)}>
          <td>
            {toggle ? <label className="flex items-start gap-2">
              <input type="checkbox" className="mt-0.5" checked={selected.has(s.id)} disabled={!!missing.length}
                aria-label={table.targetTable + ' · ' + label} onChange={() => toggle(s.id)} />
              {label}
            </label> : label}
            {s.kind === 'table' && <ClockNotes table={table}/>}
            {!!s.dependsOn.length && <p className="text-xs text-[var(--cb-secondary)]">
              {missing.length ? '请先勾选 ' : '依赖 '}{(missing.length ? missing : s.dependsOn).map(id => names.get(id)).join('、')}
            </p>}
          </td>
          <td className="select-text whitespace-pre-wrap font-mono-code [word-break:normal] [overflow-wrap:anywhere]">{s.sql}</td>
        </tr>;
      })}</tbody>
    </table>}
  </section>;
}

export const statusText: Record<DeploymentStatus, string> = {
  applied: '已生效', failed: '失败', 'rolled-back': '已回滚', unknown: '结果未知', 'not-run': '未执行',
};

export function DeploymentResults({ report, hasParents, withCycles, canResume }: {
  report: DeploymentReport; hasParents: boolean; withCycles:boolean; canResume: boolean;
}) {
  const applied = report.steps.filter(s => s.status === 'applied').length;
  const unknown = report.steps.some(s => s.status === 'unknown');
  const incomplete = report.steps.some(s => s.kind === 'table' && s.status !== 'applied');
  return <>
    <Alert tone={unknown ? 'danger' : applied === report.steps.length ? 'success' : 'warning'}>
      <div>
        <p>已生效 {applied} / {report.steps.length} 步 · {canResume
          ? '已建表会保留。请重新预览未执行的表，再勾选和确认。'
          : unknown ? '有步骤结果未知，请回查目标表，确认实际生效的步骤，勿重复提交。' : report.message}</p>
        {withCycles && applied !== report.steps.length && <p>请逐表核对空表、索引和外键是否完整。核对前请勿传输数据。</p>}
        {!withCycles && !canResume && !unknown && incomplete && applied > 0 && <p>{hasParents
          ? '返回对比后，从缺失的子表重新预览，添加表对并选择「引用已有父表」。'
          : '请核对已建表，只为确认缺失的表重新预览。'}</p>}
      </div>
    </Alert>
    <table className="cbui-table table-fixed" aria-label="逐步部署结果">
      <thead><tr><th>目标表</th><th>变更</th><th>结果</th></tr></thead>
      <tbody>{report.steps.map((s, i) => <tr key={i}>
        <td>{s.targetTable}{s.existingParents?.map(parent =>
          <p key={parent} className="text-xs text-[var(--cb-secondary)]">引用已有父表 {parent}</p>)}</td>
        <td>{stepKind[s.kind]} {s.name}</td><td>{statusText[s.status]}</td>
      </tr>)}</tbody>
    </table>
    <p className="text-xs text-[var(--cb-secondary)]">{new Date(report.completedAt).toLocaleString('zh-CN')} · 审计记录包含对象名称，导出后请妥善保管。</p>
  </>;
}
