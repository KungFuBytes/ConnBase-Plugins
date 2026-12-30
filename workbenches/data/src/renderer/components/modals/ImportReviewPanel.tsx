import React, { useState } from 'react';
import type { ImportReview, ImportSelection } from '@host/src/shared/types/workspace';
import { reviewLabels as labels } from '../../../shared/utils/importMapping';
import { Alert, Button, DialogBody, DialogFooter } from '@host/src/renderer/design-system/index';
import { excelLocation } from './ExcelSheets';

const value = (v: unknown) => v === null ? 'NULL' : JSON.stringify(v);
const id = (position: number, field: string) => JSON.stringify([position, field]);

interface Props {
  review: ImportReview;
  matchFields: string[];
  writeRestriction: string;
  busy: boolean;
  error: string;
  onClose: () => void;
  onReset?: () => void;
  onExport: (selection: ImportSelection[]) => void;
  onSubmit: (action: 'update' | 'recheck', selection: ImportSelection[]) => void;
}

export function ImportReviewPanel({ review, matchFields, writeRestriction, busy, error, onClose, onSubmit, onExport, onReset }: Props) {
  const [checked, setChecked] = useState(new Set<string>());
  const [page, setPage] = useState(0);
  const count = new Map<string, number>();
  const byField = new Map<string, string[]>();
  const selection: ImportSelection[] = [];
  for (const row of review.rows) {
    count.set(row.status, (count.get(row.status) ?? 0) + 1);
    if (row.status !== 'changed') continue;
    const fields: string[] = [];
    for (const { field } of row.cells) {
      if (!byField.has(field)) byField.set(field, []);
      const key = id(row.position, field);
      byField.get(field)!.push(key);
      if (checked.has(key)) fields.push(field);
    }
    if (fields.length) selection.push({ position: row.position, fields });
  }
  function toggle(keys: string[], add: boolean) {
    setChecked(previous => {
      const next = new Set(previous);
      for (const key of keys) add ? next.add(key) : next.delete(key);
      return next;
    });
  }
  const pages = Math.ceil(review.rows.length / 50);
  return <>
    <DialogBody>
      <div className="cbui-stack text-[13px]">
        <div className="cbui-row break-all">
          <strong>{review.match.kind === 'primary' ? '完整主键' : '唯一索引 · ' + review.match.index}</strong>
          <span>匹配列 · {matchFields.join('、')}</span>
          {onReset && <Button className="ml-auto" size="sm" disabled={busy} onClick={onReset}>重新选择文件</Button>}
        </div>
        <div className="cbui-row" role="status">
          <strong>共 {review.rows.length} 条</strong>
          {Object.entries(labels).map(([key, label]) => count.has(key) && <span key={key}>{label} {count.get(key)}</span>)}
        </div>
        {writeRestriction && <Alert tone="warning">{writeRestriction}</Alert>}
        {count.has('conflict') && <Alert tone="warning">冲突行已排除，本次未写入。请确认其余行。</Alert>}
        {error && <Alert tone="danger">{error}</Alert>}
        <div className="cbui-row">
          {byField.size > 0 && <span>跨页勾选字段</span>}
          {[...byField].map(([field, keys]) => (
            <label key={field} className="cbui-row">
              <input type="checkbox" aria-label={`勾选所有 ${field}`} disabled={busy} checked={keys.every(key => checked.has(key))}
                onChange={e => toggle(keys, e.target.checked)} />
              {field}（{keys.length}）
            </label>
          ))}
        </div>
        <div className="max-h-[48vh] overflow-auto">
          <table className="cbui-table min-w-[600px]">
            <thead className="sticky top-0"><tr><th>{review.rows[0]?.source ? '工作表 · 行号' : '行号'}</th><th>匹配键</th><th>状态</th><th>字段 · 数据库旧值 → 文件拟写值</th></tr></thead>
            <tbody>
              {review.rows.slice(page * 50, (page + 1) * 50).map(row => (
                <tr key={row.position}>
                  <td className="max-w-48 break-all">{row.source ? excelLocation(row.source) : row.position}</td>
                  <td className="max-w-52 font-mono break-all whitespace-pre-wrap">{Object.entries(row.matchValues).map(([k, v]) => `${k}=${value(v) ?? '缺失'}`).join('、')}</td>
                  <td>{labels[row.status]}</td>
                  <td className="max-w-80">
                    {row.reason || row.cells.map(({ field, original, proposed }) => {
                      const key = id(row.position, field);
                      return (
                        <label className="cbui-row py-1" key={key}>
                          <input type="checkbox" aria-label={(row.source ? excelLocation(row.source) : `第 ${row.position} 行`) + ' ' + field} disabled={busy}
                            checked={checked.has(key)} onChange={e => toggle([key], e.target.checked)} />
                          <span className="font-mono whitespace-pre-wrap">{field} · {value(original)} → {value(proposed)}</span>
                        </label>
                      );
                    })}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {pages > 1 && <div className="cbui-row">
          <Button size="sm" disabled={page === 0} onClick={() => setPage(page - 1)}>上一页</Button>
          <span>{page + 1} / {pages}</span>
          <Button size="sm" disabled={page + 1 === pages} onClick={() => setPage(page + 1)}>下一页</Button>
        </div>}
        <p className="text-xs text-[var(--cb-secondary)]">{writeRestriction
          ? '勾选结果用于复核与导出，不写入数据库。'
          : '只更新勾选的差异。未匹配行不新增，未勾选的字段保持原值。'}</p>
      </div>
    </DialogBody>
    <DialogFooter>
      <Button disabled={busy} onClick={() => onExport(selection)}>导出差异报告</Button>
      <Button disabled={busy} onClick={onClose}>关闭</Button>
      <Button disabled={busy || !selection.length} onClick={() => onSubmit('recheck', selection)}>复核已选</Button>
      <Button variant="primary" busy={busy} disabled={!selection.length || !!writeRestriction}
        onClick={() => onSubmit('update', selection)}>确认更新 {selection.length} 条</Button>
    </DialogFooter>
  </>;
}
