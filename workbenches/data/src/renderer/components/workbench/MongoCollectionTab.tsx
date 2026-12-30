import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Braces,
  ChevronLeft,
  ChevronRight,
  Download,
  Edit3,
  ListTree,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  AlignLeft,
  Table2,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type { MongoFindResponse } from '@host/src/shared/types/nosql';
import type { WorkspaceTab } from '@host/src/shared/types/workspace';
import { formatCellValue, formatDuration, formatError, tryPrettyJson } from '@host/src/shared/utils/formatters';
import { getApi } from '@host/src/renderer/services/api';
import { useAppStore } from '@host/src/renderer/store/useAppStore';
import { CodeEditor } from '@host/src/renderer/components/common/CodeEditor';
import { ExportModal } from '../modals/ExportModal';
import { ImportModal } from '../modals/ImportModal';

interface MongoCollectionTabProps {
  tab: WorkspaceTab;
}

export const MongoCollectionTab: React.FC<MongoCollectionTabProps> = ({ tab }) => {
  const settings = useAppStore((s) => s.settings);
  const pushToast = useAppStore((s) => s.pushToast);

  const database = tab.database || '';
  const collection = tab.collection || '';

  const [filterJson, setFilterJson] = useState('{}');
  const [sortJson, setSortJson] = useState('{}');
  const [projectionJson, setProjectionJson] = useState('{}');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [viewMode, setViewMode] = useState<'json' | 'table' | 'indexes'>('json');

  const [data, setData] = useState<MongoFindResponse | null>(null);
  const [loading, setLoading] = useState(false);

  // Document Editor Modal State
  const [docModalOpen, setDocModalOpen] = useState(false);
  const [editingId, setEditingId] = useState<unknown>(undefined);
  const [docDraft, setDocDraft] = useState('{\n  \n}');
  const [docError, setDocError] = useState<string | null>(null);
  const [savingDoc, setSavingDoc] = useState(false);

  const [exportOpen, setExportOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);

  const loadDocs = useCallback(async () => {
    setLoading(true);
    try {
      const res = await getApi().mongo.findDocuments({
        connectionId: tab.connectionId,
        database,
        collection,
        filterJson,
        sortJson,
        projectionJson,
        page,
        pageSize,
      });
      setData(res);
    } catch (err) {
      pushToast({ level: 'error', title: '查询集合文档失败', detail: formatError(err) });
    } finally {
      setLoading(false);
    }
  }, [tab.connectionId, database, collection, filterJson, sortJson, projectionJson, page, pageSize]);

  useEffect(() => {
    loadDocs();
  }, [loadDocs]);

  const allColumns = useMemo(() => {
    if (!data) return [];
    const set = new Set<string>(['_id']);
    for (const d of data.documents) {
      for (const k of Object.keys(d)) set.add(k);
    }
    return Array.from(set);
  }, [data]);

  const openInsertModal = () => {
    setEditingId(undefined);
    setDocDraft('{\n  "name": "",\n  "createdAt": "' + new Date().toISOString() + '"\n}');
    setDocError(null);
    setDocModalOpen(true);
  };

  const openEditModal = (doc: Record<string, unknown>) => {
    setEditingId(doc._id);
    setDocDraft(JSON.stringify(doc, null, 2));
    setDocError(null);
    setDocModalOpen(true);
  };

  const handleSaveDoc = async () => {
    const check = tryPrettyJson(docDraft);
    if (!check.valid) {
      setDocError(check.error || 'JSON 格式不正确');
      return;
    }
    setSavingDoc(true);
    setDocError(null);
    try {
      if (editingId === undefined) {
        const res = await getApi().mongo.insertDocument(
          tab.connectionId,
          database,
          collection,
          docDraft
        );
        if (res.success) {
          pushToast({ level: 'success', title: '已插入新文档', detail: `_id: ${res.insertedId}` });
          setDocModalOpen(false);
          loadDocs();
        } else {
          setDocError(res.error || '插入失败');
        }
      } else {
        const res = await getApi().mongo.updateDocument(
          tab.connectionId,
          database,
          collection,
          editingId,
          docDraft
        );
        if (res.success) {
          pushToast({ level: 'success', title: '文档更新成功' });
          setDocModalOpen(false);
          loadDocs();
        } else {
          setDocError(res.error || '更新失败');
        }
      }
    } finally {
      setSavingDoc(false);
    }
  };

  const handleDeleteDoc = async (doc: Record<string, unknown>) => {
    if (!confirm(`确认删除 _id = ${String(doc._id)} 的文档吗？`)) return;
    const res = await getApi().mongo.deleteDocument(
      tab.connectionId,
      database,
      collection,
      doc._id
    );
    if (res.success) {
      pushToast({ level: 'info', title: '文档已删除' });
      loadDocs();
    } else {
      pushToast({ level: 'error', title: '删除文档失败', detail: res.error });
    }
  };

  const totalPages = data ? Math.max(1, Math.ceil(data.totalCount / pageSize)) : 1;

  return (
    <div className="h-full flex flex-col bg-[var(--cb-canvas)]">
      {/* Query Filter Bar */}
      <div className="shrink-0 px-3 py-2 border-b border-[var(--cb-border)] bg-[var(--cb-panel)] space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center flex-1 min-w-[220px] rounded-md bg-[var(--cb-input)] border border-[var(--cb-border)] focus-within:border-green-500 overflow-hidden">
            <span className="px-2 text-[11px] font-mono-code text-green-400 border-r border-[var(--cb-border)]">
              Filter
            </span>
            <input
              value={filterJson}
              onChange={(e) => setFilterJson(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && (setPage(1), loadDocs())}
              placeholder='{ "status": "active" }'
              className="flex-1 px-2.5 py-1 text-xs font-mono-code bg-transparent outline-none"
            />
          </div>

          <div className="flex items-center w-52 rounded-md bg-[var(--cb-input)] border border-[var(--cb-border)] focus-within:border-green-500 overflow-hidden">
            <span className="px-2 text-[11px] font-mono-code text-cyan-400 border-r border-[var(--cb-border)]">
              Sort
            </span>
            <input
              value={sortJson}
              onChange={(e) => setSortJson(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && (setPage(1), loadDocs())}
              placeholder='{ "_id": -1 }'
              className="flex-1 px-2 py-1 text-xs font-mono-code bg-transparent outline-none"
            />
          </div>

          <div className="flex items-center w-48 rounded-md bg-[var(--cb-input)] border border-[var(--cb-border)] focus-within:border-green-500 overflow-hidden">
            <span className="px-2 text-[11px] font-mono-code text-amber-400 border-r border-[var(--cb-border)]">
              Project
            </span>
            <input
              value={projectionJson}
              onChange={(e) => setProjectionJson(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && (setPage(1), loadDocs())}
              placeholder="{}"
              className="flex-1 px-2 py-1 text-xs font-mono-code bg-transparent outline-none"
            />
          </div>

          <button
            onClick={() => {
              setPage(1);
              loadDocs();
            }}
            disabled={loading}
            className="flex items-center gap-1.5 px-3 py-1 rounded-md text-xs font-semibold bg-green-600 hover:bg-green-500 text-white"
          >
            {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5 fill-current" />}
            查询
          </button>
        </div>

        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <button
              onClick={openInsertModal}
              className="flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium border border-green-500/35 bg-green-500/12 text-green-300 hover:bg-green-500/20"
            >
              <Plus className="w-3.5 h-3.5" />
              插入文档
            </button>

            <div className="flex items-center rounded-md bg-[var(--cb-canvas)] p-0.5 border border-[var(--cb-border)] text-[11px]">
              <button
                onClick={() => setViewMode('json')}
                className={`flex items-center gap-1 px-2 py-0.5 rounded ${
                  viewMode === 'json' ? 'bg-[var(--cb-primary)] text-white' : 'text-[var(--cb-secondary)]'
                }`}
              >
                <Braces className="w-3 h-3" />
                JSON 文档
              </button>
              <button
                onClick={() => setViewMode('table')}
                className={`flex items-center gap-1 px-2 py-0.5 rounded ${
                  viewMode === 'table' ? 'bg-[var(--cb-primary)] text-white' : 'text-[var(--cb-secondary)]'
                }`}
              >
                <Table2 className="w-3 h-3" />
                表格视图
              </button>
              <button
                onClick={() => setViewMode('indexes')}
                className={`flex items-center gap-1 px-2 py-0.5 rounded ${
                  viewMode === 'indexes' ? 'bg-[var(--cb-primary)] text-white' : 'text-[var(--cb-secondary)]'
                }`}
              >
                <ListTree className="w-3 h-3" />
                索引 ({data?.indexes.length ?? 0})
              </button>
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              onClick={loadDocs}
              className="p-1.5 rounded hover:bg-[var(--cb-hover)] text-[var(--cb-secondary)]"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
            <button
              onClick={() => setImportOpen(true)}
              className="flex items-center gap-1 px-2 py-1 rounded text-xs text-[var(--cb-secondary)] hover:bg-[var(--cb-hover)]"
            >
              <Upload className="w-3.5 h-3.5" />
              导入
            </button>
            <button
              onClick={() => setExportOpen(true)}
              className="flex items-center gap-1 px-2 py-1 rounded text-xs text-[var(--cb-secondary)] hover:bg-[var(--cb-hover)]"
            >
              <Download className="w-3.5 h-3.5" />
              导出
            </button>
          </div>
        </div>
      </div>

      {/* Main Content */}
      <div className="flex-1 min-h-0 overflow-auto p-3">
        {loading && !data ? (
          <div className="h-full flex items-center justify-center gap-2 text-xs text-[var(--cb-muted)]">
            <Loader2 className="w-4 h-4 animate-spin text-green-400" />
            加载集合文档中...
          </div>
        ) : viewMode === 'indexes' ? (
          <div className="space-y-2 max-w-3xl">
            {(data?.indexes || []).map((idx) => (
              <div
                key={idx.name}
                className="p-3 rounded-lg border border-[var(--cb-border)] bg-[var(--cb-panel)] flex items-center justify-between"
              >
                <div>
                  <div className="text-xs font-semibold font-mono-code text-[var(--cb-text)]">
                    {idx.name}
                  </div>
                  <div className="text-[11px] font-mono-code text-cyan-400 mt-0.5">
                    {JSON.stringify(idx.key)}
                  </div>
                </div>
                {idx.unique && (
                  <span className="text-[10px] px-2 py-0.5 rounded bg-brand-500/20 text-[var(--cb-accent)] font-semibold">
                    UNIQUE
                  </span>
                )}
              </div>
            ))}
          </div>
        ) : viewMode === 'table' ? (
          <div className="rounded-lg border border-[var(--cb-border)] overflow-auto">
            <table className="w-full border-collapse text-xs font-mono-code">
              <thead className="sticky top-0 bg-[var(--cb-surface)]">
                <tr>
                  <th className="px-2 py-1.5 border-b border-r border-[var(--cb-border)] w-16 text-center">
                    操作
                  </th>
                  {allColumns.map((col) => (
                    <th
                      key={col}
                      className="px-3 py-1.5 text-left font-semibold border-b border-r border-[var(--cb-border)] whitespace-nowrap"
                    >
                      {col}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {(data?.documents || []).map((doc, i) => (
                  <tr key={i} className="hover:bg-[var(--cb-hover)]/60 even:bg-[var(--cb-stripe)]">
                    <td className="px-2 py-1 border-b border-r border-[var(--cb-border)] text-center">
                      <div className="flex items-center justify-center gap-1">
                        <button
                          onClick={() => openEditModal(doc)}
                          className="p-1 rounded hover:bg-brand-500/20 text-[var(--cb-secondary)] hover:text-[var(--cb-accent)]"
                        >
                          <Edit3 className="w-3 h-3" />
                        </button>
                        <button
                          onClick={() => handleDeleteDoc(doc)}
                          className="p-1 rounded hover:bg-rose-500/20 text-[var(--cb-secondary)] hover:text-rose-400"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    </td>
                    {allColumns.map((col) => {
                      const cell = formatCellValue(doc[col]);
                      return (
                        <td
                          key={col}
                          className="px-3 py-1 border-b border-r border-[var(--cb-border)] max-w-[280px] truncate whitespace-nowrap"
                        >
                          {cell.isNull ? (
                            <span className="text-[10px] italic text-[var(--cb-muted)]">null</span>
                          ) : (
                            cell.text
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="space-y-2.5">
            {(data?.documents || []).map((doc, idx) => (
              <div
                key={String(doc._id ?? idx)}
                className="group rounded-lg border border-[var(--cb-border)] bg-[var(--cb-panel)] hover:border-green-500/40 overflow-hidden transition-colors"
              >
                <div className="flex items-center justify-between px-3 py-1.5 border-b border-[var(--cb-border)] bg-[var(--cb-surface)]/60 text-[11px]">
                  <span className="font-mono-code text-green-400 font-medium">
                    #{(page - 1) * pageSize + idx + 1} · _id: {String(doc._id ?? 'N/A')}
                  </span>
                  <div className="flex items-center gap-1">
                    <button
                      onClick={() => openEditModal(doc)}
                      className="flex items-center gap-1 px-2 py-0.5 rounded hover:bg-brand-500/20 text-[var(--cb-secondary)] hover:text-[var(--cb-accent)]"
                    >
                      <Edit3 className="w-3 h-3" />
                      编辑
                    </button>
                    <button
                      onClick={() => handleDeleteDoc(doc)}
                      className="flex items-center gap-1 px-2 py-0.5 rounded hover:bg-rose-500/20 text-[var(--cb-secondary)] hover:text-rose-400"
                    >
                      <Trash2 className="w-3 h-3" />
                      删除
                    </button>
                  </div>
                </div>
                <pre className="p-3 font-mono-code text-xs text-[var(--cb-text)] overflow-x-auto leading-relaxed">
                  {JSON.stringify(doc, null, 2)}
                </pre>
              </div>
            ))}
            {data && data.documents.length === 0 && (
              <div className="py-12 text-center text-xs text-[var(--cb-muted)]">
                当前条件下没有匹配的文档
              </div>
            )}
          </div>
        )}
      </div>

      {/* Footer */}
      <div className="h-9 shrink-0 flex items-center justify-between px-3 border-t border-[var(--cb-border)] bg-[var(--cb-panel)] text-[11px] text-[var(--cb-secondary)]">
        <div className="flex items-center gap-3">
          <span>匹配 {data?.totalCount ?? 0} 条文档</span>
          {data && <span className="text-[var(--cb-muted)]">{formatDuration(data.durationMs)}</span>}
        </div>
        <div className="flex items-center gap-2">
          <select
            value={pageSize}
            onChange={(e) => {
              setPageSize(Number(e.target.value));
              setPage(1);
            }}
            className="px-2 py-0.5 rounded bg-[var(--cb-input)] border border-[var(--cb-border)] outline-none"
          >
            {[25, 50, 100].map((n) => (
              <option key={n} value={n}>
                {n} 条/页
              </option>
            ))}
          </select>
          <button
            disabled={page <= 1}
            onClick={() => setPage((p) => Math.max(1, p - 1))}
            className="p-1 rounded hover:bg-[var(--cb-hover)] disabled:opacity-35"
          >
            <ChevronLeft className="w-4 h-4" />
          </button>
          <span>
            {page} / {totalPages}
          </span>
          <button
            disabled={page >= totalPages}
            onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            className="p-1 rounded hover:bg-[var(--cb-hover)] disabled:opacity-35"
          >
            <ChevronRight className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* JSON Document Editor Modal */}
      {docModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-sm p-4">
          <div className="w-full max-w-2xl rounded-xl border border-[var(--cb-border-strong)] bg-[var(--cb-panel)] shadow-2xl overflow-hidden flex flex-col h-[75vh]">
            <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--cb-border)] bg-[var(--cb-sidebar)]">
              <span className="text-xs font-semibold">
                {editingId === undefined ? `插入新文档 · ${collection}` : `编辑文档 · _id: ${String(editingId)}`}
              </span>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => {
                    const fmt = tryPrettyJson(docDraft);
                    if (fmt.valid) {
                      setDocDraft(fmt.formatted);
                      setDocError(null);
                    } else {
                      setDocError(fmt.error || 'JSON 语法错误');
                    }
                  }}
                  className="flex items-center gap-1 px-2 py-1 rounded text-[11px] border border-[var(--cb-border-strong)] hover:bg-[var(--cb-hover)]"
                >
                  <AlignLeft className="w-3.5 h-3.5" />
                  格式化 JSON
                </button>
                <button onClick={() => setDocModalOpen(false)} className="p-1 text-[var(--cb-muted)]">
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="flex-1 min-h-0">
              <CodeEditor
                value={docDraft}
                onChange={setDocDraft}
                language="json"
                theme={settings.theme}
              />
            </div>

            {docError && (
              <div className="px-4 py-2 text-xs text-rose-300 bg-rose-500/15 border-t border-rose-500/35">
                {docError}
              </div>
            )}

            <div className="flex justify-end gap-2 px-4 py-3 border-t border-[var(--cb-border)] bg-[var(--cb-sidebar)]">
              <button
                onClick={() => setDocModalOpen(false)}
                className="px-3 py-1.5 text-xs rounded-md text-[var(--cb-secondary)] hover:bg-[var(--cb-hover)]"
              >
                取消
              </button>
              <button
                onClick={handleSaveDoc}
                disabled={savingDoc}
                className="px-4 py-1.5 text-xs font-semibold rounded-md bg-green-600 hover:bg-green-500 text-white disabled:opacity-50"
              >
                {savingDoc ? '保存中...' : '保存文档'}
              </button>
            </div>
          </div>
        </div>
      )}

      <ExportModal
        open={exportOpen}
        connectionId={tab.connectionId}
        dbType="mongodb"
        database={database}
        tableOrCollection={collection}
        currentRows={data?.documents}
        onClose={() => setExportOpen(false)}
      />

      <ImportModal
        open={importOpen}
        connectionId={tab.connectionId}
        dbType="mongodb"
        database={database}
        tableOrCollection={collection}
        onImported={loadDocs}
        onClose={() => setImportOpen(false)}
      />
    </div>
  );
};
