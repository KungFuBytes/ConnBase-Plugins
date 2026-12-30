import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Braces,
  ChevronLeft,
  ChevronRight,
  Download,
  Edit3,
  FileCode2,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Settings2,
  AlignLeft,
  Table2,
  Trash2,
  X,
} from 'lucide-react';
import type { EsDocumentHit, EsSearchResponse } from '@host/src/shared/types/nosql';
import type { WorkspaceTab } from '@host/src/shared/types/workspace';
import { formatCellValue, formatError, tryPrettyJson } from '@host/src/shared/utils/formatters';
import { getApi } from '@host/src/renderer/services/api';
import { useAppStore } from '@host/src/renderer/store/useAppStore';
import { CodeEditor } from '@host/src/renderer/components/common/CodeEditor';
import { ExportModal } from '../modals/ExportModal';

interface ElasticsearchIndexTabProps {
  tab: WorkspaceTab;
}

const DEFAULT_DSL = `{\n  "query": {\n    "match_all": {}\n  }\n}`;

export const ElasticsearchIndexTab: React.FC<ElasticsearchIndexTabProps> = ({ tab }) => {
  const settings = useAppStore((s) => s.settings);
  const pushToast = useAppStore((s) => s.pushToast);

  const indexName = tab.esIndex || '';
  const [dsl, setDsl] = useState(DEFAULT_DSL);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [viewMode, setViewMode] = useState<'json' | 'table' | 'mapping' | 'settings'>('json');
  const [data, setData] = useState<EsSearchResponse | null>(null);
  const [loading, setLoading] = useState(false);

  // Doc Modal
  const [docModalOpen, setDocModalOpen] = useState(false);
  const [editingId, setEditingId] = useState<string>('');
  const [docDraft, setDocDraft] = useState('{\n  \n}');
  const [docError, setDocError] = useState<string | null>(null);
  const [savingDoc, setSavingDoc] = useState(false);

  const [exportOpen, setExportOpen] = useState(false);

  const runSearch = useCallback(
    async (overrideDsl?: string) => {
      setLoading(true);
      try {
        const res = await getApi().es.search({
          connectionId: tab.connectionId,
          index: indexName,
          queryJson: overrideDsl ?? dsl,
          page,
          pageSize,
        });
        setData(res);
      } catch (err) {
        pushToast({ level: 'error', title: `Elasticsearch 查询失败 (${indexName})`, detail: formatError(err) });
      } finally {
        setLoading(false);
      }
    },
    [tab.connectionId, indexName, dsl, page, pageSize]
  );

  useEffect(() => {
    runSearch();
  }, [runSearch]);

  const flatRows = useMemo(() => {
    if (!data) return [];
    return data.hits.map((h) => ({ _id: h._id, _score: h._score, ...h._source }));
  }, [data]);

  const allCols = useMemo(() => {
    const s = new Set<string>(['_id', '_score']);
    for (const r of flatRows) {
      for (const k of Object.keys(r)) s.add(k);
    }
    return Array.from(s);
  }, [flatRows]);

  const openNewDoc = () => {
    setEditingId('');
    setDocDraft('{\n  "title": "",\n  "timestamp": "' + new Date().toISOString() + '"\n}');
    setDocError(null);
    setDocModalOpen(true);
  };

  const openEditDoc = (hit: EsDocumentHit) => {
    setEditingId(hit._id);
    setDocDraft(JSON.stringify(hit._source, null, 2));
    setDocError(null);
    setDocModalOpen(true);
  };

  const handleSaveDoc = async () => {
    const chk = tryPrettyJson(docDraft);
    if (!chk.valid) {
      setDocError(chk.error || 'JSON 格式不正确');
      return;
    }
    setSavingDoc(true);
    try {
      const res = await getApi().es.indexDocument(
        tab.connectionId,
        indexName,
        docDraft,
        editingId.trim() || undefined
      );
      if (res.success) {
        pushToast({ level: 'success', title: `文档已写入 (_id: ${res.id})` });
        setDocModalOpen(false);
        runSearch();
      } else {
        setDocError(res.error || '写入失败');
      }
    } finally {
      setSavingDoc(false);
    }
  };

  const handleDeleteDoc = async (id: string) => {
    if (!confirm(`确定删除 _id = ${id} 的文档？`)) return;
    const res = await getApi().es.deleteDocument(tab.connectionId, indexName, id);
    if (res.success) {
      pushToast({ level: 'info', title: '文档已删除' });
      runSearch();
    } else {
      pushToast({ level: 'error', title: '删除文档失败', detail: res.error });
    }
  };

  const totalPages = data ? Math.max(1, Math.ceil(data.total / pageSize)) : 1;

  return (
    <div className="h-full flex flex-col bg-[var(--cb-canvas)]">
      {/* DSL Query Editor Panel */}
      <div className="h-44 shrink-0 flex flex-col border-b border-[var(--cb-border)] bg-[var(--cb-panel)]">
        <div className="flex items-center justify-between px-3 py-1.5 border-b border-[var(--cb-border)] bg-[var(--cb-sidebar)]">
          <div className="flex items-center gap-2">
            <button
              onClick={() => {
                setPage(1);
                runSearch();
              }}
              disabled={loading}
              className="flex items-center gap-1.5 px-3 py-1 rounded text-xs font-semibold bg-cyan-600 hover:bg-cyan-500 text-white disabled:opacity-50"
            >
              {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5 fill-current" />}
              执行 DSL
            </button>
            <span className="text-xs font-mono-code text-[var(--cb-secondary)]">
              POST /{indexName}/_search
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              onClick={() => {
                const fmt = tryPrettyJson(dsl);
                if (fmt.valid) setDsl(fmt.formatted);
              }}
              className="flex items-center gap-1 px-2 py-1 rounded text-xs text-[var(--cb-secondary)] hover:bg-[var(--cb-hover)]"
            >
              <AlignLeft className="w-3.5 h-3.5" />
              格式化 DSL
            </button>
            <button
              onClick={openNewDoc}
              className="flex items-center gap-1 px-2.5 py-1 rounded text-xs font-medium border border-cyan-500/35 bg-cyan-500/12 text-cyan-700 dark:text-cyan-300 hover:bg-cyan-500/20"
            >
              <Plus className="w-3.5 h-3.5" />
              写入文档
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

        <div className="flex-1 min-h-0">
          <CodeEditor
            value={dsl}
            onChange={setDsl}
            language="json"
            theme={settings.theme}
            onExecute={(txt) => {
              setPage(1);
              runSearch(txt);
            }}
          />
        </div>
      </div>

      {/* View Switcher Bar */}
      <div className="shrink-0 flex items-center justify-between px-3 py-1.5 border-b border-[var(--cb-border)] bg-[var(--cb-panel)]">
        <div className="flex items-center rounded-md bg-[var(--cb-canvas)] p-0.5 border border-[var(--cb-border)] text-[11px]">
          {(
            [
              ['json', 'JSON 文档', Braces],
              ['table', '表格视图', Table2],
              ['mapping', 'Mapping 映射', FileCode2],
              ['settings', 'Settings 配置', Settings2],
            ] as const
          ).map(([k, label, Icon]) => (
            <button
              key={k}
              onClick={() => setViewMode(k)}
              className={`flex items-center gap-1 px-2.5 py-0.5 rounded ${
                viewMode === k ? 'bg-cyan-600 text-white' : 'text-[var(--cb-secondary)]'
              }`}
            >
              <Icon className="w-3 h-3" />
              {label}
            </button>
          ))}
        </div>

        <button
          onClick={() => runSearch()}
          className="p-1 rounded hover:bg-[var(--cb-hover)] text-[var(--cb-secondary)]"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {/* Results Area */}
      <div className="flex-1 min-h-0 overflow-auto p-3">
        {viewMode === 'mapping' ? (
          <pre className="p-3 rounded-lg border border-[var(--cb-border)] bg-[var(--cb-panel)] font-mono-code text-xs overflow-auto">
            {JSON.stringify(data?.mapping ?? {}, null, 2)}
          </pre>
        ) : viewMode === 'settings' ? (
          <pre className="p-3 rounded-lg border border-[var(--cb-border)] bg-[var(--cb-panel)] font-mono-code text-xs overflow-auto">
            {JSON.stringify(data?.settings ?? {}, null, 2)}
          </pre>
        ) : viewMode === 'table' ? (
          <div className="rounded-lg border border-[var(--cb-border)] overflow-auto">
            <table className="w-full border-collapse text-xs font-mono-code">
              <thead className="sticky top-0 bg-[var(--cb-surface)]">
                <tr>
                  <th className="px-2 py-1.5 border-b border-r border-[var(--cb-border)] w-16 text-center">
                    操作
                  </th>
                  {allCols.map((col) => (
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
                {(data?.hits || []).map((hit, idx) => (
                  <tr key={hit._id || idx} className="hover:bg-[var(--cb-hover)]/60 even:bg-[var(--cb-stripe)]">
                    <td className="px-2 py-1 border-b border-r border-[var(--cb-border)] text-center">
                      <div className="flex items-center justify-center gap-1">
                        <button
                          onClick={() => openEditDoc(hit)}
                          className="p-1 rounded hover:bg-brand-500/20 text-[var(--cb-secondary)] hover:text-[var(--cb-accent)]"
                        >
                          <Edit3 className="w-3 h-3" />
                        </button>
                        <button
                          onClick={() => handleDeleteDoc(hit._id)}
                          className="p-1 rounded hover:bg-rose-500/20 text-[var(--cb-secondary)] hover:text-rose-400"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    </td>
                    {allCols.map((col) => {
                      const raw = col === '_id' ? hit._id : col === '_score' ? hit._score : hit._source[col];
                      const cell = formatCellValue(raw);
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
            {(data?.hits || []).map((hit, i) => (
              <div
                key={hit._id || i}
                className="rounded-lg border border-[var(--cb-border)] bg-[var(--cb-panel)] hover:border-cyan-500/45 overflow-hidden"
              >
                <div className="flex items-center justify-between px-3 py-1.5 border-b border-[var(--cb-border)] bg-[var(--cb-surface)]/60 text-[11px]">
                  <span className="font-mono-code text-cyan-500 dark:text-cyan-400 font-medium">
                    #{(page - 1) * pageSize + i + 1} · _id: {hit._id}
                    {hit._score !== null ? ` · score: ${hit._score}` : ''}
                  </span>
                  <div className="flex items-center gap-1">
                    <button
                      onClick={() => openEditDoc(hit)}
                      className="flex items-center gap-1 px-2 py-0.5 rounded hover:bg-brand-500/20 text-[var(--cb-secondary)] hover:text-[var(--cb-accent)]"
                    >
                      <Edit3 className="w-3 h-3" />
                      编辑
                    </button>
                    <button
                      onClick={() => handleDeleteDoc(hit._id)}
                      className="flex items-center gap-1 px-2 py-0.5 rounded hover:bg-rose-500/20 text-[var(--cb-secondary)] hover:text-rose-400"
                    >
                      <Trash2 className="w-3 h-3" />
                      删除
                    </button>
                  </div>
                </div>
                <pre className="p-3 font-mono-code text-xs overflow-x-auto leading-relaxed">
                  {JSON.stringify(hit._source, null, 2)}
                </pre>
              </div>
            ))}
            {data && data.hits.length === 0 && (
              <div className="py-10 text-center text-xs text-[var(--cb-muted)]">无匹配文档</div>
            )}
          </div>
        )}
      </div>

      {/* Footer */}
      <div className="h-9 shrink-0 flex items-center justify-between px-3 border-t border-[var(--cb-border)] bg-[var(--cb-panel)] text-[11px] text-[var(--cb-secondary)]">
        <div className="flex items-center gap-3">
          <span>命中 {data?.total ?? 0} 条文档</span>
          {data && <span className="text-[var(--cb-muted)]">took {data.tookMs} ms</span>}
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

      {/* Document Editor Modal */}
      {docModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-sm p-4">
          <div className="w-full max-w-2xl rounded-xl border border-[var(--cb-border-strong)] bg-[var(--cb-panel)] shadow-2xl overflow-hidden flex flex-col h-[75vh]">
            <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--cb-border)] bg-[var(--cb-sidebar)]">
              <div className="flex items-center gap-2">
                <span className="text-xs font-semibold">文档编辑 · {indexName}</span>
                <input
                  value={editingId}
                  onChange={(e) => setEditingId(e.target.value)}
                  placeholder="_id（留空自动生成）"
                  className="px-2 py-0.5 text-xs font-mono-code rounded bg-[var(--cb-input)] border border-[var(--cb-border)] outline-none w-44"
                />
              </div>
              <button onClick={() => setDocModalOpen(false)} className="p-1 text-[var(--cb-muted)]">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="flex-1 min-h-0">
              <CodeEditor value={docDraft} onChange={setDocDraft} language="json" theme={settings.theme} />
            </div>
            {docError && (
              <div className="px-4 py-2 text-xs text-rose-400 bg-rose-500/15 border-t border-rose-500/35">
                {docError}
              </div>
            )}
            <div className="flex justify-end gap-2 px-4 py-3 border-t border-[var(--cb-border)] bg-[var(--cb-sidebar)]">
              <button
                onClick={() => setDocModalOpen(false)}
                className="px-3 py-1.5 text-xs rounded text-[var(--cb-secondary)] hover:bg-[var(--cb-hover)]"
              >
                取消
              </button>
              <button
                onClick={handleSaveDoc}
                disabled={savingDoc}
                className="px-4 py-1.5 text-xs font-semibold rounded bg-cyan-600 hover:bg-cyan-500 text-white disabled:opacity-50"
              >
                {savingDoc ? '写入中...' : '保存文档'}
              </button>
            </div>
          </div>
        </div>
      )}

      <ExportModal
        open={exportOpen}
        connectionId={tab.connectionId}
        dbType="elasticsearch"
        database={indexName}
        tableOrCollection={indexName}
        currentRows={flatRows}
        onClose={() => setExportOpen(false)}
      />
    </div>
  );
};
