import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeftRight, ChevronLeft, ChevronRight, Download } from 'lucide-react';
import { formatError } from '@host/src/shared/utils/formatters';
import { Alert, Button, Dialog, DialogBody, DialogFooter, Field, Input, Select } from '@host/src/renderer/design-system/index';
import { getApi } from '@host/src/renderer/services/api';
import { useAppStore } from '@host/src/renderer/store/useAppStore';
import { erCatalog } from './erDiagram';
import { comparisonLabels, type ComparisonStatus } from '@host/src/shared/types/rowComparison';
import { ComparisonRows } from './ComparisonRows';
import { LargeComparisonDialog } from './LargeComparisonDialog';
import {
  compareLimit, compareTableRows, comparisonExport, isDifference, sameTable,
  type CompareTable, type RowComparison,
} from './rowComparison';

const pageSize = 50;
const statuses = Object.keys(comparisonLabels) as ComparisonStatus[];
const pathOf = (t: CompareTable) => [t.connectionName, t.database, t.schema, t.table].filter(Boolean).join(' / ');
type Filter = ComparisonStatus | 'all' | 'differences';

interface Props {
  source: CompareTable;
  onClose: () => void;
}

export function RowComparisonDialog({ source, onClose }: Props) {
  const connections = useAppStore(s => s.connections);
  const sessions = useAppStore(s => s.statuses);
  const trees = useAppStore(s => s.sqlTrees);
  const refreshSchema = useAppStore(s => s.refreshSchema);
  const options = connections.filter(c => c.type === source.dialect && sessions[c.id]?.status === 'connected');
  const [selection, setSelection] = useState({
    id: source.connectionId, database: source.database, schema: source.schema ?? '', table: '',
  });
  const { id, database, schema, table } = selection;
  const connection = options.find(c => c.id === id);
  const tree = trees[id];
  const catalog = useMemo(() => {
    if (!tree || !database) return { tables: [] };
    try { return { tables: erCatalog(tree, database) }; }
    catch (err) { return { tables: [], error: formatError(err) }; }
  }, [tree, database]);
  const schemas = [...new Set(catalog.tables.map(t => t.schema ?? ''))];
  const targets = catalog.tables.filter(t => (t.schema ?? '') === schema).map(t => ({
    connectionId: id, connectionName: connection?.name ?? '', database, schema: t.schema,
    table: t.table, dialect: source.dialect,
  })).filter(t => !sameTable(t, source));
  const target = targets.find(t => t.table === table);
  const [limit, setLimit] = useState('1000');
  const [full, setFull] = useState<typeof sessions>();
  const stale = full && (!target || !connection || full[id] !== sessions[id] ||
    full[source.connectionId] !== sessions[source.connectionId]);
  const [report, setReport] = useState<RowComparison>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [progress, setProgress] = useState('');
  const [saving, setSaving] = useState(false);
  const [filter, setFilter] = useState<Filter>('differences');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const running = useRef<AbortController | null>(null);
  const busy = Boolean(progress) || saving;
  const initialFocus = useRef<HTMLSelectElement>(null);

  useEffect(() => {
    if (stale) {
      setFull(undefined);
      setError('连接或表已变化，请重新选表对比。');
    }
  }, [stale]);

  useEffect(() => () => {
    running.current?.abort();
    running.current = null;
  }, []);

  function reset() {
    setError('');
    setNotice('');
    setReport(undefined);
    setPage(1);
    setFilter('differences');
    setQuery('');
  }

  async function compare() {
    if (!target || busy || running.current) return;
    reset();
    const run = new AbortController();
    running.current = run;
    try {
      const report = await compareTableRows({
        sql: getApi().sql, io: getApi().io, left: source, right: target, limit: Number(limit), signal: run.signal,
        checkSession: () => {
          const state = useAppStore.getState();
          return [source.connectionId, id].every(key => sessions[key]?.status === 'connected' &&
            sessions[key] === state.statuses[key] && state.connections.find(c => c.id === key)?.updatedAt ===
            connections.find(c => c.id === key)?.updatedAt);
        },
        progress: message => { if (!run.signal.aborted) setProgress(message); },
      });
      if (!run.signal.aborted) {
        setReport(report);
        if (!report.rows.some(isDifference)) setFilter('all');
      }
    } catch (err) {
      if (!run.signal.aborted) setError(formatError(err));
    } finally {
      if (running.current === run) {
        running.current = null;
        setProgress('');
      }
    }
  }

  const counts = useMemo(() => {
    const out = { left: 0, right: 0, changed: 0, same: 0, uncertain: 0 };
    report?.rows.forEach(r => out[r.status]++);
    return out;
  }, [report]);
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return (report?.rows ?? []).filter(row => {
      if (filter === 'differences' ? !isDifference(row) : filter !== 'all' && row.status !== filter) return false;
      return !needle || JSON.stringify([row.key, row.different, row.left, row.right]).toLowerCase().includes(needle);
    });
  }, [query, report, filter]);
  const differences = filtered.filter(isDifference);
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));

  async function exportReport() {
    if (!report || busy || !differences.length) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const result = await getApi().io.exportData({
        connectionId: source.connectionId, dbType: source.dialect, database: source.database,
        schema: source.schema, tableOrCollection: 'row-comparison', format: 'json', scope: 'page',
        rows: comparisonExport(report, differences),
      },crypto.randomUUID());
      if (result.canceled) return;
      if (!result.success || result.rowCount !== differences.length) throw new Error(result.error || '导出行数与已筛选的差异数不一致。');
      setNotice(`已导出 ${result.rowCount} 条差异 · ${result.filePath}`);
    } catch (err) { setError(formatError(err)); }
    finally { setSaving(false); }
  }

  if (full && !stale && target) {
    return <LargeComparisonDialog left={source} right={target} onBack={() => setFull(undefined)} onClose={onClose} />;
  }

  return (
    <Dialog open title="对比表数据" icon={<ArrowLeftRight size={16} />} description={`左方 · ${pathOf(source)}`}
      width={970} initialFocusRef={initialFocus} onClose={() => { if (!saving) onClose(); }}>
      <DialogBody>
        <div className="cbui-stack text-xs">
          <fieldset disabled={busy} className="grid grid-cols-2 md:grid-cols-5 gap-2">
            <Field label="右方连接">
              <Select ref={initialFocus} value={id} onChange={e => {
                reset();
                const id = e.target.value;
                setSelection({ id, database: '', schema: '', table: '' });
                if (!trees[id]) void refreshSchema(id,true,'automatic');
              }}>
                {options.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
              </Select>
            </Field>
            <Field label="数据库">
              <Select value={database} onChange={e => {
                reset(); setSelection({ id, database: e.target.value, schema: '', table: '' });
              }}>
                <option value="">选择数据库</option>
                {tree?.databases.map(d => <option key={d.name} value={d.name}>{d.name}</option>)}
              </Select>
            </Field>
            <Field label="Schema">
              <Select disabled={schemas.every(s => !s)} value={schema} onChange={e => {
                reset(); setSelection({ id, database, schema: e.target.value, table: '' });
              }}>
                {!schemas.includes('') && <option value="">{schemas.length ? '选择 Schema' : '—'}</option>}
                {schemas.map(s => <option key={s} value={s}>{s || '默认'}</option>)}
              </Select>
            </Field>
            <Field label="右方表">
              <Select value={table} onChange={e => {
                reset(); setSelection({ ...selection, table: e.target.value });
              }}>
                <option value="">选择另一张表</option>
                {targets.map(t => <option key={t.table} value={t.table}>{t.table}</option>)}
              </Select>
            </Field>
            <Field label="每侧行数上限">
              <Input type="number" min={1} max={compareLimit} value={limit}
                onChange={e => { reset(); setLimit(e.target.value); }} />
            </Field>
          </fieldset>
          <p className="text-[var(--cb-secondary)]">
            快速对比读取各自会话可见的数据，忽略当前筛选和草稿。按完整主键升序，每侧最多 10,000 行、16 MiB。
            {source.dialect === 'sqlite' && 'SQLite 只比较 main，可能包含未提交的修改。'}
            两侧分批读取，没有共同快照。并发改动、排序规则和驱动类型转换可能影响结果。
          </p>
          {['mysql', 'postgresql', 'sqlite'].includes(source.dialect) && (
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" disabled={busy || !connection || !target} onClick={() => { reset(); setFull(sessions); }}>
                大表全量对比
              </Button>
              <span className="text-[var(--cb-secondary)]">忽略上方行数上限，流式核对每侧最多 100 万行。</span>
            </div>
          )}
          {(!tree || catalog.error || !catalog.tables.length) && (
            <div className="cbui-row">
              <span>{catalog.error || '请选择已有表的数据库，或刷新对象树。'}</span>
              <Button size="sm" disabled={busy || !connection} onClick={() => refreshSchema(id)}>刷新对象树</Button>
            </div>
          )}
          {progress && <Alert>{progress}</Alert>}
          {error && <Alert tone="danger">{error}</Alert>}
          {notice && <Alert>{notice}</Alert>}
          {report && (
            <>
              <div className="break-all">右方 · {pathOf(report.right.target)}　主键 · {report.keys.join('、')}　
                比对 {report.fields.length} 个非主键字段</div>
              <Alert tone={report.complete ? 'info' : 'warning'}>
                {report.complete ? '已读取两表全部行' : '对比未完成，已达行数上限。对侧未读完时，缺少配对的主键列为待核实。'}
                { ` 左方 ${report.left.read}/${report.left.total} 行，右方 ${report.right.read}/${report.right.total} 行。`}
              </Alert>
              {!!report.excluded.length && <Alert tone="warning">仅比较同名同类型字段，已排除 {report.excluded.join('、')}。</Alert>}
              <div className="flex flex-wrap gap-4 tabular-nums" aria-label="对比统计">
                {statuses.filter(s => s !== 'uncertain' || counts[s]).map(s =>
                  <span key={s}>{comparisonLabels[s]} <strong>{counts[s]}</strong></span>)}
              </div>
              <div className="flex items-center flex-wrap gap-2">
                <Select aria-label="对比结果类型" className="max-w-48" size="sm" value={filter} onChange={e => {
                  setPage(1); setFilter(e.target.value as Filter);
                }}>
                  <option value="differences">全部差异 ({counts.left + counts.right + counts.changed})</option>
                  <option value="all">全部记录 ({report.rows.length})</option>
                  {statuses.map(s => <option key={s} value={s}>{comparisonLabels[s]} ({counts[s]})</option>)}
                </Select>
                <Input size="sm" className="max-w-60" aria-label="搜索对比结果" placeholder="主键、字段名或值" value={query}
                  onChange={e => { setPage(1); setQuery(e.target.value); }} />
                <span>{filtered.length} 条</span>
                <div className="ml-auto flex items-center gap-2">
                  <Button size="sm" aria-label="对比上一页" disabled={page <= 1}
                    onClick={() => setPage(page - 1)}><ChevronLeft size={14} /></Button>
                  {page} / {pages}
                  <Button size="sm" aria-label="对比下一页" disabled={page >= pages}
                    onClick={() => setPage(page + 1)}><ChevronRight size={14} /></Button>
                </div>
              </div>
              <ComparisonRows rows={filtered.slice((page - 1) * pageSize, page * pageSize)} />
            </>
          )}
        </div>
      </DialogBody>
      <DialogFooter>
        {report && <Button className="mr-auto" onClick={exportReport} disabled={!differences.length || busy} busy={saving}>
          <Download size={14} />导出筛选后差异 JSON ({differences.length})
        </Button>}
        {progress && <Button onClick={() => {
          running.current?.abort();
          running.current = null;
          setProgress('');
          setNotice('已停止后续读取。当前批次可能仍在数据库中执行。');
        }}>停止对比</Button>}
        <Button disabled={saving} onClick={onClose}>返回表格</Button>
        <Button variant="primary" busy={!!progress} disabled={busy || !connection || !target}
          onClick={compare}>{report ? '重新对比' : '开始对比'}</Button>
      </DialogFooter>
    </Dialog>
  );
}
