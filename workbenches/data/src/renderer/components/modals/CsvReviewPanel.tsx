import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type {
  CsvReviewFilter, CsvReviewPage, ImportDifference, ImportMapping, ImportMatch,
} from '@host/src/shared/types/workspace';
import { reviewLabels } from '../../../shared/utils/importMapping';
import { Alert, Button, Dialog, DialogBody, DialogFooter, Input, Select } from '@host/src/renderer/design-system/index';
import type { useCsvImport } from './useCsvImport';

type Status = ImportDifference['status'];
const statuses = Object.keys(reviewLabels) as Status[];
const size = 50;
const formatCount = (n: number) => n.toLocaleString('zh-CN');
const countOf = ({ filter, total, counts }: CsvReviewPage) => filter === 'all' ? total : counts[filter];
const scalar = (v: unknown) => typeof v === 'string' || typeof v === 'boolean' ||
  (typeof v === 'number' && Number.isFinite(v)) || v === null;
const show = (v: unknown) => v === null ? 'NULL' : JSON.stringify(v) ?? '缺失';
const location = (row: ImportDifference) => row.csvSource
  ? row.csvSource.file + ' · 第 ' + row.csvSource.row + ' 行' : '第 ' + row.position + ' 行';

export function validCsvPage(data: CsvReviewPage, match: ImportMatch, keys: string[], mapping: ImportMapping[],
  total: number, page: number, filter: CsvReviewFilter) {
  if (!data.token || typeof data.token !== 'string' || data.match?.kind !== match.kind ||
      (match.kind === 'unique' && (data.match.kind !== 'unique' || data.match.index !== match.index)) ||
      (data.writeRestriction !== undefined && (typeof data.writeRestriction !== 'string' || !data.writeRestriction.trim())) ||
      data.page !== page || data.pageSize !== size || data.filter !== filter || data.total !== total ||
      !data.counts || !statuses.every(k => Number.isSafeInteger(data.counts[k]) && data.counts[k] >= 0) ||
      statuses.reduce((n, k) => n + data.counts[k], 0) !== total) return false;
  const count = countOf(data);
  if (page < 1 || page > Math.max(1, Math.ceil(count / size)) || !Array.isArray(data.rows) ||
    data.rows.length !== Math.min(size, count - (page - 1) * size)) return false;
  const allowed = new Set(mapping.flatMap(m => m.target && !keys.includes(m.target) ? [m.target] : []));
  const seen = new Set<number>();
  return data.rows.every(row => {
    if (!row || !Number.isSafeInteger(row.position) || row.position < 2 || seen.has(row.position) ||
      (row.csvSource !== undefined && (!row.csvSource || typeof row.csvSource.file !== 'string' ||
        !row.csvSource.file.trim() || /[\\/]/.test(row.csvSource.file) ||
        !Number.isSafeInteger(row.csvSource.row) || row.csvSource.row < 2)) ||
      !statuses.includes(row.status) || !data.counts[row.status] || (filter !== 'all' && row.status !== filter) ||
      !row.matchValues || Object.keys(row.matchValues).some(k => !keys.includes(k)) ||
      !Array.isArray(row.cells) || new Set(row.cells.map(c => c.field)).size !== row.cells.length ||
      row.cells.some(cell => !allowed.has(cell.field) || !scalar(cell.original) || !scalar(cell.proposed))) return false;
    seen.add(row.position);
    return row.status !== 'changed' || (row.cells.length > 0 && keys.every(k => Object.hasOwn(row.matchValues, k) &&
      scalar(row.matchValues[k]) && row.matchValues[k] !== null && !!String(row.matchValues[k]).trim()));
  });
}

interface Props {
  initial: CsvReviewPage;
  matchFields: string[];
  mapping: ImportMapping[];
  csv: ReturnType<typeof useCsvImport>;
  target: string;
  table: string;
  file: string;
  readOnly: boolean;
  onReset: (message: string) => void;
  onUpdated: (count: number) => void;
  onClose: () => void;
}

type Selection = Map<number, { row: ImportDifference; bytes: number }>;
const limit = 500;
const expired = '核对结果已失效，请重新选择文件。';
const unknown = '无法确认提交结果，请先核对目标表，不要重复提交。';

function matchesSelection(row: ImportDifference, selected: Selection) {
  const prior = selected.get(row.position)?.row;
  return !prior || (row.status === 'changed' &&
    prior.csvSource?.file === row.csvSource?.file && prior.csvSource?.row === row.csvSource?.row &&
    JSON.stringify(prior.matchValues) === JSON.stringify(row.matchValues) &&
    prior.cells.every(cell => row.cells.some(c => c.field === cell.field &&
      c.original === cell.original && c.proposed === cell.proposed)));
}

export function CsvReviewPanel({ initial, matchFields, target, table, file, mapping, csv,
  readOnly, onClose, onReset, onUpdated }: Props) {
  const [data, setData] = useState(initial);
  const [selected, setSelected] = useState<Selection>(new Map());
  const [reviewing, setReviewing] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [task, setTask] = useState<'page' | 'update' | 'export' | 'save' | ''>('');
  const [saved, setSaved] = useState(false);
  const [replace, setReplace] = useState(false);
  const busy = !!task;
  const exporting = task === 'export';
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [jump, setJump] = useState('1');
  const [reviewPage, setReviewPage] = useState(1);
  const heading = useRef<HTMLDivElement>(null);
  const expires = useRef(Date.now() + 10 * 60_000);
  const restriction = initial.writeRestriction || (readOnly ? '只读连接仅可核对差异。' : '');
  const writable = !restriction;
  const chosen = [...selected.values()].map(item => item.row).sort((a, b) => a.position - b.position);
  const selection = () => chosen.map(row => ({ position: row.position, fields: row.cells.map(cell => cell.field) }));
  const cellCount = chosen.reduce((total, row) => total + row.cells.length, 0);
  const hidden = chosen.length - data.rows.filter(row => selected.has(row.position)).length;
  const page = reviewing ? reviewPage : data.page;
  const count = reviewing ? chosen.length : countOf(data);
  const pages = Math.max(1, Math.ceil(count / size));
  const displayed = reviewing ? chosen.slice((page - 1) * size, page * size) : data.rows;
  const checked = (row: ImportDifference, field: string) =>
    !!selected.get(row.position)?.row.cells.some(c => c.field === field);
  const byField = new Map<string, ImportDifference[]>();
  if (!reviewing && writable) for (const row of data.rows) {
    if (row.status !== 'changed') continue;
    for (const { field } of row.cells) {
      if (!byField.has(field)) byField.set(field, []);
      byField.get(field)!.push(row);
    }
  }

  useLayoutEffect(() => { heading.current?.focus(); }, [data, reviewing, reviewPage]);
  useEffect(() => {
    if (busy) return;
    const timer = setTimeout(() => onReset(expired), Math.max(0, expires.current - Date.now()));
    return () => clearTimeout(timer);
  }, [busy, onReset]);

  function toggle(rows: ImportDifference[], field: string, add: boolean) {
    if (busy || reviewing || !writable) return;
    setNotice('');
    const next = new Map(selected);
    let bytes = [...selected.values()].reduce((n, item) => n + item.bytes, 0);
    for (const row of rows) {
      const prior = next.get(row.position);
      const cells = row.cells.filter(c => c.field === field ? add : checked(row, c.field));
      const item = { ...row, cells };
      const length = cells.length ? new TextEncoder().encode(JSON.stringify(item)).byteLength : 0;
      bytes += length - (prior?.bytes ?? 0);
      if (bytes > 8 * 1024 * 1024) return setError('勾选内容超过 8 MiB，请减少选择。');
      if (cells.length) next.set(row.position, { row: item, bytes: length });
      else next.delete(row.position);
    }
    if (next.size > limit) return setError('最多勾选 500 条，请先取消部分选择。');
    setSelected(next);
    setError('');
  }

  function switchReview(on: boolean) {
    if (busy || (on && (!writable || !selected.size))) return;
    setReviewing(on);
    setConfirmed(false);
    setReviewPage(1);
    setJump(String(on ? 1 : data.page));
    setError('');
    setNotice('');
  }

  async function load(n: number, filter = data.filter) {
    if (busy || !Number.isInteger(n) || n < 1 || n > pages) return;
    if (reviewing) {
      setReviewPage(n);
      setJump(String(n));
      return;
    }
    if (Date.now() >= expires.current) return onReset(expired);
    setTask('page');
    setNotice('');
    setError('');
    try {
      const result = await csv.run({ action: 'page', token: initial.token, page: n, filter });
      if (!result) return;
      const next = result.csvReview;
      if (!result.success) return onReset(result.canceled ? '已停止读取，请重新选择文件。' : result.error || expired);
      if (!next || next.token !== initial.token || next.writeRestriction !== initial.writeRestriction ||
        !validCsvPage(next, initial.match, matchFields, mapping, initial.total, n, filter) ||
        statuses.some(k => next.counts[k] !== initial.counts[k]) ||
        !next.rows.every(row => matchesSelection(row, selected))) return onReset(expired);
      setData(next);
      setJump(String(n));
    } catch {
      onReset(expired);
    } finally {
      setTask('');
    }
  }

  async function exportReview() {
    if (busy || reviewing || !count) return;
    if (Date.now() >= expires.current) return onReset(expired);
    setTask('export');
    setError('');
    setNotice('');
    try {
      const result = await csv.run({
        action: 'export-review', token: initial.token, filter: data.filter, selection: selection(),
      });
      if (!result) return;
      if (result.reviewExpired) return onReset(expired);
      if (result.canceled) return setNotice('已取消导出。');
      if (!result.success) return setError(result.error || '导出失败，请核对保存位置后重试。');
      if (result.exportedCount !== count) return setError('导出记录数与筛选结果不符，请检查文件。');
      setNotice('已导出 ' + formatCount(count) + ' 条记录。');
    } catch {
      setError('无法确认导出结果，请检查目标文件。');
    } finally {
      setTask('');
    }
  }

  async function saveTask() {
    if (busy || reviewing || saved || (initial.savedTask && !replace)) return;
    if (Date.now() >= expires.current) return onReset(expired);
    setTask('save');
    setError('');
    try {
      const result = await csv.run({ action: 'save-review', token: initial.token });
      if (!result) return;
      if (result.reviewExpired) return onReset(expired);
      if (!result.success || result.csvTask?.total !== initial.total)
        return setError(result.error || '未能保存核对任务。');
      setSaved(true);
    } catch {
      setError('未能保存核对任务。');
    } finally {
      setTask('');
    }
  }

  async function update() {
    if (!writable || !reviewing || !confirmed || busy || !chosen.length || chosen.length > limit) return;
    if (Date.now() >= expires.current) return onReset(expired);
    setTask('update');
    try {
      const result = await csv.run({ action: 'update', token: initial.token, selection: selection() });
      if (!result) return;
      if (result.canceled) return onReset('已取消更新，请重新选择文件。');
      if (!result.success || result.importedCount !== chosen.length) return onReset(result.error || unknown);
      onUpdated(result.importedCount);
    } catch {
      onReset(unknown);
    } finally {
      setTask('');
    }
  }

  return <Dialog open width={880} title={'大文件核对 · ' + table}
    onClose={() => { if (!busy) { if (reviewing) switchReview(false); else onClose(); } }}>
    <DialogBody>
      <div className="cbui-stack text-xs break-all">
        <div ref={heading} tabIndex={-1} className="space-y-1">
          <p>目标 · {target}</p>
          <p>文件 · {file}</p>
          <p>{data.match.kind === 'primary' ? '完整主键' : '唯一索引 · ' + data.match.index} · {matchFields.join('、')}</p>
        </div>
        {reviewing ? <Alert tone="warning">
          将在一个事务中复核并更新 {chosen.length} 条记录、{formatCount(cellCount)} 个单元格，包含其他页和筛选隐藏的选择。
          未勾选的字段保持原值，不新增或删除记录。生产环境还需在系统弹窗确认。
        </Alert> : <>
        <div className="cbui-row" role="status">
          <strong>共 {formatCount(data.total)} 条</strong>
          {statuses.map(k => data.counts[k] > 0 && <span key={k}>{reviewLabels[k]} {formatCount(data.counts[k])}</span>)}
        </div>
        <div className="cbui-row">
          <Select size="sm" aria-label="核对状态" className="max-w-44" value={data.filter} disabled={busy}
            onChange={e => load(1, e.target.value as CsvReviewFilter)}>
            <option value="all">全部记录</option>
            {statuses.map(k => <option key={k} value={k}>{reviewLabels[k]}</option>)}
          </Select>
          <span>当前筛选 {formatCount(count)} 条</span>
          <Button size="sm" disabled={busy || !count} onClick={exportReview}>导出筛选结果</Button>
          {!saved && !replace && <Button size="sm" disabled={busy}
            onClick={() => initial.savedTask ? setReplace(true) : saveTask()}>保存续做任务</Button>}
          {!saved && replace && <>
            <span>将替换本表 {new Date(initial.savedTask!.updatedAt).toLocaleString()} 的本机核对任务。</span>
            <Button size="sm" disabled={busy} onClick={() => setReplace(false)}>取消替换</Button>
            <Button size="sm" disabled={busy} onClick={saveTask}>确认替换</Button>
          </>}
          {saved && <span role="status">已保存。下次在本表选择「继续上次核对」。</span>}
          {notice && <span role="status">{notice}</span>}
        </div>
        <p className="text-[var(--cb-secondary)]">Excel 包含当前筛选的全部页，文件含明文数据。勾选仅作标记，不代表已更新。</p>
        {!saved && <p className="text-[var(--cb-secondary)]">续做任务在本机加密保存文件摘要、目标和映射。重新选文件后核对，不保存行值或勾选。</p>}
        {restriction ? <Alert tone="warning">{restriction}</Alert> : <>
          <div className="cbui-row">
            <strong>已选 {selected.size} / {limit} 条 · {formatCount(cellCount)} 个单元格 · 当前页外 {hidden} 条</strong>
            <Button size="sm" disabled={busy || !selected.size}
              onClick={() => { setSelected(new Map()); setError(''); setNotice(''); }}>清空选择</Button>
          </div>
          <p>跨页和筛选保留勾选。只更新已选差异，未勾选的字段保持原值。一次最多 500 条，含复核值最多 8 MiB。</p>
          {!!byField.size && <div className="cbui-row max-h-24 overflow-auto">
            <span>勾选本页字段</span>
            {[...byField].map(([field, rows]) => {
              const full = rows.every(row => checked(row, field));
              const added = rows.filter(row => !selected.has(row.position)).length;
              return <label key={field} className="flex gap-1 items-center min-w-0">
                <input type="checkbox" aria-label={'勾选本页 ' + field} checked={full}
                  disabled={busy || (!full && added + selected.size > limit)}
                  onChange={e => toggle(rows, field, e.target.checked)} />
                {field}（{rows.length}）
              </label>;
            })}
          </div>}
        </>}
        </>}
        {error && <Alert tone="danger">{error}</Alert>}
        {pages > 1 && <div className="cbui-row">
          <Button size="sm" disabled={busy || page <= 1} onClick={() => load(page - 1)}>上一页</Button>
          <span>{formatCount(page)} / {formatCount(pages)}</span>
          <Button size="sm" disabled={busy || page >= pages} onClick={() => load(page + 1)}>下一页</Button>
          <Input size="sm" aria-label="核对页码" type="number" min={1} max={pages} className="max-w-24"
            value={jump} disabled={busy} onChange={e => setJump(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') void load(Number(jump)); }}/>
          <Button size="sm" disabled={busy || !Number.isInteger(Number(jump)) || +jump < 1 || +jump > pages}
            onClick={() => load(Number(jump))}>跳转</Button>
        </div>}
        <div className="max-h-[45vh] overflow-auto">
        <table aria-label={reviewing ? '核对更新值' : '核对结果'} className="cbui-table table-fixed min-w-[590px]">
          <thead className="sticky top-0"><tr><th className={initial.rows[0]?.csvSource ? 'w-1/4' : 'w-20'}>
            {initial.rows[0]?.csvSource ? '源文件与行号' : '行号'}</th><th className="w-1/4">匹配键</th>
            <th className="w-28">状态</th><th>数据库旧值 → 文件拟写值</th></tr></thead>
          <tbody>{displayed.map(row => <tr key={row.position}>
            <td>{row.csvSource ? location(row) : row.position}</td>
            <td className="font-mono-code whitespace-pre-wrap">
              {matchFields.map(k => k + '=' + show(row.matchValues[k])).join('、')}
            </td>
            <td className="whitespace-nowrap">{reviewLabels[row.status]}</td>
            <td>{row.reason || row.cells.map(c => <label key={c.field} className="flex items-start gap-2 py-1">
              {!reviewing && writable && row.status === 'changed' && <input type="checkbox"
                aria-label={location(row) + ' ' + c.field} checked={checked(row, c.field)}
                disabled={busy || (selected.size >= limit && !selected.has(row.position))}
                onChange={e => toggle([row], c.field, e.target.checked)}/>}
              <span className="font-mono-code whitespace-pre-wrap min-w-0">{c.field} · {show(c.original)} → {show(c.proposed)}</span>
            </label>)}</td>
          </tr>)}
            {!displayed.length && <tr><td colSpan={4}>当前筛选没有记录。</td></tr>}
          </tbody>
        </table>
        </div>
        {reviewing && !busy && <label className="cbui-row">
          <input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)}/>
          已核对目标与全部更新值
        </label>}
      </div>
    </DialogBody>
    <DialogFooter>
      {busy ? <>
        <span role="status" aria-label={exporting ? '导出进度' : '导入进度'} className="flex-1 min-w-0 text-xs">{csv.progress}</span>
        <Button onClick={csv.stop} disabled={csv.stopping || csv.committing}>{exporting ? '停止导出' : '停止导入'}</Button>
      </> : reviewing ? <>
        <Button onClick={() => switchReview(false)}>调整选择</Button>
        {writable && <Button variant="primary" disabled={!confirmed} onClick={update}>确认更新 {chosen.length} 条</Button>}
      </> : <>
        <Button onClick={onClose}>返回表格</Button>
        <Button onClick={() => onReset('')}>重新选择</Button>
        {writable && <Button variant="primary" disabled={!selected.size} onClick={() => switchReview(true)}>复核已选</Button>}
      </>}
    </DialogFooter>
  </Dialog>;
}
