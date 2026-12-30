import React, { useEffect, useRef, useState } from 'react';
import { CornerDownLeft, Terminal, Trash2 } from 'lucide-react';
import type { WorkspaceTab } from '@host/src/shared/types/workspace';
import { formatDuration, formatError } from '@host/src/shared/utils/formatters';
import { isSqlDb } from '@host/src/shared/utils/sqlUtils';
import { getApi } from '@host/src/renderer/services/api';
import { useAppStore } from '@host/src/renderer/store/useAppStore';

interface TerminalEntry {
  id: number;
  prompt: string;
  input: string;
  output: string;
  durationMs: number;
  isError?: boolean;
  timestamp: string;
}

interface TerminalTabProps {
  tab: WorkspaceTab;
}

const REDIS_HINTS = ['PING', 'DBSIZE', 'INFO server', 'KEYS *', 'CLIENT LIST'];
const MONGO_HINTS = [
  '{"ping": 1}',
  '{"listCollections": 1}',
  '{"dbStats": 1}',
  '{"serverStatus": 1}',
];
const ES_HINTS = [
  'GET /_cluster/health',
  'GET /_cat/indices?v',
  'GET /_nodes/stats/jvm',
  'GET /_search {"size":5}',
];

export const TerminalTab: React.FC<TerminalTabProps> = ({ tab }) => {
  const connections = useAppStore((s) => s.connections);
  const recordHistory = useAppStore((s) => s.recordHistory);
  const conn = connections.find((c) => c.id === tab.connectionId);

  const [entries, setEntries] = useState<TerminalEntry[]>([
    {
      id: 0,
      prompt: 'system',
      input: '',
      output:
        tab.dbType === 'redis'
          ? `ConnBase Redis CLI 就绪 (db${tab.redisDb ?? 0})。支持任意原生 Redis 命令，使用 ↑/↓ 回溯历史。`
          : tab.dbType === 'mongodb'
            ? `ConnBase MongoDB 命令终端就绪 (db: ${tab.database || 'admin'})。输入 JSON 格式数据库命令，例如 {"dbStats": 1}。`
            : tab.dbType === 'elasticsearch'
              ? `ConnBase Elasticsearch REST 终端就绪。格式: METHOD /path [JSON Body]，例如 GET /_cluster/health 或 POST /my_index/_search {"size":10}`
              : `ConnBase SQL 终端就绪。输入 SQL 语句并回车执行。`,
      durationMs: 0,
      timestamp: new Date().toLocaleTimeString(),
    },
  ]);

  const [cmdInput, setCmdInput] = useState('');
  const [cmdHistory, setCmdHistory] = useState<string[]>([]);
  const [historyCursor, setHistoryCursor] = useState(-1);
  const [running, setRunning] = useState(false);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
  }, [entries]);

  const promptLabel =
    tab.dbType === 'redis'
      ? `redis[db${tab.redisDb ?? 0}]>`
      : tab.dbType === 'mongodb'
        ? `mongo[${tab.database || 'admin'}]>`
        : tab.dbType === 'elasticsearch'
          ? `es[REST]>`
          : `sql[${tab.database || 'main'}]>`;

  const execute = async (rawCmd?: string) => {
    const command = (rawCmd ?? cmdInput).trim();
    if (!command || running) return;

    setCmdInput('');
    setCmdHistory((prev) => [command, ...prev.slice(0, 99)]);
    setHistoryCursor(-1);
    setRunning(true);

    try {
      let output = '';
      let durationMs = 0;
      let isError = false;

      if (tab.dbType === 'redis') {
        const res = await getApi().redis.executeCommand(
          tab.connectionId,
          tab.redisDb ?? 0,
          command
        );
        output = res.output;
        durationMs = res.durationMs;
        isError = Boolean(res.isError);
      } else if (tab.dbType === 'mongodb') {
        const res = await getApi().mongo.executeCommand({
          connectionId: tab.connectionId,
          database: tab.database || 'admin',
          operation: 'command',
          payloadJson: command,
        });
        durationMs = res.durationMs;
        isError = !res.success;
        output = res.success ? JSON.stringify(res.data, null, 2) : res.error || res.message;
      } else if (tab.dbType === 'elasticsearch') {
        const match = command.match(/^(GET|POST|PUT|DELETE|HEAD)\s+(\S+)(?:\s+([\s\S]+))?$/i);
        const method = (match?.[1]?.toUpperCase() || 'GET') as 'GET' | 'POST' | 'PUT' | 'DELETE' | 'HEAD';
        const reqPath = match ? match[2] : command.startsWith('/') ? command : `/${command}`;
        const bodyJson = match?.[3];
        const res = await getApi().es.executeRest({
          connectionId: tab.connectionId,
          method,
          path: reqPath,
          bodyJson,
        });
        durationMs = res.durationMs;
        isError = !res.ok;
        output = res.error
          ? res.error
          : `HTTP ${res.status}\n` +
            (typeof res.data === 'string' ? res.data : JSON.stringify(res.data, null, 2));
      } else if (isSqlDb(tab.dbType)) {
        const res = await getApi().sql.executeQuery(tab.connectionId, command, tab.database);
        durationMs = res.totalDurationMs;
        isError = res.hasError;
        output = res.results
          .map((r) =>
            r.error
              ? `ERROR: ${r.error}`
              : r.rows.length > 0
                ? JSON.stringify(r.rows, null, 2)
                : r.message || 'OK'
          )
          .join('\n\n');
      }

      setEntries((prev) => [
        ...prev,
        {
          id: Date.now(),
          prompt: promptLabel,
          input: command,
          output,
          durationMs,
          isError,
          timestamp: new Date().toLocaleTimeString(),
        },
      ]);

      await recordHistory({
        connectionId: tab.connectionId,
        connectionName: conn?.name || tab.connectionId,
        dbType: tab.dbType,
        database: tab.database,
        statement: command,
        durationMs,
        status: isError ? 'error' : 'success',
      });
    } catch (err) {
      setEntries((prev) => [
        ...prev,
        {
          id: Date.now(),
          prompt: promptLabel,
          input: command,
          output: formatError(err),
          durationMs: 0,
          isError: true,
          timestamp: new Date().toLocaleTimeString(),
        },
      ]);
    } finally {
      setRunning(false);
      setTimeout(() => inputRef.current?.focus(), 0);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      execute();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (cmdHistory.length === 0) return;
      const nextIdx = Math.min(historyCursor + 1, cmdHistory.length - 1);
      setHistoryCursor(nextIdx);
      setCmdInput(cmdHistory[nextIdx]);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      const nextIdx = historyCursor - 1;
      if (nextIdx < 0) {
        setHistoryCursor(-1);
        setCmdInput('');
      } else {
        setHistoryCursor(nextIdx);
        setCmdInput(cmdHistory[nextIdx]);
      }
    }
  };

  const hints =
    tab.dbType === 'redis'
      ? REDIS_HINTS
      : tab.dbType === 'mongodb'
        ? MONGO_HINTS
        : tab.dbType === 'elasticsearch'
          ? ES_HINTS
          : [];

  return (
    <div className="h-full flex flex-col bg-[#080B10] text-slate-200 font-mono-code">
      {/* Top Bar */}
      <div className="shrink-0 flex items-center justify-between px-3 py-2 border-b border-slate-800 bg-[#0D121B]">
        <div className="flex items-center gap-2 text-xs">
          <Terminal className="w-3.5 h-3.5 text-[var(--cb-accent)]" />
          <span className="font-semibold text-slate-100">{tab.title}</span>
          <div className="hidden sm:flex items-center gap-1 ml-2">
            {hints.map((h) => (
              <button
                key={h}
                onClick={() => execute(h)}
                className="px-2 py-0.5 text-[10px] rounded bg-slate-800/80 hover:bg-brand-600/40 text-slate-300 border border-slate-700/70 transition-colors"
              >
                {h}
              </button>
            ))}
          </div>
        </div>
        <button
          onClick={() => setEntries([])}
          className="flex items-center gap-1 text-[11px] text-slate-400 hover:text-slate-100 px-2 py-1 rounded hover:bg-slate-800"
        >
          <Trash2 className="w-3 h-3" />
          清屏
        </button>
      </div>

      {/* Output Log */}
      <div
        ref={scrollRef}
        onClick={() => inputRef.current?.focus()}
        className="flex-1 overflow-y-auto p-4 space-y-3 text-xs leading-relaxed"
      >
        {entries.map((entry) => (
          <div key={entry.id} className="space-y-1">
            {entry.input && (
              <div className="flex items-center gap-2">
                <span className="text-emerald-400 font-semibold">{entry.prompt}</span>
                <span className="text-slate-100">{entry.input}</span>
                <span className="ml-auto text-[10px] text-slate-500">
                  {entry.timestamp} · {formatDuration(entry.durationMs)}
                </span>
              </div>
            )}
            <pre
              className={`whitespace-pre-wrap break-all pl-2 border-l-2 ${
                entry.isError
                  ? 'border-rose-500 text-rose-400'
                  : entry.input
                    ? 'border-slate-700 text-sky-300'
                    : 'border-brand-500/60 text-slate-400'
              }`}
            >
              {entry.output}
            </pre>
          </div>
        ))}
      </div>

      {/* Prompt Input */}
      <div className="shrink-0 flex items-center gap-2 px-4 py-2.5 border-t border-slate-800 bg-[#0D121B]">
        <span className="text-xs font-semibold text-emerald-400 shrink-0">{promptLabel}</span>
        <input
          ref={inputRef}
          value={cmdInput}
          onChange={(e) => setCmdInput(e.target.value)}
          onKeyDown={handleKeyDown}
          autoFocus
          placeholder={
            tab.dbType === 'redis'
              ? '输入 Redis 命令，例如 GET mykey / HGETALL user:1'
              : tab.dbType === 'mongodb'
                ? '输入 JSON 命令，例如 {"listCollections": 1}'
                : tab.dbType === 'elasticsearch'
                  ? '输入 REST 命令，例如 GET /_cat/indices?v 或 POST /logs/_search {"size":5}'
                  : '输入 SQL 命令...'
          }
          className="flex-1 bg-transparent text-xs text-slate-100 placeholder:text-slate-600 outline-none"
        />
        <button
          onClick={() => execute()}
          disabled={running || !cmdInput.trim()}
          className="flex items-center gap-1 px-2.5 py-1 rounded text-[11px] bg-[var(--cb-primary)] hover:bg-[var(--cb-primary-hover)] text-white disabled:opacity-35"
        >
          <CornerDownLeft className="w-3 h-3" />
          执行
        </button>
      </div>
    </div>
  );
};
