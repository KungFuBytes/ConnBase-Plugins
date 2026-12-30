import React, { useState } from 'react';
import type { ColumnMeta } from '@host/src/shared/types/database';
import type { TransferItem, TransferMapping, TransferMode } from '@host/src/shared/types/transfer';
import { Button, Select } from '@host/src/renderer/design-system/index';

// A missing choice must never silently turn into an instruction to omit the field.
export type Choices = (string | null | undefined)[];
export interface TransferDraft { item:TransferItem; columns:ColumnMeta[]; targets:ColumnMeta[] }

export function matchingFields(columns: ColumnMeta[], targets: ColumnMeta[], saved?: TransferMapping[]): Choices {
  const known = new Map(targets.map(c => [c.name, c]));
  const previous = new Map(saved?.map(item => [item.source, item.target]));
  return columns.map(c => {
    const name = saved ? previous.get(c.name) : c.name;
    if (name === null && !c.primaryKey) return null;
    return name && known.get(name)?.primaryKey === c.primaryKey ? name : undefined;
  });
}

export function inspectMapping(mode:TransferMode, columns: ColumnMeta[], targets: ColumnMeta[], choices: Choices) {
  if (!['append','skip','update','upsert'].includes(mode)) return {issue:'请选择有效的写入策略。'};
  const mapping: TransferMapping[] = [];
  const known = new Map(targets.map(c => [c.name, c]));
  const used = new Set<string>();
  if (new Set(columns.map(c => c.name)).size !== columns.length || known.size !== targets.length ||
      choices.length !== columns.length || [...columns, ...targets].some(c =>
        typeof c.name !== 'string' || !c.name || c.name.includes(skip)))
    return { issue: '字段名重复或字段信息不完整，请刷新源表并重新选择目标。' };
  if (!targets.some(c => c.primaryKey)) return { issue: '目标表没有主键，请选择带主键的表。' };
  if (columns.filter(c => c.primaryKey).length !== targets.filter(c => c.primaryKey).length)
    return { issue: '两张表的主键列数不同。请选择可以逐一对应主键的表。' };
  for (const [i, field] of columns.entries()) {
    const target = choices[i];
    if (target === undefined || (target === null && field.primaryKey))
      return { issue: '请为「' + field.name + '」选择目标字段' + (field.primaryKey ? '。' : '或明确跳过。') };
    if (target !== null) {
      if (known.get(target)?.primaryKey !== field.primaryKey) return { issue: '字段与目标表不匹配，请重新选择。' };
      if (used.has(target)) return { issue: '目标字段「' + target + '」重复，请重新选择。' };
      used.add(target);
    }
    mapping.push({ source: field.name, target });
  }
  if ((mode==='update' || mode==='upsert') && !targets.some(c=>!c.primaryKey && used.has(c.name)))
    return { issue:'更新需要至少映射一个非主键字段。' };
  const missing = targets.filter(c => !used.has(c.name) &&
    (c.primaryKey || (mode!=='update' && !c.nullable && !c.autoIncrement && c.defaultValue === null)));
  if (missing.length) return { issue: '目标表还需要字段「' + missing.map(c => c.name).join('、') + '」。' };
  return { mapping };
}

interface Props {
  columns: ColumnMeta[];
  targets: ColumnMeta[];
  choices: Choices;
  change: (next: Choices) => void;
}

const pageSize = 32;
const skip = '\0'; // SQL identifiers cannot contain a NUL.

export function TransferMappingPanel({ columns, targets, choices, change }: Props) {
  const [page, setPage] = useState(0);
  const start = page * pageSize;
  return (
    <>
      <div className="overflow-auto max-h-[36vh]">
        <table className="cbui-table table-fixed min-w-[400px]">
          <thead className="sticky top-0 z-10"><tr>
            <th>源字段</th><th>目标字段</th>
          </tr></thead>
          <tbody>
            {columns.slice(start, start + pageSize).map((column, i) => {
              const target = choices[start + i];
              return (
                <tr key={column.name}>
                  <td className="break-all">
                    <span className="font-mono-code">{column.name}</span>
                    <span className="ml-2 text-[var(--cb-secondary)]">{column.type}{column.primaryKey && ' · 主键'}</span>
                  </td>
                  <td>
                      <Select size="sm" aria-label={column.name + ' 的目标字段'} title={target ?? undefined}
                        value={target === null ? skip : target ?? ''}
                        onChange={e => {
                          const next = [...choices];
                          next[start + i] = e.target.value === skip ? null : e.target.value;
                          change(next);
                        }}>
                        <option disabled value="">请选择</option>
                        {!column.primaryKey && <option value={skip}>跳过字段</option>}
                        {targets.filter(c => c.primaryKey === column.primaryKey).map(c => (
                          <option key={c.name} value={c.name}>{c.name} · {c.type}{c.primaryKey && ' · 主键'}</option>
                        ))}
                      </Select>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {columns.length > pageSize && (
        <div className="cbui-row justify-end">
          <span>字段 {start + 1}–{Math.min(columns.length, start + pageSize)} / {columns.length}</span>
          <Button size="sm" disabled={!page} onClick={() => setPage(page - 1)}>上一组</Button>
          <Button size="sm" disabled={start + pageSize >= columns.length} onClick={() => setPage(page + 1)}>下一组</Button>
        </div>
      )}
    </>
  );
}
