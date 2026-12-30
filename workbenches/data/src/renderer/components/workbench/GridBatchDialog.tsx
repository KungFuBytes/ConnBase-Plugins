import { isProduction } from '@host/src/shared/utils/production';
import React, { useLayoutEffect, useRef, useState } from 'react';
import { Replace } from 'lucide-react';
import type { ColumnMeta } from '@host/src/shared/types/database';
import { formatError } from '@host/src/shared/utils/formatters';
import { Alert, Button, Dialog, DialogBody, DialogFooter, Field, Input, Select } from '@host/src/renderer/design-system/index';
import { getApi } from '@host/src/renderer/services/api';
import { useAppStore } from '@host/src/renderer/store/useAppStore';
import {
  batchLimit, batchModes, batchValue, previewBatch, scopeIssue, submitBatch,
  type BatchMode, type BatchPreview, type BatchTarget,
} from './gridBatch';

interface Props {
  target: BatchTarget;
  revision?: string;
  columns: ColumnMeta[];
  where: string;
  total: number;
  onApplied: (count: number) => void;
  onClose: () => void;
}

const pageSize = 20;
const display = (value: unknown) => value === null ? 'NULL' : JSON.stringify(value);

export function GridBatchDialog({ target, revision, columns, where, total, onApplied, onClose }: Props) {
  const id = target.connectionId;
  const config = useAppStore(s => s.connections.find(c => c.id === id));
  const session = useAppStore(s => s.statuses[id]);
  const initial = useRef({ session, env: config?.env });
  const valid = (state: ReturnType<typeof useAppStore.getState>) => {
    const current = state.connections.find(c => c.id === id);
    return !!current && !current.readOnly && current.updatedAt === revision &&
      current.env === initial.current.env && state.statuses[id]?.status === 'connected' &&
      state.statuses[id] === initial.current.session;
  };
  const production = isProduction(config,target.database);
  const eligible = columns.filter(c => !c.primaryKey && !c.autoIncrement);
  const [field, setField] = useState(eligible.length === 1 ? eligible[0].name : '');
  const selected = eligible.find(c => c.name === field);
  const [mode, setMode] = useState<BatchMode>('text');
  const [raw, setRaw] = useState('');
  const [plan, setPlan] = useState<BatchPreview>();
  const [page, setPage] = useState(0);
  const [error, setError] = useState('');
  const [confirmed, setConfirmed] = useState('');
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const mounted = useRef(true);
  const fieldFocus = useRef<HTMLSelectElement>(null);
  const review = useRef<HTMLDivElement>(null);
  const warning = useRef<HTMLDivElement>(null);
  const current = () => mounted.current && valid(useAppStore.getState());
  const issue = !valid(useAppStore.getState()) ? '连接已变化，请关闭并刷新源表。' :
    !eligible.length ? '没有可修改的非主键列。' : scopeIssue(total);
  const needsValue = mode === 'text' || mode === 'integer';
  const count = plan?.mutations.length ?? 0;
  const start = page * pageSize;
  const label = [config?.name, target.database, target.schema, target.table].filter(Boolean).join(' / ');

  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useLayoutEffect(() => {
    if (error) warning.current?.focus();
    else if (plan) review.current?.focus();
  }, [plan, error]);

  function revise() {
    setPlan(undefined);
    setPage(0);
    setConfirmed('');
    setError('');
  }

  async function run() {
    if (saving.current || !selected || issue || !current() || (plan && (!count || confirmed !== target.table))) return;
    saving.current = true;
    setBusy(true);
    setError('');
    try {
      if (plan) {
        const affected = await submitBatch(getApi().sql, plan, current);
        if (mounted.current) onApplied(affected);
      } else {
        const result = await previewBatch(getApi().sql, {
          target, columns, where, total, field, value: batchValue(mode, raw),
        });
        if (current()) setPlan(result);
      }
    } catch (err) {
      if (!mounted.current) return;
      revise();
      setError(formatError(err));
    } finally {
      saving.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  const close = () => { if (!saving.current) onClose(); };
  return (
    <Dialog open title="按条件批改" width={760} icon={<Replace size={16} />} onClose={close} initialFocusRef={fieldFocus}>
      <DialogBody>
        <div className="cbui-stack text-[13px]">
          <div className="break-all">
            {production && <span className="cbui-badge mr-2" data-tone="danger">生产环境</span>}{label}
          </div>
          <pre className="cbui-code max-h-28 overflow-auto">WHERE {where}</pre>
          {issue ? <Alert tone="warning">{issue}</Alert> : !plan ? <>
            <p>匹配 {total} 行，包含其他页。一次最多核对 {batchLimit} 行。</p>
            <fieldset className="grid grid-cols-1 sm:grid-cols-3 gap-3 min-w-0" disabled={busy}>
              <Field label="修改列">
                <Select ref={fieldFocus} value={field} onChange={e => {
                  revise(); setField(e.target.value); setMode('text'); setRaw('');
                }}>
                  <option disabled value="">请选择</option>
                  {eligible.map(c => <option key={c.name} value={c.name}>{c.name} · {c.type}</option>)}
                </Select>
              </Field>
              <Field label="新值类型">
                <Select disabled={!selected} value={mode} onChange={e => {
                  revise(); setMode(e.target.value as BatchMode); setRaw('');
                }}>
                  {Object.entries(batchModes).map(([id,label]) => <option key={id} value={id}
                    disabled={id === 'null' && !selected?.nullable}>{label}</option>)}
                </Select>
              </Field>
              {needsValue && <Field label="统一新值">
                <Input mono value={raw} disabled={!selected} autoComplete="off" onChange={e => { revise(); setRaw(e.target.value); }} />
              </Field>}
            </fieldset>
            <p className="text-xs text-[var(--cb-secondary)]">按字面值写入。目标列可能转换类型，编号和金额请核对列类型与精度。</p>
          </> : <>
            <Alert ref={review} tabIndex={-1} tone={production ? 'danger' : 'info'}>
              匹配 {total} 行，拟修改 {count} 行，跳过 {total - count} 行相同值。仅更改「{plan.input.field}」。
            </Alert>
            {!!count && <>
              <div className="overflow-auto max-h-[35vh]">
                <table className="cbui-table table-fixed min-w-[430px]">
                  <thead className="sticky top-0">
                    <tr><th>完整主键</th><th>原值</th><th>拟写值</th></tr>
                  </thead>
                  <tbody>{plan.mutations.slice(start, start + pageSize).map((m,i) => (
                    <tr key={start + i}>{[m.primaryKeys,m.originalValues[plan.input.field],plan.input.value].map((v,j) =>
                      <td key={j}><pre className="font-mono-code whitespace-pre-wrap break-all max-h-28 overflow-auto">{display(v)}</pre></td>
                    )}</tr>
                  ))}</tbody>
                </table>
              </div>
              {count > pageSize && <div className="cbui-row justify-end text-xs">
                <span>拟修改 {start + 1}–{Math.min(start + pageSize, count)} / {count}</span>
                <Button size="sm" disabled={busy || !page} onClick={() => setPage(page - 1)}>上一组</Button>
                <Button size="sm" disabled={busy || start + pageSize >= count} onClick={() => setPage(page + 1)}>下一组</Button>
              </div>}
              <p className="text-xs text-[var(--cb-secondary)]">提交前复核全部匹配主键和此列原值。仅写入本次预览的变更，冲突时整批停止。</p>
              {production ? (
                <Field label="确认表名" hint={'请输入完整表名「' + target.table + '」以确认生产环境写入。'}>
                  <Input mono disabled={busy} value={confirmed} autoComplete="off" onChange={e => setConfirmed(e.target.value)} />
                </Field>
              ) : (
                <label className="cbui-row">
                  <input type="checkbox" disabled={busy} checked={confirmed === target.table}
                    onChange={e => setConfirmed(e.target.checked ? target.table : '')} />
                  确认提交本次预览的全部变更
                </label>
              )}
            </>}
          </>}
          {error && <Alert tone="danger" tabIndex={-1} ref={warning}>{error}</Alert>}
        </div>
      </DialogBody>
      <DialogFooter>
        <Button disabled={busy} onClick={close}>取消</Button>
        {plan && <Button disabled={busy} onClick={revise}>调整设置</Button>}
        <Button variant={plan && production ? 'danger' : 'primary'} busy={busy} onClick={run}
          disabled={!!issue || !selected || (plan ? !count || confirmed !== target.table : needsValue && !raw)}>
          {busy ? plan ? '复核并提交中…' : '核对中…' : plan ? '确认修改 ' + count + ' 行' : '预览批改'}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
