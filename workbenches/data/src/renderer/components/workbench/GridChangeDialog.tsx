import React, { useRef, useState } from 'react';
import { Copy, Undo2 } from 'lucide-react';
import { formatCellValue } from '@host/src/shared/utils/formatters';
import { Alert, Button, Dialog, DialogBody, DialogFooter } from '@host/src/renderer/design-system/index';
import type { GridChange } from './gridDraft';

interface GridChangeProps {
  target: string;
  changes: GridChange[];
  statements: string[];
  busy: boolean;
  onRevert: (change: GridChange, column?: string) => void;
  onCommit?: () => void;
  onClose: () => void;
}

const displayValue = (value: unknown) => typeof value === 'string' ? JSON.stringify(value) : formatCellValue(value).text;
const labels = { insert: '新增', update: '修改', delete: '删除' };

export function GridChangeDialog({ target, changes, statements, busy, onRevert, onCommit, onClose }: GridChangeProps) {
  const close = useRef<HTMLButtonElement>(null);
  const [copyError, setCopyError] = useState(false);
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(statements.map(sql => sql + ';').join('\n\n'));
      setCopyError(false);
      setCopied(true);
    } catch { setCopyError(true); }
  };

  return (
    <Dialog open title={`待提交变更 · ${changes.length} 项`} description={target}
      width={790} initialFocusRef={close} onClose={() => { if (!busy) onClose(); }}>
      <DialogBody>
        <div className="cbui-stack">
          {copyError && <Alert tone="danger">无法访问剪贴板，请手动复制 SQL。</Alert>}
          {changes.map((change, index) => {
            const m = change.mutation;
            const identity = m.type === 'insert' ? `新行 ${change.rowIdx + 1}` :
              Object.entries(m.primaryKeys).map(([key, value]) => key + '=' + displayValue(value)).join(', ');
            const fields = Object.keys(m.type === 'insert' ? m.values : m.type === 'update' ? m.changes : m.originalValues);
            const partial = m.type === 'update' && fields.length > 1;
            const revert = (field?: string) => {
              setCopied(false);
              onRevert(change, field);
            };
            return (
              <section key={m.type + change.rowIdx} className="text-xs">
                <div className="flex items-center justify-between gap-2 mb-1">
                  <strong className="break-all">{index + 1}. {labels[m.type]} · {identity}</strong>
                  <Button size="sm" variant="ghost" className="shrink-0" disabled={busy}
                    aria-label={`撤销第 ${index + 1} 项`} onClick={() => revert()}><Undo2 size={14} />撤销此项</Button>
                </div>
                {!!fields.length && (
                  <table className="cbui-table table-fixed">
                    <thead>
                      <tr><th>字段</th><th>原值</th><th>新值</th>{partial && <th className="w-14">撤销</th>}</tr>
                    </thead>
                    <tbody className="font-mono-code whitespace-pre-wrap break-all">
                      {fields.map(name => (
                        <tr key={name}>
                          <td>{name}</td>
                          <td>{m.type === 'insert' ? '—' : displayValue(m.originalValues[name])}</td>
                          <td>{m.type === 'delete' ? '—' : displayValue(m.type === 'insert' ? m.values[name] : m.changes[name])}</td>
                          {partial && <td>
                            <Button size="sm" variant="ghost" disabled={busy} aria-label={`撤销字段 ${name}`}
                              onClick={() => revert(name)}><Undo2 size={14} /></Button>
                          </td>}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
                <pre className="font-mono-code whitespace-pre-wrap break-all px-2 py-2 text-[var(--cb-secondary)]">{statements[index]};</pre>
              </section>
            );
          })}
        </div>
      </DialogBody>
      <DialogFooter>
        <Button onClick={copy} className="mr-auto"><Copy size={14} />{copied ? '已复制 SQL' : '复制 SQL'}</Button>
        <Button ref={close} disabled={busy} onClick={onClose}>关闭</Button>
        <Button variant="primary" busy={busy} disabled={!onCommit} onClick={onCommit}>事务提交执行</Button>
      </DialogFooter>
    </Dialog>
  );
}
