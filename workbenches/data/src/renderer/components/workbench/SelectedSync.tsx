import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  comparisonLabels, syncSelectionLimit, type ComparedRow, type ComparisonPage, type ComparisonSummary,
  type ComparisonMapping, type ComparisonMatch, type SelectedSyncPreview,
} from '@host/src/shared/types/rowComparison';
import { Alert, Button, DialogBody, DialogFooter, Field, Input, Select } from '@host/src/renderer/design-system/index';
import { ComparisonRows, fieldLabel, fieldLabelParts } from './ComparisonRows';
import { OmittedColumns } from './ComparisonMappingEditor';
import { comparisonKeyCodec, mappedConversions } from '@host/src/shared/utils/comparisonConversion';

export type Selection = Map<string, ComparedRow>;
export const sameList = (items: string[], expected: string[]) => Array.isArray(items) && items.length === expected.length &&
  expected.every((item, i) => Object.hasOwn(items, i) && item === items[i]);

export function validPage(page: ComparisonPage, report: ComparisonSummary, selected: Selection) {
  if (!Array.isArray(page.rows) || !Array.isArray(page.rowIds) || page.rowIds.length !== page.rows.length ||
      Object.keys(page.rows).length !== page.rows.length) return false;
  const seen = new Set<string>();
  const deleting = !!report.deletion && !report.deletion.disabled;
  if (deleting ? (report.match.kind !== 'primary' || !!report.sync.disabled || !!report.excluded.length ||
    !Array.isArray(page.deleteIds) || page.deleteIds.length !== page.rows.length) : page.deleteIds !== undefined) return false;
  const columns = [...report.keys, ...report.fields];
  const codec = comparisonKeyCodec(report.mapping, report.keys);
  const conversions = mappedConversions(report.mapping);
  for (const name of report.ignored) conversions.delete(name);
  return page.rows.every((row, i) => {
    const id = page.rowIds[i];
    if (!row || !row.key || !Array.isArray(row.different)) return false;
    if (deleting) {
      const handle = page.deleteIds![i];
      if (row.status === 'right') {
        if (id !== null || row.left || !row.right || row.different.length || typeof handle !== 'string' ||
            !/^[a-f0-9]{64}$/.test(handle) || seen.has(handle) ||
            columns.some(k => !Object.hasOwn(row.right!,k) || row.right![k] === undefined) ||
            report.keys.some(k => !Object.hasOwn(row.key,k) || row.key[k] == null || row.key[k] !== row.right![k]) ||
            (selected.has(handle) && JSON.stringify(selected.get(handle)) !== JSON.stringify(row))) return false;
        seen.add(handle);
      } else if (handle !== null) return false;
    }
    if (report.match.kind === 'unique' && id !== null && row.status !== 'changed') return false;
    if (Object.keys(row.key).some(k => !report.keys.includes(k)) || row.different.some(k => !report.fields.includes(k)) ||
      [row.left, row.right].some(side => side && Object.keys(side).some(k => !columns.includes(k)))) return false;
    // The page carries the raw values. Compare them using the same target type
    // as the host before offering a converted field for an update.
    try {
      if (codec.rules.size) {
        const side = row.status === 'right' ? 'right' : 'left';
        if (!row[side] || report.keys.some(k => !Object.hasOwn(row.key, k) || row.key[k] !== row[side]![k])) return false;
        const identity = codec.id(row.key, side);
        if (row.status === 'changed' && (!row.right || codec.id(row.right, 'right') !== identity)) return false;
      }
      for (const [name, convert] of conversions) {
        const a = row.status === 'right' ? undefined : convert.left(row.left?.[name]);
        const b = row.status === 'left' ? undefined : convert.right(row.right?.[name]);
        if (row.different.includes(name) !== (row.status === 'changed' && a !== b)) return false;
      }
    } catch { return false; }
    if (id === null) return true;
    if (!id || typeof id !== 'string' || seen.has(id) || (row.status !== 'left' && row.status !== 'changed')) return false;
    seen.add(id);
    const previous = selected.get(id);
    if (previous && JSON.stringify(previous) !== JSON.stringify(row)) return false;
    const { left, right } = row;
    return !!left && report.keys.every(k => Object.hasOwn(row.key, k) && row.key[k] === left[k]) &&
      columns.every(k => Object.hasOwn(left, k) && left[k] !== undefined) &&
      (row.status === 'left' ? !right : !!right && (codec.rules.size > 0 || report.keys.every(k => row.key[k] === right[k])) &&
        columns.every(k => Object.hasOwn(right, k) && right[k] !== undefined) &&
        !!row.different.length);
  });
}

// The host owns the values and approvals. Only show a review that covers precisely the rows and fields chosen here.
export function validSyncPreview(plan: SelectedSyncPreview, report: ComparisonSummary, selected: Selection, fields: string[]) {
  const rows = [...selected];
  const insert = rows.filter(([, r]) => r.status === 'left').length;
  if (report.match.kind === 'unique' && (insert || plan.insert || rows.some(([, r]) => r.status !== 'changed'))) return false;
  const conversions = mappedConversions(report.mapping);
  function validConverted(item: SelectedSyncPreview['rows'][number], row: ComparedRow) {
    const names = item.fields.filter(name => conversions.has(name));
    if (!names.length) return !Object.hasOwn(item, 'converted');
    const values = item.converted;
    if (!Object.hasOwn(item, 'converted') || !values || typeof values !== 'object' || Array.isArray(values) ||
        Object.keys(values).length !== names.length) return false;
    try {
      return names.every(name => Object.hasOwn(values, name) &&
        Object.is(values[name], conversions.get(name)!.left(originalValue(item, row, name))));
    } catch { return false; }
  }
  return typeof plan.approval === 'string' && plan.approval.length > 0 && Number.isSafeInteger(plan.expiresAt) &&
    plan.production === report.sync.production && sameList(plan.fields, fields) && plan.insert === insert &&
    plan.update === rows.length - insert && Array.isArray(plan.rows) && plan.rows.length === rows.length &&
    rows.every(([id, row], i) => {
      const item = plan.rows[i];
      if (!item || item.id !== id) return false;
      if (row.status === 'left') {
        if (item.action !== 'insert' || !sameList(item.fields, [...report.keys, ...report.fields, ...report.ignored]))
          return false;
        const values = item.ignoredValues;
        return !!values && typeof values === 'object' && !Array.isArray(values) &&
          Object.keys(values).length === report.ignored.length && report.ignored.every(k => {
            const v = values[k];
            return Object.hasOwn(values, k) && (v === null || typeof v === 'string' || typeof v === 'boolean' ||
              (typeof v === 'number' && Number.isFinite(v)));
          }) && validConverted(item, row);
      }
      const expected = fields.filter(k => row.different.includes(k));
      return item.action === 'update' && !Object.hasOwn(item, 'ignoredValues') && expected.length > 0 &&
        sameList(item.fields, expected) && validConverted(item, row);
    });
}

function originalValue(item: SelectedSyncPreview['rows'][number], row: ComparedRow, name: string) {
  return item.action === 'insert' && Object.hasOwn(item.ignoredValues, name) ? item.ignoredValues[name] : row.left![name];
}

interface ChoicesProps {
  deleting: boolean;
  switchMode: () => void;
  report: ComparisonSummary;
  page: ComparisonPage;
  disabled: boolean;
  selected: Selection;
  setSelected: (rows: Selection) => void;
  fields: Set<string>;
  setFields: (fields: Set<string>) => void;
  unmatched: ComparedRow[];
}

export function SyncChoices({ report, page, disabled, selected, setSelected, fields, setFields, unmatched,
  deleting, switchMode }: ChoicesProps) {
  const business = report.match.kind === 'unique';
  const keyLabel = business ? '业务键' : '主键';
  if (report.sync.disabled) return <>
    <Alert tone="warning">{report.sync.disabled}</Alert>
    <ComparisonRows rows={page.rows} keyLabel={keyLabel} mapping={report.mapping} />
  </>;
  const handles = deleting ? page.deleteIds! : page.rowIds;
  const ids = handles.filter((id): id is string => id !== null);
  const visible = ids.filter(id => selected.has(id)).length;
  const all = ids.length > 0 && visible === ids.length;
  const remaining = syncSelectionLimit - selected.size;
  const full = ids.length - visible > remaining;
  const updates = [...selected.values()].filter(r => r.status === 'changed').length;
  function togglePage() {
    const next = new Map(selected);
    handles.forEach((id, i) => {
      if (!id) return;
      if (all) next.delete(id); else next.set(id, page.rows[i]);
    });
    if (next.size <= syncSelectionLimit) setSelected(next);
  }
  return <>
    <div className="space-y-2">
      <div className="cbui-row">
        {deleting ? <strong className="text-[var(--cb-danger)]">删除右方独有行</strong> : <strong>同步到右方</strong>}
        {report.sync.production && <strong className="text-[var(--cb-danger)]">生产环境</strong>}
        <span role="status">已选 {selected.size} / {syncSelectionLimit} 条 · 当前页外 {selected.size - visible} 条</span>
        <Button size="sm" disabled={disabled || !ids.length || full} onClick={togglePage}>
          {all ? '取消本页' : deleting ? '勾选本页待删行' : '选择本页'}
        </Button>
        <Button size="sm" disabled={disabled || !selected.size} onClick={() => setSelected(new Map())}>清空选择</Button>
        {report.deletion && !report.deletion.disabled && <Button size="sm" disabled={disabled || !!selected.size}
          title={selected.size ? '请先清空当前选择' : undefined} onClick={switchMode}>
          {deleting ? '返回新增和更新' : '选择右方独有行删除'}
        </Button>}
      </div>
      {report.deletion?.disabled && !business && <p>无法删除 · {report.deletion.disabled}</p>}
      <p>跨页和搜索保留勾选。{deleting ? '只删除勾选的右方独有行。清空选择后可以切换操作。'
        : business ? '只更新业务键匹配且值不同的记录，不新增或删除记录。'
        : '仅左方的行整行新增，值不同的行只更新勾选的差异字段。保留仅右方的行。'}</p>
      {!remaining ? <p>已达 {syncSelectionLimit} 条上限，请先取消部分选择。</p>
        : full && <p>本页超过剩余 {remaining} 个名额，请逐条选择。</p>}
      {!!updates && <fieldset disabled={disabled} className="min-w-0 space-y-2">
        <legend>更新字段 · 已选 {fields.size} / {report.fields.length}，仅影响 {updates} 条更新</legend>
        <div className="cbui-row max-h-28 overflow-auto">
          {report.fields.map(name => <label key={name} className="flex items-center gap-1 min-w-0 break-all">
            <input type="checkbox" aria-label={'更新字段 ' + name} checked={fields.has(name)} onChange={e => {
              const next = new Set(fields);
              if (e.target.checked) next.add(name); else next.delete(name);
              setFields(next);
            }} />{fieldLabel(name, report.mapping)}
          </label>)}
          <Button size="sm" onClick={() => setFields(new Set(report.fields))} disabled={fields.size === report.fields.length}>全选字段</Button>
          <Button size="sm" onClick={() => setFields(new Set())} disabled={!fields.size}>清空字段</Button>
        </div>
        {!!unmatched.length && <Alert tone="warning">
          有 {unmatched.length} 条更新未选中任何差异字段。请为每条更新至少勾选一个差异字段，或取消相应行。
          首条{keyLabel} {JSON.stringify(unmatched[0].key)}，差异字段 {unmatched[0].different.map(k => fieldLabel(k, report.mapping)).join('、')}。
        </Alert>}
      </fieldset>}
    </div>
    <ComparisonRows rows={page.rows} keyLabel={keyLabel} mapping={report.mapping} renderStatus={(row, i) => {
      const id = handles[i];
      if (!id) return comparisonLabels[row.status];
      const checked = selected.has(id);
      return <label className="flex items-center gap-1">
        <input type="checkbox" aria-label={(deleting ? '待删 ' : '同步 ') + JSON.stringify(row.key)} checked={checked}
          disabled={disabled || (!checked && !remaining)} onChange={() => {
            const next = new Map(selected);
            if (checked) next.delete(id); else next.set(id, row);
            setSelected(next);
          }}/>
        {comparisonLabels[row.status]}
      </label>;
    }} />
  </>;
}

function value(data: unknown) {
  if (data === null) return 'NULL';
  if (data instanceof Uint8Array) return '0x' + [...data].map(n => n.toString(16).padStart(2, '0')).join('');
  return JSON.stringify(data);
}

interface ReviewProps {
  plan: SelectedSyncPreview;
  match: ComparisonMatch;
  mapping: ComparisonMapping;
  ignored: string[];
  left: string;
  right: string;
  table: string;
  selected: Selection;
  progress: string;
  stop: React.ReactNode;
  message: React.ReactNode;
  edit: () => void;
  apply: (name: string) => void;
}

export function SyncReview({ plan, match, mapping, ignored, left, right, table, selected, progress, stop, message, edit, apply }: ReviewProps) {
  const keyLabel = match.kind === 'unique' ? '业务键' : '主键';
  const [index, setIndex] = useState(0);
  const [checked, setChecked] = useState(false);
  const [name, setName] = useState('');
  const heading = useRef<HTMLHeadingElement>(null);
  const item = plan.rows[index];
  const row = selected.get(item.id)!;
  const adding = item.action === 'insert';
  const hasIgnored = plan.rows.some(r => r.action === 'insert' && Object.keys(r.ignoredValues).length > 0);
  const converted = useMemo(() => new Set(plan.rows.flatMap(r => Object.keys(r.converted ?? {}))), [plan]);
  useLayoutEffect(() => { heading.current?.focus(); }, []);
  return <>
    <DialogBody>
      <div className="cbui-stack text-xs break-all">
        <h3 tabIndex={-1} ref={heading} className="font-semibold text-sm">
          核对同步 · 新增 {plan.insert} · 更新 {plan.update}
          {plan.production && <strong className="ml-2 text-[var(--cb-danger)]">生产环境</strong>}
        </h3>
        <div className="space-y-1">
          <p>左方来源 · {left}</p>
          <p>右方目标 · <strong>{right}</strong></p>
          {match.kind === 'unique' && <p>业务键 {match.fields.map(k => fieldLabel(k, mapping)).join('、')} · 左方唯一索引 {match.leftIndex} · 右方唯一索引 {match.rightIndex}</p>}
          {mapping.kind === 'pairs' && match.kind === 'primary' &&
            <p>主键 {Object.keys(row.key).map(k => fieldLabel(k, mapping)).join('、')}</p>}
          {mapping.kind === 'partial' && <>
            <OmittedColumns omitted={mapping.omitted} />
            {!!ignored.length && <p>已忽略 {ignored.length} 列：{ignored.map(k => fieldLabel(k, mapping)).join('、')}</p>}
            <p>未映射列与已忽略的映射列均不会写入。</p>
          </>}
          {converted.size > 0 && <p>本次类型转换 · {[...converted].map(k => fieldLabel(k, mapping)).join('、')}</p>}
        </div>
        <Alert tone="warning">将提交全部 {plan.rows.length} 条勾选记录，包括其他页和搜索隐藏的记录。
          {match.kind === 'unique' ? '只写入勾选的差异字段，不修改业务键或主键，不新增或删除记录。'
            : '仅左方整行新增，更新只写入下方列出的差异字段，不删除记录。'}
          {hasIgnored && <strong>整行新增仍写入忽略列，请逐条核对下方标注的值。</strong>}
          {plan.production && ' 生产环境还需在系统弹窗确认。'}
        </Alert>
        {message}
        <div className="cbui-row">
          <Button size="sm" disabled={!index} onClick={() => setIndex(index - 1)}>上一条</Button>
          <Select size="sm" className="max-w-44" aria-label="核对同步记录" value={index}
            onChange={e => setIndex(Number(e.target.value))}>
            {plan.rows.map((r, i) => <option key={r.id} value={i}>
              {i + 1} / {plan.rows.length} · {r.action === 'insert' ? '整行新增' : '更新'}
            </option>)}
          </Select>
          <Button size="sm" disabled={index + 1 === plan.rows.length} onClick={() => setIndex(index + 1)}>下一条</Button>
        </div>
        <p className="select-text font-mono-code">完整{keyLabel} {JSON.stringify(row.key)}</p>
        {item.action === 'update' && mapping.kind !== 'names' &&
          mapping.pairs.some(p => p.conversion && Object.hasOwn(row.key, p.left)) &&
          <p className="select-text font-mono-code">右方{keyLabel}原值 {JSON.stringify(Object.fromEntries(
            mapping.pairs.filter(p => Object.hasOwn(row.key, p.left)).map(p => [p.right, row.right![p.left]])
          ))}</p>}
        <table className="cbui-table table-fixed" aria-label="同步写入值">
          <thead><tr>
            <th className="w-1/4">{mapping.kind !== 'names' ? '左方列 → 右方写入列' : '写入字段'}</th>
            <th>右方原值</th>
            {item.converted ? <><th>左方原值</th><th>拟写值</th></> : <th>左方新值</th>}
          </tr></thead>
          <tbody>{item.fields.map(k => {
            const ignored = item.action === 'insert' && Object.hasOwn(item.ignoredValues, k);
            const source = originalValue(item, row, k);
            const [label, types] = fieldLabelParts(k, mapping);
            return <tr key={k}>
              <td className="[word-break:normal] [overflow-wrap:anywhere]">{label}
                {types && <span className="block text-[var(--cb-secondary)]">{types}</span>}
                {ignored && <strong className="block text-[var(--cb-danger)]">忽略列</strong>}
              </td>
              <td className="select-text font-mono-code whitespace-pre-wrap">{adding ? '无此主键' : value(row.right![k])}</td>
              <td className="select-text font-mono-code whitespace-pre-wrap">{value(source)}</td>
              {item.converted && <td className="select-text font-mono-code whitespace-pre-wrap">
                {value(Object.hasOwn(item.converted, k) ? item.converted[k] : source)}
              </td>}
            </tr>;
          })}</tbody>
        </table>
        {!progress && (plan.production ? <Field label={'输入完整目标表名 ' + table + ' *'}
          error={name && name !== table ? '请按原样输入表名，区分大小写。' : undefined}>
          <Input mono required autoComplete="off" spellCheck={false} value={name} onChange={e => setName(e.target.value)}/>
        </Field> : <label className="cbui-row"><input type="checkbox" checked={checked} onChange={e => setChecked(e.target.checked)}/>
          已核对右方目标、{keyLabel}和写入值
        </label>)}
      </div>
    </DialogBody>
    <DialogFooter>
      {progress ? stop : <>
        <Button onClick={edit}>调整选择</Button>
        <Button variant={plan.production ? 'danger' : 'primary'} disabled={plan.production ? name !== table : !checked}
          onClick={() => apply(plan.production ? name : table)}>确认同步 {plan.rows.length} 行</Button>
      </>}
    </DialogFooter>
  </>;
}
