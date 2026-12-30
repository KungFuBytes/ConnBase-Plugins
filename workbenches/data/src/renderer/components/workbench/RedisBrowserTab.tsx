import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Clock,
  Folder,
  KeyRound,
  List,
  Loader2,
  Plus,
  RefreshCw,
  Save,
  Search,
  AlignLeft,
  Terminal,
  Trash2,
  TreePine,
  X,
} from 'lucide-react';
import type {
  RedisKeyDetail,
  RedisKeyEntry,
  RedisKeyTreeNode,
  RedisKeyType,
  RedisZSetMember,
} from '@host/src/shared/types/nosql';
import type { WorkspaceTab } from '@host/src/shared/types/workspace';
import { formatBytes, formatError, formatTtl, tryPrettyJson } from '@host/src/shared/utils/formatters';
import { buildRedisKeyTree } from '@host/src/shared/utils/redisTree';
import { getApi } from '@host/src/renderer/services/api';
import { useAppStore } from '@host/src/renderer/store/useAppStore';
import { CodeEditor } from '@host/src/renderer/components/common/CodeEditor';

interface RedisBrowserTabProps {
  tab: WorkspaceTab;
}

const TYPE_BADGE: Record<RedisKeyType, { label: string; cls: string }> = {
  string: { label: 'STR', cls: 'bg-sky-500/20 text-sky-300 border-sky-500/35' },
  hash: { label: 'HASH', cls: 'bg-brand-500/20 text-[var(--cb-accent)] border-brand-500/35' },
  list: { label: 'LIST', cls: 'bg-amber-500/20 text-amber-300 border-amber-500/35' },
  set: { label: 'SET', cls: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/35' },
  zset: { label: 'ZSET', cls: 'bg-rose-500/20 text-rose-300 border-rose-500/35' },
  stream: { label: 'STRM', cls: 'bg-purple-500/20 text-purple-300 border-purple-500/35' },
  none: { label: 'NONE', cls: 'bg-slate-500/20 text-slate-300 border-slate-500/35' },
  unknown: { label: 'KEY', cls: 'bg-slate-500/20 text-slate-300 border-slate-500/35' },
};

export const RedisBrowserTab: React.FC<RedisBrowserTabProps> = ({ tab }) => {
  const connections = useAppStore((s) => s.connections);
  const settings = useAppStore((s) => s.settings);
  const openTab = useAppStore((s) => s.openTab);
  const pushToast = useAppStore((s) => s.pushToast);

  const conn = connections.find((c) => c.id === tab.connectionId);
  const separator = conn?.keySeparator || ':';
  const db = tab.redisDb ?? 0;

  const [pattern, setPattern] = useState('*');
  const [keys, setKeys] = useState<RedisKeyEntry[]>([]);
  const [cursor, setCursor] = useState('0');
  const [totalDbSize, setTotalDbSize] = useState(0);
  const [loadingKeys, setLoadingKeys] = useState(false);
  const [treeView, setTreeView] = useState(true);
  const [expandedFolders, setExpandedFolders] = useState<Record<string, boolean>>({});

  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [detail, setDetail] = useState<RedisKeyDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);

  // Value editor drafts
  const [stringDraft, setStringDraft] = useState('');
  const [ttlDraft, setTtlDraft] = useState('-1');
  const [newField, setNewField] = useState('');
  const [newValue, setNewValue] = useState('');
  const [newScore, setNewScore] = useState('0');

  // New Key Modal
  const [createOpen, setCreateOpen] = useState(false);
  const [createKeyName, setCreateKeyName] = useState('');
  const [createKeyType, setCreateKeyType] = useState<'string' | 'hash' | 'list' | 'set' | 'zset'>('string');
  const [createInitialVal, setCreateInitialVal] = useState('');
  const [createInitialField, setCreateInitialField] = useState('field1');
  const [createTtl, setCreateTtl] = useState('');
  const [scanningAll, setScanningAll] = useState(false);

  const scan = useCallback(
    async (reset = true) => {
      setLoadingKeys(true);
      try {
        const res = await getApi().redis.scanKeys({
          connectionId: tab.connectionId,
          db,
          pattern: pattern || '*',
          cursor: reset ? '0' : cursor,
          count: 200,
        });
        setKeys((prev) => (reset ? res.keys : [...prev, ...res.keys]));
        setCursor(res.cursor);
        setTotalDbSize(res.totalDbSize);
      } catch (err) {
        pushToast({ level: 'error', title: '扫描 Redis Key 失败', detail: formatError(err) });
      } finally {
        setLoadingKeys(false);
      }
    },
    [tab.connectionId, db, pattern, cursor]
  );

  useEffect(() => {
    scan(true);
  }, [tab.connectionId, db]);

  const scanAll = async () => {
    setScanningAll(true);
    try {
      let cur = '0';
      const collected: RedisKeyEntry[] = [];
      const seen = new Set<string>();
      const MAX_KEYS = 5000;
      do {
        const res = await getApi().redis.scanKeys({
          connectionId: tab.connectionId,
          db,
          pattern: pattern || '*',
          cursor: cur,
          count: 500,
        });
        cur = res.cursor;
        setTotalDbSize(res.totalDbSize);
        for (const k of res.keys) {
          if (!seen.has(k.key)) {
            seen.add(k.key);
            collected.push(k);
          }
        }
        if (collected.length >= MAX_KEYS) break;
      } while (cur !== '0');
      setKeys(collected);
      setCursor(cur);
      pushToast({
        level: 'info',
        title: `已加载 ${collected.length} 个 Key`,
        detail: cur !== '0' ? '已达单次 5000 上限，可缩小匹配前缀' : '已扫描完成',
      });
    } catch (err) {
      pushToast({ level: 'error', title: '全量扫描失败', detail: formatError(err) });
    } finally {
      setScanningAll(false);
    }
  };

  const handleBulkDeletePattern = async () => {
    const pat = pattern.trim();
    if (!pat || pat === '*') {
      pushToast({
        level: 'warning',
        title: '安全拦截',
        detail: '禁止直接批量删除 "*" 全部 Key，请先输入具体前缀模式（例如 cache:temp:*）',
      });
      return;
    }
    if (!confirm(`确定要批量删除 db${db} 中所有匹配 "${pat}" 的 Key 吗？此操作不可撤销！`)) {
      return;
    }
    const res = await getApi().redis.deleteByPattern(tab.connectionId, db, pat);
    if (res.success) {
      pushToast({ level: 'success', title: `已批量删除 ${res.deletedCount} 个 Key` });
      setSelectedKey(null);
      setDetail(null);
      scan(true);
    } else {
      pushToast({ level: 'error', title: '批量删除失败', detail: res.error });
    }
  };

  const loadKeyDetail = useCallback(
    async (key: string) => {
      setSelectedKey(key);
      setLoadingDetail(true);
      try {
        const res = await getApi().redis.getKeyDetail(tab.connectionId, db, key);
        setDetail(res);
        setTtlDraft(String(res.ttl));
        if (res.type === 'string') {
          setStringDraft(typeof res.value === 'string' ? res.value : '');
        }
      } catch (err) {
        pushToast({ level: 'error', title: `读取 Key 失败 (${key})`, detail: formatError(err) });
      } finally {
        setLoadingDetail(false);
      }
    },
    [tab.connectionId, db]
  );

  const treeNodes = useMemo(() => buildRedisKeyTree(keys, separator), [keys, separator]);

  const mutate = async (
    mutation: Parameters<ReturnType<typeof getApi>['redis']['mutateKey']>[1],
    reloadAfter = true
  ) => {
    const res = await getApi().redis.mutateKey(tab.connectionId, mutation);
    if (res.success) {
      pushToast({ level: 'success', title: res.message || '操作成功' });
      if (reloadAfter && selectedKey) {
        await loadKeyDetail(selectedKey);
      }
    } else {
      pushToast({ level: 'error', title: 'Redis 操作失败', detail: res.error });
    }
    return res.success;
  };

  const handleCreateKey = async () => {
    const k = createKeyName.trim();
    if (!k) return;
    let ok = false;
    const ttlNum = parseInt(createTtl, 10);

    if (createKeyType === 'string') {
      ok = await mutate(
        {
          action: 'setString',
          db,
          key: k,
          value: createInitialVal,
          ttl: Number.isFinite(ttlNum) && ttlNum > 0 ? ttlNum : undefined,
        },
        false
      );
    } else if (createKeyType === 'hash') {
      ok = await mutate(
        { action: 'setHashField', db, key: k, field: createInitialField || 'field1', value: createInitialVal },
        false
      );
    } else if (createKeyType === 'list') {
      ok = await mutate(
        { action: 'pushList', db, key: k, value: createInitialVal, direction: 'right' },
        false
      );
    } else if (createKeyType === 'set') {
      ok = await mutate({ action: 'addSetMember', db, key: k, member: createInitialVal }, false);
    } else if (createKeyType === 'zset') {
      ok = await mutate(
        { action: 'addZSetMember', db, key: k, member: createInitialVal, score: 1 },
        false
      );
    }

    if (ok) {
      if (createKeyType !== 'string' && Number.isFinite(ttlNum) && ttlNum > 0) {
        await mutate({ action: 'setTtl', db, key: k, ttl: ttlNum }, false);
      }
      setCreateOpen(false);
      setCreateKeyName('');
      setCreateInitialVal('');
      await scan(true);
      await loadKeyDetail(k);
    }
  };

  const renderTreeNodes = (nodes: RedisKeyTreeNode[], depth = 0) =>
    nodes.map((node) => {
      if (!node.isLeaf) {
        const isOpen = Boolean(expandedFolders[node.id]);
        return (
          <div key={node.id}>
            <div
              onClick={() =>
                setExpandedFolders((p) => ({ ...p, [node.id]: !p[node.id] }))
              }
              style={{ paddingLeft: `${depth * 14 + 8}px` }}
              className="flex items-center gap-1.5 pr-2 py-1 text-xs rounded hover:bg-[var(--cb-hover)] cursor-pointer select-none"
            >
              {isOpen ? (
                <ChevronDown className="w-3 h-3 text-[var(--cb-muted)] shrink-0" />
              ) : (
                <ChevronRight className="w-3 h-3 text-[var(--cb-muted)] shrink-0" />
              )}
              <Folder className="w-3.5 h-3.5 text-amber-400 shrink-0" />
              <span className="truncate flex-1 text-[var(--cb-text)]">{node.label}</span>
              <span className="text-[10px] text-[var(--cb-muted)]">{node.count}</span>
            </div>
            {isOpen && renderTreeNodes(node.children, depth + 1)}
          </div>
        );
      }

      const badge = TYPE_BADGE[node.keyType || 'unknown'];
      const active = selectedKey === node.fullKey;
      return (
        <div
          key={node.id}
          onClick={() => node.fullKey && loadKeyDetail(node.fullKey)}
          style={{ paddingLeft: `${depth * 14 + 12}px` }}
          className={`flex items-center gap-1.5 pr-2 py-1 text-xs rounded cursor-pointer transition-colors ${
            active
              ? 'bg-[var(--cb-active)] text-[var(--cb-text)]'
              : 'hover:bg-[var(--cb-hover)] text-[var(--cb-secondary)]'
          }`}
        >
          <span
            className={`text-[9px] font-bold px-1 py-0.2 rounded border shrink-0 ${badge.cls}`}
          >
            {badge.label}
          </span>
          <span className="truncate font-mono-code flex-1 text-[var(--cb-text)]">
            {node.label}
          </span>
        </div>
      );
    });

  return (
    <div className="h-full flex bg-[var(--cb-canvas)]">
      {/* Left: Key Explorer Pane */}
      <div className="w-80 shrink-0 flex flex-col border-r border-[var(--cb-border)] bg-[var(--cb-panel)]">
        <div className="p-2.5 border-b border-[var(--cb-border)] space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold flex items-center gap-1.5">
              <KeyRound className="w-3.5 h-3.5 text-rose-400" />
              db{db} ({totalDbSize} keys)
            </span>
            <div className="flex items-center gap-1">
              <button
                onClick={() => setTreeView((v) => !v)}
                title={treeView ? '切换平铺列表' : '切换前缀树'}
                className="p-1 rounded hover:bg-[var(--cb-hover)] text-[var(--cb-secondary)]"
              >
                {treeView ? <List className="w-3.5 h-3.5" /> : <TreePine className="w-3.5 h-3.5" />}
              </button>
              <button
                onClick={() =>
                  openTab(
                    {
                      kind: 'terminal',
                      title: `Redis CLI (db${db})`,
                      connectionId: tab.connectionId,
                      dbType: 'redis',
                      redisDb: db,
                    },
                    false
                  )
                }
                title="打开 Redis CLI 终端"
                className="p-1 rounded hover:bg-[var(--cb-hover)] text-[var(--cb-secondary)] hover:text-rose-400"
              >
                <Terminal className="w-3.5 h-3.5" />
              </button>
              <button
                onClick={() => setCreateOpen(true)}
                title="新建 Key"
                className="p-1 rounded bg-rose-500/15 text-rose-300 hover:bg-rose-500/25"
              >
                <Plus className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          <div className="flex items-center gap-1">
            <div className="relative flex-1">
              <Search className="w-3.5 h-3.5 absolute left-2 top-1/2 -translate-y-1/2 text-[var(--cb-muted)]" />
              <input
                value={pattern}
                onChange={(e) => setPattern(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && scan(true)}
                placeholder="匹配模式，例如 user:*"
                className="w-full pl-7 pr-2 py-1 text-xs font-mono-code rounded bg-[var(--cb-input)] border border-[var(--cb-border)] focus:border-rose-500 outline-none"
              />
            </div>
            <button
              onClick={() => scan(true)}
              disabled={loadingKeys || scanningAll}
              title="重新扫描"
              className="p-1.5 rounded bg-[var(--cb-surface)] hover:bg-[var(--cb-hover)] border border-[var(--cb-border)]"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingKeys || scanningAll ? 'animate-spin' : ''}`} />
            </button>
          </div>

          <div className="flex items-center justify-between gap-1 text-[10px]">
            <span className="text-[var(--cb-muted)]">
              已载入 {keys.length} / {totalDbSize}
            </span>
            <div className="flex items-center gap-1.5">
              <button
                onClick={scanAll}
                disabled={scanningAll || loadingKeys}
                className="text-sky-500 dark:text-sky-400 hover:underline disabled:opacity-40"
              >
                {scanningAll ? '扫描中...' : '加载全部'}
              </button>
              <button
                onClick={handleBulkDeletePattern}
                disabled={!pattern.trim() || pattern.trim() === '*'}
                className="text-rose-500 dark:text-rose-400 hover:underline disabled:opacity-35"
                title="按当前前缀模式批量删除 Key"
              >
                按前缀清理
              </button>
            </div>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-1.5 space-y-0.5">
          {keys.length === 0 ? (
            <div className="py-10 text-center text-xs text-[var(--cb-muted)]">
              {loadingKeys ? '扫描中...' : '未找到匹配的 Key'}
            </div>
          ) : treeView ? (
            renderTreeNodes(treeNodes)
          ) : (
            keys.map((entry) => {
              const badge = TYPE_BADGE[entry.type];
              return (
                <div
                  key={entry.key}
                  onClick={() => loadKeyDetail(entry.key)}
                  className={`flex items-center gap-1.5 px-2 py-1 text-xs rounded cursor-pointer ${
                    selectedKey === entry.key
                      ? 'bg-[var(--cb-active)] text-[var(--cb-text)]'
                      : 'hover:bg-[var(--cb-hover)]'
                  }`}
                >
                  <span className={`text-[9px] font-bold px-1 rounded border ${badge.cls}`}>
                    {badge.label}
                  </span>
                  <span className="truncate font-mono-code flex-1">{entry.key}</span>
                </div>
              );
            })
          )}
        </div>

        {cursor !== '0' && (
          <div className="p-2 border-t border-[var(--cb-border)]">
            <button
              onClick={() => scan(false)}
              disabled={loadingKeys}
              className="w-full py-1.5 text-xs rounded bg-[var(--cb-surface)] hover:bg-[var(--cb-hover)] text-[var(--cb-text)]"
            >
              继续 SCAN 加载更多...
            </button>
          </div>
        )}
      </div>

      {/* Right: Key Detail & Editor */}
      <div className="flex-1 min-w-0 flex flex-col">
        {!selectedKey ? (
          <div className="h-full flex items-center justify-center text-xs text-[var(--cb-muted)]">
            从左侧选择一个 Redis Key 查看或编辑内容
          </div>
        ) : loadingDetail ? (
          <div className="h-full flex items-center justify-center gap-2 text-xs text-[var(--cb-muted)]">
            <Loader2 className="w-4 h-4 animate-spin text-rose-400" />
            加载 Key 详情中...
          </div>
        ) : detail ? (
          <>
            {/* Key Header */}
            <div className="shrink-0 px-4 py-2.5 border-b border-[var(--cb-border)] bg-[var(--cb-panel)] flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <span
                  className={`text-[10px] font-bold px-1.5 py-0.5 rounded border ${
                    TYPE_BADGE[detail.type].cls
                  }`}
                >
                  {TYPE_BADGE[detail.type].label}
                </span>
                <span className="font-mono-code text-xs font-semibold text-[var(--cb-text)] truncate max-w-md">
                  {detail.key}
                </span>
                {detail.memoryUsage !== undefined && (
                  <span className="text-[11px] text-[var(--cb-muted)]">
                    {formatBytes(detail.memoryUsage)}
                  </span>
                )}
              </div>

              <div className="flex items-center gap-2">
                <div className="flex items-center gap-1 text-xs">
                  <Clock className="w-3.5 h-3.5 text-amber-400" />
                  <span className="text-[11px] text-[var(--cb-muted)]">
                    TTL ({formatTtl(detail.ttl)}):
                  </span>
                  <input
                    value={ttlDraft}
                    onChange={(e) => setTtlDraft(e.target.value)}
                    className="w-20 px-2 py-0.5 text-xs font-mono-code rounded bg-[var(--cb-input)] border border-[var(--cb-border)] outline-none"
                  />
                  <button
                    onClick={() =>
                      mutate({
                        action: 'setTtl',
                        db,
                        key: detail.key,
                        ttl: parseInt(ttlDraft, 10),
                      })
                    }
                    className="px-2 py-0.5 rounded text-[11px] border border-[var(--cb-border-strong)] hover:bg-[var(--cb-hover)]"
                  >
                    设置
                  </button>
                </div>

                <button
                  onClick={async () => {
                    if (!confirm(`确认删除 Key「${detail.key}」？`)) return;
                    const ok = await mutate({ action: 'deleteKey', db, key: detail.key }, false);
                    if (ok) {
                      setSelectedKey(null);
                      setDetail(null);
                      scan(true);
                    }
                  }}
                  className="flex items-center gap-1 px-2.5 py-1 rounded text-xs text-rose-400 border border-rose-500/35 hover:bg-rose-500/15"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  删除
                </button>
              </div>
            </div>

            {/* Type-specific Value Editor */}
            <div className="flex-1 min-h-0 flex flex-col p-4 overflow-auto">
              {detail.type === 'string' && (
                <div className="flex-1 flex flex-col gap-2.5 min-h-[260px]">
                  <div className="flex items-center justify-between">
                    <span className="text-xs text-[var(--cb-secondary)]">
                      长度: {detail.length} bytes
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        onClick={() => {
                          const res = tryPrettyJson(stringDraft);
                          if (res.valid) setStringDraft(res.formatted);
                          else pushToast({ level: 'warning', title: '当前字符串不是有效 JSON' });
                        }}
                        className="flex items-center gap-1 px-2.5 py-1 rounded text-xs border border-[var(--cb-border-strong)] hover:bg-[var(--cb-hover)]"
                      >
                        <AlignLeft className="w-3.5 h-3.5" />
                        JSON 格式化
                      </button>
                      <button
                        onClick={() =>
                          mutate({ action: 'setString', db, key: detail.key, value: stringDraft })
                        }
                        className="flex items-center gap-1.5 px-3 py-1 rounded text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 text-white"
                      >
                        <Save className="w-3.5 h-3.5" />
                        保存值
                      </button>
                    </div>
                  </div>
                  <div className="flex-1 rounded-lg border border-[var(--cb-border)] overflow-hidden">
                    <CodeEditor
                      value={stringDraft}
                      onChange={setStringDraft}
                      language={tryPrettyJson(stringDraft).valid ? 'json' : 'plain'}
                      theme={settings.theme}
                    />
                  </div>
                </div>
              )}

              {detail.type === 'hash' && (
                <div className="space-y-3">
                  <div className="flex items-center gap-2">
                    <input
                      value={newField}
                      onChange={(e) => setNewField(e.target.value)}
                      placeholder="Field 名"
                      className="w-48 px-2.5 py-1.5 text-xs font-mono-code rounded bg-[var(--cb-input)] border border-[var(--cb-border)] outline-none"
                    />
                    <input
                      value={newValue}
                      onChange={(e) => setNewValue(e.target.value)}
                      placeholder="Value 值"
                      className="flex-1 px-2.5 py-1.5 text-xs font-mono-code rounded bg-[var(--cb-input)] border border-[var(--cb-border)] outline-none"
                    />
                    <button
                      onClick={async () => {
                        if (!newField.trim()) return;
                        const ok = await mutate({
                          action: 'setHashField',
                          db,
                          key: detail.key,
                          field: newField.trim(),
                          value: newValue,
                        });
                        if (ok) {
                          setNewField('');
                          setNewValue('');
                        }
                      }}
                      className="px-3 py-1.5 text-xs font-semibold rounded bg-[var(--cb-primary)] hover:bg-[var(--cb-primary-hover)] text-white"
                    >
                      添加 / 更新
                    </button>
                  </div>

                  <table className="w-full border-collapse text-xs font-mono-code rounded-lg overflow-hidden border border-[var(--cb-border)]">
                    <thead className="bg-[var(--cb-surface)]">
                      <tr>
                        <th className="px-3 py-2 text-left border-b border-[var(--cb-border)]">Field</th>
                        <th className="px-3 py-2 text-left border-b border-[var(--cb-border)]">Value</th>
                        <th className="px-2 py-2 w-16 border-b border-[var(--cb-border)] text-center">操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {Object.entries((detail.value as Record<string, string>) || {}).map(([f, v]) => (
                        <tr key={f} className="border-b border-[var(--cb-border)] hover:bg-[var(--cb-hover)]/50">
                          <td className="px-3 py-1.5 text-[var(--cb-accent)]">{f}</td>
                          <td className="px-3 py-1.5 break-all">{v}</td>
                          <td className="px-2 py-1.5 text-center">
                            <button
                              onClick={() =>
                                mutate({ action: 'delHashField', db, key: detail.key, field: f })
                              }
                              className="p-1 text-rose-400 hover:bg-rose-500/20 rounded"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {(detail.type === 'list' || detail.type === 'set') && (
                <div className="space-y-3">
                  <div className="flex items-center gap-2">
                    <input
                      value={newValue}
                      onChange={(e) => setNewValue(e.target.value)}
                      placeholder={detail.type === 'list' ? '新元素值' : '新 Set 成员'}
                      className="flex-1 px-2.5 py-1.5 text-xs font-mono-code rounded bg-[var(--cb-input)] border border-[var(--cb-border)] outline-none"
                    />
                    <button
                      onClick={async () => {
                        if (!newValue) return;
                        const ok =
                          detail.type === 'list'
                            ? await mutate({
                                action: 'pushList',
                                db,
                                key: detail.key,
                                value: newValue,
                                direction: 'right',
                              })
                            : await mutate({
                                action: 'addSetMember',
                                db,
                                key: detail.key,
                                member: newValue,
                              });
                        if (ok) setNewValue('');
                      }}
                      className="px-3 py-1.5 text-xs font-semibold rounded bg-[var(--cb-primary)] hover:bg-[var(--cb-primary-hover)] text-white"
                    >
                      添加
                    </button>
                  </div>

                  <div className="rounded-lg border border-[var(--cb-border)] divide-y divide-[var(--cb-border)] font-mono-code text-xs">
                    {((detail.value as string[]) || []).map((item, idx) => (
                      <div key={idx} className="flex items-center justify-between px-3 py-1.5 hover:bg-[var(--cb-hover)]/50">
                        <span className="break-all">
                          <span className="text-[var(--cb-muted)] mr-2">[{idx}]</span>
                          {item}
                        </span>
                        <button
                          onClick={() =>
                            detail.type === 'list'
                              ? mutate({ action: 'removeListValue', db, key: detail.key, value: item })
                              : mutate({ action: 'remSetMember', db, key: detail.key, member: item })
                          }
                          className="p-1 text-rose-400 hover:bg-rose-500/20 rounded"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {detail.type === 'zset' && (
                <div className="space-y-3">
                  <div className="flex items-center gap-2">
                    <input
                      type="number"
                      value={newScore}
                      onChange={(e) => setNewScore(e.target.value)}
                      placeholder="Score"
                      className="w-28 px-2.5 py-1.5 text-xs font-mono-code rounded bg-[var(--cb-input)] border border-[var(--cb-border)] outline-none"
                    />
                    <input
                      value={newValue}
                      onChange={(e) => setNewValue(e.target.value)}
                      placeholder="Member 成员"
                      className="flex-1 px-2.5 py-1.5 text-xs font-mono-code rounded bg-[var(--cb-input)] border border-[var(--cb-border)] outline-none"
                    />
                    <button
                      onClick={async () => {
                        if (!newValue) return;
                        const ok = await mutate({
                          action: 'addZSetMember',
                          db,
                          key: detail.key,
                          member: newValue,
                          score: Number(newScore) || 0,
                        });
                        if (ok) setNewValue('');
                      }}
                      className="px-3 py-1.5 text-xs font-semibold rounded bg-rose-600 hover:bg-rose-500 text-white"
                    >
                      ZADD
                    </button>
                  </div>

                  <table className="w-full border-collapse text-xs font-mono-code border border-[var(--cb-border)]">
                    <thead className="bg-[var(--cb-surface)]">
                      <tr>
                        <th className="px-3 py-2 text-left border-b border-[var(--cb-border)] w-32">Score</th>
                        <th className="px-3 py-2 text-left border-b border-[var(--cb-border)]">Member</th>
                        <th className="px-2 py-2 w-16 border-b border-[var(--cb-border)] text-center">操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {((detail.value as RedisZSetMember[]) || []).map((item) => (
                        <tr key={item.member} className="border-b border-[var(--cb-border)]">
                          <td className="px-3 py-1.5 text-amber-300">{item.score}</td>
                          <td className="px-3 py-1.5 break-all">{item.member}</td>
                          <td className="px-2 py-1.5 text-center">
                            <button
                              onClick={() =>
                                mutate({
                                  action: 'remZSetMember',
                                  db,
                                  key: detail.key,
                                  member: item.member,
                                })
                              }
                              className="p-1 text-rose-400 hover:bg-rose-500/20 rounded"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </>
        ) : null}
      </div>

      {/* Create Key Modal */}
      {createOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-sm p-4">
          <div className="w-full max-w-md rounded-xl border border-[var(--cb-border-strong)] bg-[var(--cb-panel)] shadow-2xl overflow-hidden">
            <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--cb-border)] bg-[var(--cb-sidebar)]">
              <span className="text-xs font-semibold">新建 Redis Key (db{db})</span>
              <button onClick={() => setCreateOpen(false)} className="p-1 text-[var(--cb-muted)]">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-4 space-y-3">
              <div>
                <label className="block text-[11px] text-[var(--cb-secondary)] mb-1">Key 名称</label>
                <input
                  value={createKeyName}
                  onChange={(e) => setCreateKeyName(e.target.value)}
                  placeholder="例如 session:user:1001"
                  className="w-full px-3 py-1.5 text-xs font-mono-code rounded bg-[var(--cb-input)] border border-[var(--cb-border)] outline-none"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] text-[var(--cb-secondary)] mb-1">数据类型</label>
                  <select
                    value={createKeyType}
                    onChange={(e) =>
                      setCreateKeyType(e.target.value as 'string' | 'hash' | 'list' | 'set' | 'zset')
                    }
                    className="w-full px-2.5 py-1.5 text-xs rounded bg-[var(--cb-input)] border border-[var(--cb-border)] outline-none"
                  >
                    <option value="string">String</option>
                    <option value="hash">Hash</option>
                    <option value="list">List</option>
                    <option value="set">Set</option>
                    <option value="zset">Sorted Set (ZSet)</option>
                  </select>
                </div>
                <div>
                  <label className="block text-[11px] text-[var(--cb-secondary)] mb-1">TTL 秒（留空永不过期）</label>
                  <input
                    value={createTtl}
                    onChange={(e) => setCreateTtl(e.target.value)}
                    placeholder="-1"
                    className="w-full px-2.5 py-1.5 text-xs font-mono-code rounded bg-[var(--cb-input)] border border-[var(--cb-border)] outline-none"
                  />
                </div>
              </div>
              {createKeyType === 'hash' && (
                <div>
                  <label className="block text-[11px] text-[var(--cb-secondary)] mb-1">初始 Field</label>
                  <input
                    value={createInitialField}
                    onChange={(e) => setCreateInitialField(e.target.value)}
                    className="w-full px-3 py-1.5 text-xs font-mono-code rounded bg-[var(--cb-input)] border border-[var(--cb-border)] outline-none"
                  />
                </div>
              )}
              <div>
                <label className="block text-[11px] text-[var(--cb-secondary)] mb-1">初始值</label>
                <textarea
                  rows={3}
                  value={createInitialVal}
                  onChange={(e) => setCreateInitialVal(e.target.value)}
                  className="w-full px-3 py-1.5 text-xs font-mono-code rounded bg-[var(--cb-input)] border border-[var(--cb-border)] outline-none"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2 px-4 py-3 border-t border-[var(--cb-border)] bg-[var(--cb-sidebar)]">
              <button
                onClick={() => setCreateOpen(false)}
                className="px-3 py-1.5 text-xs rounded text-[var(--cb-secondary)] hover:bg-[var(--cb-hover)]"
              >
                取消
              </button>
              <button
                onClick={handleCreateKey}
                disabled={!createKeyName.trim()}
                className="px-4 py-1.5 text-xs font-semibold rounded bg-rose-600 hover:bg-rose-500 text-white disabled:opacity-40"
              >
                创建 Key
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
