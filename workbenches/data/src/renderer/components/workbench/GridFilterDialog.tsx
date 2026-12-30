import React, { useRef, useState } from 'react';
import { Copy, Plus, X } from 'lucide-react';
import type { ColumnMeta } from '@host/src/shared/types/database';
import type { SqlDialect } from '@host/src/shared/utils/sqlUtils';
import { buildGridFilter, filterOperators, type ColumnFilter, type FilterGroup } from '../../../shared/utils/gridFilters';
import { formatError } from '@host/src/shared/utils/formatters';
import { Alert, Button, Dialog, DialogBody, DialogFooter, Input, Select } from '@host/src/renderer/design-system/index';

interface GridFilterProps {
  columns: ColumnMeta[];
  dialect: SqlDialect;
  initial?: FilterGroup;
  currentWhere: string;
  onApply: (where: string, filters?: FilterGroup) => void;
  onClose: () => void;
}

export function GridFilterDialog({ columns, dialect, initial, currentWhere, onApply, onClose }: GridFilterProps) {
  const blank = (): ColumnFilter => ({ column: columns[0].name, operator: '=', value: '' });
  const [group, setGroup] = useState<FilterGroup>(() => initial ?? { join: 'AND', rules: [blank()] });
  const [copy, setCopy] = useState<{group: FilterGroup; status: 'pending' | 'copied' | 'failed'}>();
  const join = useRef<HTMLSelectElement>(null);
  const update = (index: number, patch: Partial<ColumnFilter>) => {
    setGroup({ ...group, rules: group.rules.map((rule, i) => i === index ? { ...rule, ...patch } : rule) });
  };

  let sql = '';
  let error = '';
  try { sql = buildGridFilter(group, columns, dialect); }
  catch (err) { error = formatError(err); }
  const preview = 'WHERE ' + sql;
  const copying = copy?.status === 'pending';
  // An edit creates a different group even when the user retypes the old value.
  // Keep one clipboard write in flight and only acknowledge its original draft.
  const feedback = copy?.group === group ? copy.status : undefined;
  async function copyWhere() {
    if (copying || error) return;
    setCopy({group, status: 'pending'});
    try {
      await navigator.clipboard.writeText(preview);
      setCopy({group, status: 'copied'});
    } catch {
      setCopy({group, status: 'failed'});
    }
  }

  return (
    <Dialog open title="组合筛选" onClose={onClose} initialFocusRef={join} width={650}>
      <DialogBody>
        <div className="cbui-stack">
          {currentWhere && !initial && <Alert>应用后将替换当前 WHERE 条件。</Alert>}
          <div className="cbui-row">
            <Select ref={join} size="sm" aria-label="条件关系" value={group.join}
              onChange={e => setGroup({ ...group, join: e.target.value === 'AND' ? 'AND' : 'OR' })}>
              <option value="AND">满足全部条件（AND）</option>
              <option value="OR">满足任一条件（OR）</option>
            </Select>
            <Button size="sm" onClick={() => setGroup({ ...group, rules: [...group.rules, blank()] })}>
              <Plus size={14} />添加条件
            </Button>
          </div>
          {group.rules.map((rule, i) => {
            const needsValue = rule.operator !== 'IS NULL' && rule.operator !== 'IS NOT NULL';
            return (
              <div key={i} className="grid grid-cols-[minmax(0,1fr)_124px_minmax(0,1fr)_36px] items-center gap-2">
                <Select mono size="sm" aria-label={`字段 ${i + 1}`} value={rule.column}
                  onChange={e => update(i, { column: e.target.value })}>
                  {columns.map(c => <option key={c.name} value={c.name}>{c.name}</option>)}
                </Select>
                <Select mono size="sm" aria-label={`运算符 ${i + 1}`} value={rule.operator}
                  onChange={e => update(i, { operator: e.target.value as ColumnFilter['operator'] })}>
                  {filterOperators.map(op => <option key={op} value={op}>{op}</option>)}
                </Select>
                <Input mono size="sm" aria-label={`条件值 ${i + 1}`} disabled={!needsValue}
                  value={needsValue ? rule.value : ''} onChange={e => update(i, { value: e.target.value })}
                  placeholder={!needsValue ? '' : rule.operator === 'LIKE' ? '%关键词%' : '空字符串'} />
                <Button variant="ghost" size="sm" aria-label={`移除条件 ${i + 1}`} disabled={group.rules.length === 1}
                  onClick={() => setGroup({ ...group, rules: group.rules.filter((_, index) => index !== i) })}>
                  <X size={14} />
                </Button>
              </div>
            );
          })}
          {error ? <Alert tone="danger">{error}</Alert>
            : <pre className="font-mono-code text-xs whitespace-pre-wrap break-all select-text text-[var(--cb-secondary)]">{preview}</pre>}
          <div className="cbui-row">
            <Button size="sm" disabled={!!error} busy={copying} onClick={copyWhere}>
              <Copy size={14} />复制 WHERE
            </Button>
            {feedback === 'copied' && <span role="status" className="text-xs text-[var(--cb-secondary)]">已复制 WHERE</span>}
            {feedback === 'failed' && <span role="alert" className="text-xs text-[var(--cb-danger)]">复制失败，请手动选择上方条件并复制。</span>}
          </div>
        </div>
      </DialogBody>
      <DialogFooter>
        {currentWhere && <Button variant="ghost" className="mr-auto" onClick={() => onApply('')}>清除筛选</Button>}
        <Button onClick={onClose}>取消</Button>
        <Button variant="primary" disabled={!!error} onClick={() => onApply(sql, group)}>应用筛选</Button>
      </DialogFooter>
    </Dialog>
  );
}
