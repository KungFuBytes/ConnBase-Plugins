import React, { useEffect, useId, useRef, useState } from 'react';
import { Download } from 'lucide-react';
import type { DbType } from '@host/src/shared/types/connection';
import type { DatasetExportRequest, ExportFilter, ExportFormat } from '@host/src/shared/types/workspace';
import { formatError } from '@host/src/shared/utils/formatters';
import { isSqlDb } from '@host/src/shared/utils/sqlUtils';
import { Alert, Button, Dialog, DialogBody, DialogFooter, Field, Select } from '@host/src/renderer/design-system/index';
import { getApi } from '@host/src/renderer/services/api';
import { useAppStore } from '@host/src/renderer/store/useAppStore';

interface ExportModalProps {
  open: boolean;
  connectionId: string;
  dbType: DbType;
  database: string;
  schema?: string;
  tableOrCollection: string;
  currentRows?: Record<string, unknown>[];
  selectedRows?: Record<string, unknown>[];
  matching?: ExportFilter;
  allowWholeTable?: boolean;
  onClose: () => void;
}

// Mount a fresh choice each time. A previous whole-table export is never a default.
export const ExportModal = (props: ExportModalProps) => props.open ? <ExportDialog {...props} /> : null;

function ExportDialog({
  connectionId, dbType, database, schema, tableOrCollection, currentRows, selectedRows,
  matching, allowWholeTable = true, onClose,
}: ExportModalProps) {
  const pushToast = useAppStore(s => s.pushToast);
  const [format, setFormat] = useState<ExportFormat>(isSqlDb(dbType) ? 'csv' : 'json');
  const [scope, setScope] = useState<DatasetExportRequest['scope']>(selectedRows?.length ? 'selected' : 'page');
  const [busy, setBusy] = useState(false);
  const current = useRef<string|undefined>(undefined);
  const [written,setWritten] = useState(0);
  const [stopping,setStopping] = useState(false);
  useEffect(() => () => {
    if (current.current) void getApi().io.cancelJob(current.current).catch(()=>{});
  },[]);
  const [error, setError] = useState('');
  const name = useId();
  const choices: { scope: DatasetExportRequest['scope']; label: string; count?: number }[] = [
    { scope: 'page', label: allowWholeTable ? '当前页' : '当前结果集', count: currentRows?.length ?? 0 },
  ];
  if (selectedRows) choices.unshift({ scope: 'selected', label: '选中行', count: selectedRows.length });
  if (allowWholeTable && matching) choices.push({ scope: 'matching', label: '全部匹配行', count: matching.totalRows });
  if (allowWholeTable) choices.push({
    scope: 'table',
    label: isSqlDb(dbType) ? '整表（忽略筛选）' : dbType === 'mongodb' ? '整个集合（忽略筛选）' : '整个索引（忽略筛选）',
  });
  const choice = choices.find(c => c.scope === scope);

  async function handleExport() {
    if (busy || !choice || choice.count === 0) return;
    const base = { connectionId, dbType, database, schema, tableOrCollection, format };
    const request: DatasetExportRequest = scope === 'table' ? { ...base, scope }
      : scope === 'matching' ? { ...base, scope, filter: matching! }
      : { ...base, scope, rows: (scope === 'selected' ? selectedRows : currentRows)! };
    setBusy(true);
    setError('');
    setWritten(0);
    setStopping(false);
    const id = crypto.randomUUID();
    current.current = id;
    const unsubscribe = getApi().io.onProgress(event=>{
      if (event.requestId===id && event.phase==='export') setWritten(event.rows);
    });
    try {
      const res = await getApi().io.exportData(request,id);
      if (res.canceled) return;
      if (!res.success) throw new Error(res.error || '导出失败，请检查文件路径。');
      pushToast({ level: 'success', title: `已导出${choice.label} · ${res.rowCount} 行`, detail: res.filePath });
      onClose();
    } catch (err) {
      setError(formatError(err));
    } finally {
      unsubscribe();
      current.current=undefined;
      setBusy(false);
    }
  }

  return (
    <Dialog open title={`导出数据 · ${tableOrCollection}`} description={[database, schema].filter(Boolean).join(' / ')}
      icon={<Download size={16} />} onClose={() => { if (!busy) onClose(); }}>
      <DialogBody>
        <div className="cbui-stack text-[13px]">
          <Field label="导出格式">
            <Select value={format} disabled={busy} onChange={e => setFormat(e.target.value as ExportFormat)}>
              <option value="csv">CSV</option>
              <option value="json">JSON</option>
              {isSqlDb(dbType) && <option value="sql">SQL</option>}
            </Select>
          </Field>
          <fieldset disabled={busy} className="space-y-2">
            <legend className="cbui-label mb-2">数据范围</legend>
            {choices.map(c => (
              <label key={c.scope} className="cbui-row">
                <input type="radio" name={name} value={c.scope} checked={scope === c.scope}
                  className="accent-[var(--cb-primary)]" onChange={() => { setScope(c.scope); setError(''); }} />
                {c.label}{c.count !== undefined && `（${c.count} 行）`}
              </label>
            ))}
          </fieldset>
          {scope === 'matching' && matching && <pre className="cbui-code">WHERE {matching.whereClause}</pre>}
          {(scope === 'matching' || scope === 'table') && <Alert>将重新查询。支持流式读取的连接器会分批写入临时文件，其他连接器会在内存中加载全部结果。</Alert>}
          {busy && <div role="status">{stopping ? '正在停止导出…' : written
            ? '已写入临时文件 '+written.toLocaleString()+' 行' : '正在准备导出…'}</div>}
          {choice?.count === 0 && <Alert>此范围没有数据，请调整筛选或选择其他范围。</Alert>}
          {error && <Alert tone="danger">{error}</Alert>}
        </div>
      </DialogBody>
      <DialogFooter>
        {busy ? <Button disabled={stopping} onClick={()=>{
          if (!current.current) return;
          setStopping(true);
          void getApi().io.cancelJob(current.current).catch(error=>{setStopping(false);setError(formatError(error));});
        }}>停止导出</Button> : <Button onClick={onClose}>取消</Button>}
        <Button variant="primary" onClick={handleExport} busy={busy} disabled={!choice || choice.count === 0}>
          {busy ? '正在导出…' : '选择路径并导出'}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
