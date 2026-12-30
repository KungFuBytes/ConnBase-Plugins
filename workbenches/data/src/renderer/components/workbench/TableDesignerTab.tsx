import React, { useCallback, useEffect, useState } from 'react';
import {
  Code2,
  KeyRound,
  ListTree,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
} from 'lucide-react';
import type { ColumnDraft, IndexDraft, TableStructure } from '@host/src/shared/types/database';
import type { WorkspaceTab } from '@host/src/shared/types/workspace';
import { formatError } from '@host/src/shared/utils/formatters';
import { isSqlDb, type SqlDialect } from '@host/src/shared/utils/sqlUtils';
import { getApi } from '@host/src/renderer/services/api';
import { Button } from '@host/src/renderer/design-system/index';
import { useAppStore } from '@host/src/renderer/store/useAppStore';
import { CodeEditor } from '@host/src/renderer/components/common/CodeEditor';
import { SqlPreviewModal } from '../modals/SqlPreviewModal';

interface TableDesignerTabProps {
  tab: WorkspaceTab;
}

const TYPE_SUGGESTIONS: Record<SqlDialect, string[]> = {
  sqlite: ['INTEGER', 'TEXT', 'REAL', 'BLOB', 'NUMERIC'],
  mysql: [
    'BIGINT',
    'INT',
    'VARCHAR(255)',
    'TEXT',
    'DECIMAL(12,2)',
    'BOOLEAN',
    'DATETIME',
    'TIMESTAMP',
    'JSON',
  ],
  postgresql: [
    'BIGINT',
    'INTEGER',
    'VARCHAR(255)',
    'TEXT',
    'NUMERIC(12,2)',
    'BOOLEAN',
    'TIMESTAMPTZ',
    'JSONB',
    'UUID',
  ],
  dameng: [
    'BIGINT',
    'INTEGER',
    'VARCHAR(255)',
    'CLOB',
    'NUMBER(12,2)',
    'TIMESTAMP',
    'DATE',
    'BIT',
  ],
  kingbase: [
    'BIGINT',
    'INTEGER',
    'VARCHAR(255)',
    'TEXT',
    'NUMERIC(12,2)',
    'BOOLEAN',
    'TIMESTAMP',
    'JSONB',
  ],
  opengauss: [
    'BIGINT',
    'INTEGER',
    'VARCHAR(255)',
    'TEXT',
    'NUMERIC(12,2)',
    'BOOLEAN',
    'TIMESTAMP',
    'JSONB',
  ],
  oceanbase: [
    'BIGINT',
    'INT',
    'VARCHAR(255)',
    'TEXT',
    'DECIMAL(12,2)',
    'BOOLEAN',
    'DATETIME',
    'JSON',
  ],
  clickhouse: [
    'UInt64',
    'Int64',
    'Int32',
    'String',
    'Float64',
    'Decimal(12,2)',
    'DateTime',
    'Date',
    'Nullable(String)',
  ],
  mssql: [
    'BIGINT',
    'INT',
    'NVARCHAR(255)',
    'NVARCHAR(MAX)',
    'DECIMAL(12,2)',
    'BIT',
    'DATETIME2',
    'UNIQUEIDENTIFIER',
  ],
};

export const TableDesignerTab: React.FC<TableDesignerTabProps> = ({ tab }) => {
  const settings = useAppStore((s) => s.settings);
  const loadTableStructure = useAppStore((s) => s.loadTableStructure);
  const refreshSchema = useAppStore((s) => s.refreshSchema);
  const updateTab = useAppStore((s) => s.updateTab);
  const pushToast = useAppStore((s) => s.pushToast);

  const dialect: SqlDialect = isSqlDb(tab.dbType) ? tab.dbType : 'sqlite';
  const database = tab.database || '';
  const isNewTable = !tab.table;

  const [subTab, setSubTab] = useState<'columns' | 'indexes' | 'ddl'>('columns');
  const [tableName, setTableName] = useState(tab.table || 'new_table');
  const [structure, setStructure] = useState<TableStructure | null>(null);
  const [columns, setColumns] = useState<ColumnDraft[]>([]);
  const [indexes, setIndexes] = useState<IndexDraft[]>([]);
  const [loading, setLoading] = useState(false);

  const [preview, setPreview] = useState<{token:string; statements:string[]; draft:string}>();
  const [previewing, setPreviewing] = useState(false);
  const [applying, setApplying] = useState(false);

  const initLoad = useCallback(async () => {
    if (isNewTable) {
      setColumns([
        {
          name: 'id',
          type: dialect === 'sqlite' ? 'INTEGER' : 'BIGINT',
          nullable: false,
          defaultValue: null,
          primaryKey: true,
          autoIncrement: true,
          status: 'added',
        },
        {
          name: 'name',
          type: dialect === 'sqlite' ? 'TEXT' : 'VARCHAR(255)',
          nullable: false,
          defaultValue: null,
          primaryKey: false,
          status: 'added',
        },
        {
          name: 'created_at',
          type: dialect === 'sqlite' ? 'TEXT' : 'TIMESTAMP',
          nullable: false,
          defaultValue: dialect === 'sqlite' ? "(datetime('now'))" : 'CURRENT_TIMESTAMP',
          primaryKey: false,
          status: 'added',
        },
      ]);
      setIndexes([]);
      return;
    }

    setLoading(true);
    try {
      const struct = await loadTableStructure(tab.connectionId, database, tab.table!, tab.schema, true);
      if (struct) {
        setStructure(struct);
        setColumns(
          struct.columns.map((c) => ({
            ...c,
            originalName: c.name,
            status: 'existing',
          }))
        );
        setIndexes(
          struct.indexes.map((i) => ({
            name: i.name,
            columns: i.columns,
            unique: i.unique,
            status: 'existing',
          }))
        );
      }
    } finally {
      setLoading(false);
    }
  }, [isNewTable, tab.connectionId, database, tab.table, tab.schema, dialect, loadTableStructure]);

  useEffect(() => {
    initLoad();
  }, [initLoad]);

  const hasChanges =
    isNewTable ||
    columns.some((c) => c.status !== 'existing') ||
    indexes.some((i) => i.status !== 'existing');

  const updateCol = (idx: number, patch: Partial<ColumnDraft>) => {
    setColumns((prev) =>
      prev.map((c, i) => {
        if (i !== idx) return c;
        const nextStatus = c.status === 'added' ? 'added' : 'modified';
        return { ...c, ...patch, status: nextStatus };
      })
    );
  };

  const addColumn = () => {
    setColumns((prev) => [
      ...prev,
      {
        name: `col_${prev.length + 1}`,
        type: dialect === 'sqlite' ? 'TEXT' : 'VARCHAR(255)',
        nullable: true,
        defaultValue: null,
        primaryKey: false,
        status: 'added',
      },
    ]);
  };

  const toggleDeleteCol = (idx: number) => {
    setColumns((prev) => {
      const col = prev[idx];
      if (col.status === 'added') {
        return prev.filter((_, i) => i !== idx);
      }
      return prev.map((c, i) =>
        i === idx ? { ...c, status: c.status === 'deleted' ? 'existing' : 'deleted' } : c
      );
    });
  };

  const addIndex = () => {
    const firstCol = columns.find((c) => c.status !== 'deleted')?.name || 'id';
    setIndexes((prev) => [
      ...prev,
      {
        name: `idx_${tableName}_${firstCol}`,
        columns: [firstCol],
        unique: false,
        status: 'added',
      },
    ]);
  };

  const draft = {connectionId:tab.connectionId, database, schema:tab.schema,
    table:tableName.trim(), isNewTable, columns, indexes};
  const handlePreview = async () => {
    setPreviewing(true);
    try {
      const result = await getApi().sql.previewDDL(draft);
      setPreview({...result, draft:JSON.stringify(draft)});
    } catch (err) {
      pushToast({ level: 'error', title: '生成 DDL 预览失败', detail: formatError(err) });
    } finally {
      setPreviewing(false);
    }
  };

  const handleApply = async () => {
    if (applying) return;
    if (!preview || JSON.stringify(draft)!==preview.draft) {
      setPreview(undefined);
      pushToast({ level: 'warning', title: '设计内容已变化，请重新预览' });
      return;
    }
    setApplying(true);
    try {
      const res = await getApi().sql.applyDDL(preview.token);
      if (res.success) {
        pushToast({
          level: 'success',
          title: isNewTable ? `表 ${tableName} 创建成功` : `表结构变更已应用 (${res.statements.length} 条语句)`,
        });
        setPreview(undefined);
        await refreshSchema(tab.connectionId,true,'automatic');
        if (isNewTable) {
          updateTab(tab.id, { table: tableName.trim(), title: `设计 · ${tableName.trim()}` });
        } else {
          await initLoad();
        }
      } else {
        pushToast({ level: 'error', title: '应用 DDL 变更失败', detail: res.error });
      }
    } catch (err) {
      pushToast({ level: 'error', title: '表结构未确认更新', detail: formatError(err) });
    } finally {
      setPreview(undefined);
      setApplying(false);
    }
  };

  return (
    <div className="h-full flex flex-col bg-[var(--cb-canvas)]">
      {/* Toolbar */}
      <div className="shrink-0 flex items-center justify-between gap-2 px-3 py-2 border-b border-[var(--cb-border)] bg-[var(--cb-panel)]">
        <div className="flex items-center gap-3">
          {isNewTable ? (
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium text-[var(--cb-secondary)]">新建表名:</span>
              <input
                value={tableName}
                onChange={(e) => setTableName(e.target.value)}
                className="px-2.5 py-1 text-xs font-mono-code rounded bg-[var(--cb-input)] border border-[var(--cb-border-strong)] focus:border-brand-500 outline-none"
              />
            </div>
          ) : (
            <span className="text-xs font-semibold font-mono-code text-[var(--cb-text)]">
              {tab.schema ? `${tab.schema}.` : ''}
              {tableName}
            </span>
          )}

          <div className="flex items-center rounded-md bg-[var(--cb-canvas)] p-0.5 border border-[var(--cb-border)] text-xs">
            {(
              [
                ['columns', `字段 (${columns.filter((c) => c.status !== 'deleted').length})`],
                ['indexes', `索引 (${indexes.filter((i) => i.status !== 'deleted').length})`],
                ['ddl', 'DDL 源码'],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                onClick={() => setSubTab(k)}
                className={`px-2.5 py-1 rounded text-[11px] font-medium transition-colors ${
                  subTab === k
                    ? 'bg-[var(--cb-primary)] text-white'
                    : 'text-[var(--cb-secondary)] hover:text-[var(--cb-text)]'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          {!isNewTable && (
            <button
              onClick={initLoad}
              disabled={loading}
              className="p-1.5 rounded border border-[var(--cb-border)] hover:bg-[var(--cb-hover)] text-[var(--cb-secondary)]"
              title="重新读取表结构"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
          )}
          <Button
            onClick={handlePreview}
            disabled={!hasChanges || applying || previewing || loading}
            variant="primary" busy={previewing}
          >
            <Code2 className="w-3.5 h-3.5" />
            预览 DDL
          </Button>
        </div>
      </div>

      {/* Body */}
      <div className="flex-1 min-h-0 overflow-auto p-4">
        {loading ? (
          <div className="h-full flex items-center justify-center gap-2 text-xs text-[var(--cb-muted)]">
            <Loader2 className="w-4 h-4 animate-spin text-[var(--cb-accent)]" />
            读取表结构中...
          </div>
        ) : subTab === 'columns' ? (
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <div className="text-[11px] text-[var(--cb-secondary)]">
                支持新增列、删除列、重命名及属性调整（修改后点击「预览 DDL」可审查精确的 ALTER 语句）
              </div>
              <button
                onClick={addColumn}
                className="flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium bg-brand-500/15 text-[var(--cb-accent)] border border-brand-500/35 hover:bg-brand-500/25"
              >
                <Plus className="w-3.5 h-3.5" />
                添加字段
              </button>
            </div>

            <datalist id={`types-${dialect}`}>
              {TYPE_SUGGESTIONS[dialect].map((t) => (
                <option key={t} value={t} />
              ))}
            </datalist>

            <div className="rounded-lg border border-[var(--cb-border)] overflow-hidden">
              <table className="w-full border-collapse text-xs">
                <thead className="bg-[var(--cb-surface)] text-[var(--cb-secondary)]">
                  <tr>
                    <th className="px-3 py-2 text-left border-b border-[var(--cb-border)]">字段名</th>
                    <th className="px-3 py-2 text-left border-b border-[var(--cb-border)]">数据类型</th>
                    <th className="px-2 py-2 text-center border-b border-[var(--cb-border)]">可空</th>
                    <th className="px-2 py-2 text-center border-b border-[var(--cb-border)]">主键</th>
                    <th className="px-2 py-2 text-center border-b border-[var(--cb-border)]">自增</th>
                    <th className="px-3 py-2 text-left border-b border-[var(--cb-border)]">默认值</th>
                    <th className="px-2 py-2 text-center border-b border-[var(--cb-border)] w-14">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {columns.map((col, idx) => (
                    <tr
                      key={idx}
                      className={`border-b border-[var(--cb-border)] ${
                        col.status === 'deleted'
                          ? 'bg-rose-500/12 opacity-60 line-through'
                          : col.status === 'added'
                            ? 'bg-emerald-500/10'
                            : col.status === 'modified'
                              ? 'bg-amber-500/10'
                              : ''
                      }`}
                    >
                      <td className="px-2 py-1.5">
                        <input
                          value={col.name}
                          disabled={col.status === 'deleted'}
                          onChange={(e) => updateCol(idx, { name: e.target.value })}
                          className="w-full px-2 py-1 rounded bg-[var(--cb-input)] border border-[var(--cb-border)] font-mono-code text-xs outline-none focus:border-brand-500"
                        />
                      </td>
                      <td className="px-2 py-1.5">
                        <input
                          list={`types-${dialect}`}
                          value={col.type}
                          disabled={col.status === 'deleted'}
                          onChange={(e) => updateCol(idx, { type: e.target.value })}
                          className="w-full px-2 py-1 rounded bg-[var(--cb-input)] border border-[var(--cb-border)] font-mono-code text-xs outline-none focus:border-brand-500"
                        />
                      </td>
                      <td className="px-2 py-1.5 text-center">
                        <input
                          type="checkbox"
                          checked={col.nullable}
                          disabled={col.status === 'deleted'}
                          onChange={(e) => updateCol(idx, { nullable: e.target.checked })}
                          className="accent-brand-500"
                        />
                      </td>
                      <td className="px-2 py-1.5 text-center">
                        <button
                          type="button"
                          disabled={col.status === 'deleted'}
                          onClick={() => updateCol(idx, { primaryKey: !col.primaryKey })}
                          className={`p-1 rounded ${
                            col.primaryKey ? 'text-amber-400 bg-amber-500/15' : 'text-[var(--cb-muted)]'
                          }`}
                        >
                          <KeyRound className="w-3.5 h-3.5" />
                        </button>
                      </td>
                      <td className="px-2 py-1.5 text-center">
                        <input
                          type="checkbox"
                          checked={Boolean(col.autoIncrement)}
                          disabled={col.status === 'deleted' || !col.primaryKey}
                          onChange={(e) => updateCol(idx, { autoIncrement: e.target.checked })}
                          className="accent-brand-500"
                        />
                      </td>
                      <td className="px-2 py-1.5">
                        <input
                          value={col.defaultValue ?? ''}
                          disabled={col.status === 'deleted'}
                          placeholder="NULL"
                          onChange={(e) =>
                            updateCol(idx, {
                              defaultValue: e.target.value === '' ? null : e.target.value,
                            })
                          }
                          className="w-full px-2 py-1 rounded bg-[var(--cb-input)] border border-[var(--cb-border)] font-mono-code text-xs outline-none focus:border-brand-500"
                        />
                      </td>
                      <td className="px-2 py-1.5 text-center">
                        <button
                          onClick={() => toggleDeleteCol(idx)}
                          title={col.status === 'deleted' ? '恢复字段' : '删除字段'}
                          className="p-1 rounded hover:bg-rose-500/20 text-[var(--cb-muted)] hover:text-rose-400"
                        >
                          {col.status === 'deleted' ? (
                            <RotateCcw className="w-3.5 h-3.5" />
                          ) : (
                            <Trash2 className="w-3.5 h-3.5" />
                          )}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : subTab === 'indexes' ? (
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-xs text-[var(--cb-secondary)]">
                <ListTree className="w-4 h-4 text-[var(--cb-accent)]" />
                管理普通索引与唯一索引（多列以英文逗号分隔）
              </div>
              <button
                onClick={addIndex}
                className="flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium bg-brand-500/15 text-[var(--cb-accent)] border border-brand-500/35 hover:bg-brand-500/25"
              >
                <Plus className="w-3.5 h-3.5" />
                新建索引
              </button>
            </div>

            <div className="rounded-lg border border-[var(--cb-border)] overflow-hidden">
              <table className="w-full border-collapse text-xs">
                <thead className="bg-[var(--cb-surface)] text-[var(--cb-secondary)]">
                  <tr>
                    <th className="px-3 py-2 text-left border-b border-[var(--cb-border)]">索引名</th>
                    <th className="px-3 py-2 text-left border-b border-[var(--cb-border)]">覆盖字段</th>
                    <th className="px-3 py-2 text-center border-b border-[var(--cb-border)]">唯一 (UNIQUE)</th>
                    <th className="px-3 py-2 text-center border-b border-[var(--cb-border)] w-16">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {indexes.map((idxItem, i) => (
                    <tr
                      key={i}
                      className={`border-b border-[var(--cb-border)] ${
                        idxItem.status === 'deleted'
                          ? 'bg-rose-500/12 opacity-60 line-through'
                          : idxItem.status === 'added'
                            ? 'bg-emerald-500/10'
                            : ''
                      }`}
                    >
                      <td className="px-2 py-1.5">
                        <input
                          value={idxItem.name}
                          disabled={idxItem.status !== 'added'}
                          onChange={(e) =>
                            setIndexes((prev) =>
                              prev.map((x, k) => (k === i ? { ...x, name: e.target.value } : x))
                            )
                          }
                          className="w-full px-2 py-1 rounded bg-[var(--cb-input)] border border-[var(--cb-border)] font-mono-code text-xs outline-none disabled:opacity-70"
                        />
                      </td>
                      <td className="px-2 py-1.5">
                        <input
                          value={idxItem.columns.join(', ')}
                          disabled={idxItem.status !== 'added'}
                          onChange={(e) =>
                            setIndexes((prev) =>
                              prev.map((x, k) =>
                                k === i
                                  ? {
                                      ...x,
                                      columns: e.target.value
                                        .split(',')
                                        .map((s) => s.trim())
                                        .filter(Boolean),
                                    }
                                  : x
                              )
                            )
                          }
                          className="w-full px-2 py-1 rounded bg-[var(--cb-input)] border border-[var(--cb-border)] font-mono-code text-xs outline-none disabled:opacity-70"
                        />
                      </td>
                      <td className="px-2 py-1.5 text-center">
                        <input
                          type="checkbox"
                          checked={idxItem.unique}
                          disabled={idxItem.status !== 'added'}
                          onChange={(e) =>
                            setIndexes((prev) =>
                              prev.map((x, k) => (k === i ? { ...x, unique: e.target.checked } : x))
                            )
                          }
                          className="accent-brand-500"
                        />
                      </td>
                      <td className="px-2 py-1.5 text-center">
                        <button
                          onClick={() =>
                            setIndexes((prev) =>
                              idxItem.status === 'added'
                                ? prev.filter((_, k) => k !== i)
                                : prev.map((x, k) =>
                                    k === i
                                      ? { ...x, status: x.status === 'deleted' ? 'existing' : 'deleted' }
                                      : x
                                  )
                            )
                          }
                          className="p-1 rounded hover:bg-rose-500/20 text-[var(--cb-muted)] hover:text-rose-400"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </td>
                    </tr>
                  ))}
                  {indexes.length === 0 && (
                    <tr>
                      <td colSpan={4} className="py-8 text-center text-xs text-[var(--cb-muted)]">
                        暂无自定义索引
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        ) : (
          <div className="h-full min-h-[340px] rounded-lg border border-[var(--cb-border)] overflow-hidden">
            <CodeEditor
              value={structure?.ddl || '-- 点击「预览 DDL」查看新建表 SQL'}
              language="sql"
              dialect={dialect}
              theme={settings.theme}
              readOnly
            />
          </div>
        )}
      </div>

      <SqlPreviewModal
        open={!!preview}
        title={`DDL 变更预览 · ${tableName}`}
        statements={preview?.statements ?? []}
        onClose={() => { if (!applying) setPreview(undefined); }}
        onConfirm={handleApply}
        confirmLabel={isNewTable ? '执行建表' : '应用 DDL 变更'}
        executing={applying}
      />
    </div>
  );
};
