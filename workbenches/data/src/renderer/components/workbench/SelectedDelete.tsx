import { useLayoutEffect, useRef, useState } from 'react';
import { comparisonRightName, type ComparisonSummary, type SelectedDeletePreview } from '@host/src/shared/types/rowComparison';
import { Alert, Button, DialogBody, DialogFooter, Field, Input, Select } from '@host/src/renderer/design-system/index';
import type { Selection } from './SelectedSync';

export function validDeletePreview(plan: SelectedDeletePreview, report: ComparisonSummary, selected: Selection) {
  if (!report.deletion || report.deletion.disabled || report.match.kind !== 'primary' || report.sync.disabled ||
      report.excluded.length || plan.production !== report.sync.production || !Array.isArray(plan.rows) ||
      !selected.size || plan.rows.length !== selected.size || typeof plan.approval !== 'string' || !plan.approval ||
      !Number.isSafeInteger(plan.expiresAt)) return false;
  const names = [...report.keys, ...report.fields, ...report.ignored];
  return [...selected].every(([id, row], index) => {
    const item = plan.rows[index];
    if (!item || item.id !== id || row.status !== 'right' || row.left || !row.right ||
        !item.original || typeof item.original !== 'object' || Array.isArray(item.original) ||
        Object.keys(item.original).length !== names.length) return false;
    return names.every(name => {
      const actual = comparisonRightName(report.mapping, name);
      const v = item.original[actual];
      return Object.hasOwn(item.original, actual) && (v === null || typeof v === 'string' || typeof v === 'boolean' ||
        (typeof v === 'number' && Number.isFinite(v))) && (report.ignored.includes(name) || v === row.right![name]);
    });
  });
}

type Props = {
  plan: SelectedDeletePreview;
  report: ComparisonSummary;
  left: string;
  right: string;
  table: string;
  progress: string;
  stop: React.ReactNode;
  message: React.ReactNode;
  edit: () => void;
  apply: (name: string) => void;
};

export function DeleteReview({ plan, report, left, right, table, progress, stop, message, edit, apply }: Props) {
  const heading = useRef<HTMLHeadingElement>(null);
  const [index, setIndex] = useState(0);
  const [name, setName] = useState('');
  const [checked, setChecked] = useState(false);
  const rows = plan.rows;
  const fields = [...report.keys, ...report.fields, ...report.ignored];
  const physical = (key: string) => comparisonRightName(report.mapping, key);
  const keyLabel = (row: SelectedDeletePreview['rows'][number]) =>
    report.keys.map(k => physical(k) + '=' + JSON.stringify(row.original[physical(k)])).join(' · ');
  useLayoutEffect(() => { heading.current?.focus(); }, []);
  return <>
    <DialogBody>
      <div className="cbui-stack text-xs break-all">
        <h3 tabIndex={-1} ref={heading} className="font-semibold text-sm">
          核对删除 · 仅右方 {rows.length} 行
          {plan.production && <strong className="ml-2 text-[var(--cb-danger)]">生产环境</strong>}
        </h3>
        <div className="space-y-1">
          <p>左方核验 · {left}</p>
          <p>右方删除 · <strong>{right}</strong></p>
        </div>
        <Alert tone="warning">将永久删除所有勾选记录，包括其他页和搜索隐藏的记录。对比时忽略的列也会随整行删除。
          提交前会重新检查左方主键和右方整行原值。两端无法同时锁定，请暂停并发写入。</Alert>
        {message}
        <div className="cbui-row">
          <Button size="sm" disabled={!index} onClick={() => setIndex(index - 1)}>上一条</Button>
          <Select size="sm" aria-label="核对待删记录" className="max-w-72" value={index}
            onChange={e => setIndex(Number(e.target.value))}>
            {rows.map((row,i) => <option key={row.id} value={i}>
              {i + 1} / {rows.length} · {keyLabel(row).slice(0,120)}
            </option>)}
          </Select>
          <Button size="sm" disabled={index + 1 === rows.length} onClick={() => setIndex(index + 1)}>下一条</Button>
        </div>
        <p className="select-text font-mono-code">完整主键 {keyLabel(rows[index])}</p>
        <table className="w-full table-fixed text-left select-text">
          <thead><tr><th className="w-1/3">右方列名</th><th>即将删除的原值</th></tr></thead>
          <tbody>{fields.map(k => {
            const value = rows[index].original[physical(k)];
            return <tr key={k}>
              <td className="py-1 align-top">{physical(k)}{report.keys.includes(k) ? ' · 主键' :
                report.ignored.includes(k) ? ' · 对比时已忽略' : ''}</td>
              <td className="py-1 font-mono-code">{value === null ? 'NULL' : JSON.stringify(value)}</td>
            </tr>;
          })}</tbody>
        </table>
        {!progress && <>
          <Field label={'输入完整目标表名 ' + table + ' *'}
            error={name && name !== table ? '请按原样输入右方表名，区分大小写。' : undefined}>
            <Input mono required autoComplete="off" spellCheck={false} value={name} onChange={e => setName(e.target.value)}/>
          </Field>
          <label className="cbui-row"><input type="checkbox" checked={checked} onChange={e => setChecked(e.target.checked)}/>
            已核对全部 {rows.length} 行，确认删除后无法撤销
          </label>
        </>}
      </div>
    </DialogBody>
    <DialogFooter>
      {progress ? stop : <>
        <Button onClick={edit}>调整选择</Button>
        <Button variant="danger" disabled={name !== table || !checked}
          onClick={() => apply(name)}>确认删除 {rows.length} 行</Button>
      </>}
    </DialogFooter>
  </>;
}
