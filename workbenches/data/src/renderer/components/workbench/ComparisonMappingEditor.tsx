import { useLayoutEffect, useRef, useState } from 'react';
import type {
  ComparisonColumn, ComparisonMapping, ComparisonMappingChoices, ComparisonPair, ComparisonSummary,
} from '@host/src/shared/types/rowComparison';
import { Alert, Button, DialogBody, DialogFooter, Select } from '@host/src/renderer/design-system/index';
import { canPairColumns as compatible } from '@host/src/shared/types/rowComparison';
import { conversionFor, isKeyConversion, sameConversion } from '@host/src/shared/utils/comparisonConversion';

type CustomMapping = Exclude<ComparisonMapping, { kind: 'names' }>;
type Mode = CustomMapping['key'] | 'partial';
type Omitted = Extract<CustomMapping, {kind: 'partial'}>['omitted'];
const present = (v: unknown) => typeof v === 'string' && !!v.trim();
const columns = (all: ComparisonColumn[], mode: Mode) =>
  mode === 'primary' ? all : all.filter(c => !c.primaryKey);

export function OmittedColumns({ omitted }: { omitted: Omitted }) {
  return <div className="max-h-28 overflow-auto break-all select-text">
    <p>左方未映射 {omitted.left.join('、') || '无'}</p>
    <p>右方未映射 {omitted.right.join('、') || '无'}</p>
  </div>;
}

export function validMappingChoices(source: ComparisonMappingChoices) {
  return ['mysql','postgresql','sqlite'].includes(source.engine) && present(source.stamp) && [source.left, source.right].every(side =>
    Array.isArray(side) && side.length > 0 && side.every(col => col && present(col.name) &&
      present(col.type) && typeof col.primaryKey === 'boolean') &&
    new Set(side.map(col => col.name)).size === side.length);
}

export function matchesMapping(report: ComparisonSummary, expected: ComparisonMapping) {
  const actual = report.mapping;
  if (expected.kind === 'names') return actual?.kind === 'names';
  if (actual?.kind !== expected.kind || actual.stamp !== expected.stamp || actual.key !== expected.key ||
      !Array.isArray(actual.pairs) || actual.pairs.length !== expected.pairs.length ||
      report.excluded.length || report.match.kind !== expected.key) return false;
  if (expected.kind === 'partial' && (actual.kind !== 'partial' || !report.fields.length ||
      JSON.stringify(actual.omitted?.left) !== JSON.stringify(expected.omitted.left) ||
      JSON.stringify(actual.omitted?.right) !== JSON.stringify(expected.omitted.right))) return false;
  const names = new Set([...report.keys, ...report.fields, ...report.ignored]);
  return expected.pairs.length === names.size && expected.pairs.every(({ left, right, conversion }, i) => {
    const pair = actual.pairs[i];
    return pair?.left === left && pair.right === right && names.has(left) &&
      Object.hasOwn(pair, 'conversion') === !!conversion && sameConversion(pair.conversion, conversion) &&
      (!conversion || !report.keys.includes(left) || isKeyConversion(conversion));
  });
}

interface Props {
  source: ComparisonMappingChoices;
  mapping: ComparisonMapping;
  mode: Mode;
  left: string;
  right: string;
  cancel: () => void;
  apply: (next: CustomMapping) => void;
}

export function ComparisonMappingEditor({ source, mapping, mode, left, right, cancel, apply }: Props) {
  const [key, setKey] = useState<Mode>(mapping.kind === 'partial' ? 'partial' : mode);
  const [confirmed, setConfirmed] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => { heading.current?.focus(); }, []);
  const stale = mapping.kind !== 'names' && mapping.stamp !== source.stamp;
  const partial = key === 'partial';
  const [allow, setAllow] = useState(() => !stale && mapping.kind !== 'names' && mapping.pairs.some(p => !!p.conversion));
  const [typesConfirmed, setTypesConfirmed] = useState(false);
  function clearApprovals() {
    setConfirmed(false);
    setTypesConfirmed(false);
  }
  // Keep real column names as option values, even when a column happens to be called "skip".
  let skip = 'skip';
  while (source.right.some(c => c.name === skip)) skip += '_';
  function suggestions(key: Mode) {
    const targets = new Map(columns(source.right, key).map(col => [col.name, col]));
    const defaults = new Map<string, string>();
    for (const col of columns(source.left, key)) {
      const target = targets.get(col.name);
      if (target && compatible(col, target)) defaults.set(col.name, target.name);
    }
    return defaults;
  }
  const [selection, setSelection] = useState(() => {
    if (mapping.kind === 'names' || stale) return suggestions(key);
    const initial = new Map(mapping.pairs.map(p => [p.left, p.right]));
    if (mapping.kind === 'partial') mapping.omitted.left.forEach(name => initial.set(name, skip));
    return initial;
  });
  const from = columns(source.left, key);
  const to = columns(source.right, key);
  const chosen = new Set(selection.values());
  chosen.delete(skip);
  const targets = new Map(to.map(c => [c.name, c]));
  const convert = (a: ComparisonColumn, b: ComparisonColumn) =>
    allow ? conversionFor(source.engine, a, b) : undefined;
  const pairs: ComparisonPair[] = [];
  for (const col of from) {
    const target = targets.get(selection.get(col.name) ?? '');
    if (!target) continue;
    const pair = { left: col.name, right: target.name };
    if (compatible(col, target)) pairs.push(pair);
    else {
      const conversion = convert(col, target);
      if (conversion) pairs.push({ ...pair, conversion });
    }
  }
  const changes = pairs.filter(p => p.conversion);
  const omitted = {
    left: from.filter(c => selection.get(c.name) === skip).map(c => c.name),
    right: to.filter(c => !chosen.has(c.name)).map(c => c.name),
  };
  const decided = pairs.length + omitted.left.length === from.length;
  const primaryCount = (side: ComparisonColumn[]) => side.filter(c => c.primaryKey).length;
  const error = !primaryCount(source.left) || !primaryCount(source.right) ? '两表均需主键。' :
    !partial && from.length !== to.length ? '两侧参与映射的列数不同。' :
    !from.length || !to.length ? '两侧都需有可映射的非主键列。' :
    key === 'primary' && primaryCount(from) !== primaryCount(to) ? '两表主键列数必须相同。' :
    partial && decided && !omitted.left.length && !omitted.right.length ? '没有未映射列，请改用完整业务键映射。' :
    partial && decided && pairs.length < 2 ? '至少要映射完整业务键和一个非键字段。' : '';
  const complete = !error && decided && chosen.size === pairs.length && (partial || !omitted.left.length);
  const ready = complete && (!partial || confirmed) && (!changes.length || typesConfirmed);
  function save() {
    if (!ready) return;
    if (key !== 'partial') apply({ kind: 'pairs', key, stamp: source.stamp, pairs });
    else apply({ kind: 'partial', key: 'unique', stamp: source.stamp, pairs, omitted });
  }

  return <>
    <DialogBody>
      <div className="cbui-stack text-xs break-all">
        <h3 tabIndex={-1} ref={heading} className="font-semibold text-sm">字段映射</h3>
        <div className="space-y-1">
          <p>左方 · {left}</p>
          <p>右方 · {right}</p>
        </div>
        <div className="cbui-row">
          <Select size="sm" aria-label="映射匹配方式" className="max-w-44" value={key}
            onChange={e => {
              const mode = e.target.value as Mode;
              setKey(mode);
              setAllow(false);
              clearApprovals();
              setSelection(suggestions(mode));
            }}>
            <option value="primary">按主键映射</option>
            <option value="unique">按业务键映射</option>
            <option value="partial">局部映射（业务键）</option>
          </Select>
          <span>左方 {from.length} 列 · 右方 {to.length} 列 · 已对应 {chosen.size} 列</span>
          <label className="cbui-row">
            <input type="checkbox" checked={allow} onChange={e => {
              if (!e.target.checked) {
                const next = new Map(selection);
                changes.forEach(pair => next.delete(pair.left));
                setSelection(next);
              }
              clearApprovals();
              setAllow(e.target.checked);
            }} />
            允许类型转换
          </label>
        </div>
        <p>{key === 'primary' ? '完整映射两侧所有列，主键只对应主键。'
          : partial ? '请映射完整业务唯一键和至少一个非键字段，其他左方列请选择“跳过”。两侧主键均不参与。应用后需加载并选择业务键。'
          : '两侧主键均不参与，请映射全部非主键列。应用后需加载并选择业务键。'}
          每列只能使用一次。切换方式会重置选择，只预选同名同类型的列。</p>
        {allow && <p>请手动选择可转换的列。按右方类型比较和写入，匹配键仅允许双向无损的整数或文本转换。
          {source.engine !== 'sqlite' && '定点数不舍入。'}</p>}
        {changes.some(p=>p.conversion?.kind==='temporal') &&
          <p>仅调整小数秒位数，不转换时区。缩短精度时只能移除末尾的零。</p>}
        {stale && <Alert tone="warning">表结构已变化，请重新核对映射。</Alert>}
        {error && <Alert tone="danger">{error}请调整映射或返回选表。</Alert>}
        <table className="cbui-table table-fixed" aria-label="字段映射">
          <thead><tr><th className="w-2/5">左方列</th><th>右方列</th></tr></thead>
          <tbody>{from.map(col => {
            const candidates = to.filter(target => compatible(col, target) || convert(col, target));
            const value = selection.get(col.name) ?? '';
            const conversion = changes.find(pair => pair.left === col.name)?.conversion;
            return <tr key={col.name}>
              <td>
                <div className="font-mono-code">{col.name}</div>
                <div className="text-[var(--cb-secondary)]">{col.type}{col.primaryKey && ' · 主键'}</div>
              </td>
              <td>
                {partial || candidates.length ? <Select size="sm" className="w-full min-w-0" aria-label={'右方列 ' + col.name}
                  value={value} onChange={e => {
                    const next = new Map(selection);
                    if (e.target.value) next.set(col.name, e.target.value); else next.delete(col.name);
                    clearApprovals();
                    setSelection(next);
                  }}>
                  <option value="">请选择对应列</option>
                  {partial && <option value={skip}>跳过</option>}
                  {candidates.map(c => <option key={c.name} value={c.name} disabled={value !== c.name && chosen.has(c.name)}>
                    {c.name} · {c.type}{c.primaryKey && ' · 主键'}{!compatible(col, c) && ' · 转换'}
                  </option>)}
                </Select> : <span className="text-[var(--cb-danger)]">{allow ? '没有可对应的右方列' : '没有类型和主键属性相同的列'}</span>}
                {partial && !candidates.length && <p>{allow ? '没有可对应的右方列，请跳过。' : '没有同类型的右方列，请跳过。'}</p>}
                {value && value !== skip && <div className="font-mono-code mt-1">{col.name} → {value}</div>}
                {conversion && <strong>类型变化 · {conversion.from} → {conversion.to}</strong>}
              </td>
            </tr>;
          })}</tbody>
        </table>
        {changes.length > 0 && <label className="cbui-row">
          <input type="checkbox" aria-label="已核对类型变化" disabled={!complete} checked={typesConfirmed}
            onChange={e => setTypesConfirmed(e.target.checked)} />
          已核对类型变化（{changes.length} 列）
        </label>}
        {partial && <>
          <OmittedColumns omitted={omitted} />
          <p>仅更新已匹配行中勾选的差异字段，不新增或删除记录。未映射列不参与对比或更新。</p>
          <label className="cbui-row">
            <input type="checkbox" aria-label="确认未映射列" disabled={!complete} checked={confirmed}
              onChange={e => setConfirmed(e.target.checked)} />
            已核对两侧未映射列
          </label>
        </>}
        <p className="text-[var(--cb-secondary)]">应用后会清空原匹配键、忽略列、差异和勾选。</p>
      </div>
    </DialogBody>
    <DialogFooter>
      <Button onClick={cancel}>取消映射</Button>
      <Button variant="primary" disabled={!ready} onClick={save}>应用映射</Button>
    </DialogFooter>
  </>;
}
