import React, { useCallback, useEffect, useRef, useState } from 'react';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal as XTerm } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import {
  Activity,
  Bot,
  Cpu,
  FolderOpen,
  HardDrive,
  RefreshCw,
  RotateCw,
  Server,
  Trash2,
} from 'lucide-react';
import type { ServerSystemInfo } from '@host/src/shared/types/ssh';
import type { WorkspaceTab } from '@host/src/shared/types/workspace';
import { formatError } from '@host/src/shared/utils/formatters';
import { getApi } from '@host/src/renderer/services/api';
import { useAppStore } from '@host/src/renderer/store/useAppStore';

interface SshTerminalTabProps {
  tab: WorkspaceTab;
  compact?: boolean;
  sendCommandRef?: React.MutableRefObject<((cmd: string) => void) | null>;
}

const QUICK_COMMANDS = [
  { label: 'ls -la', cmd: 'ls -la\n' },
  { label: 'df -h', cmd: 'df -h\n' },
  { label: 'free -h', cmd: 'free -h\n' },
  { label: 'docker ps', cmd: 'docker ps\n' },
  { label: '端口监听', cmd: 'ss -tulpn 2>/dev/null || netstat -tulpn\n' },
];

export const SshTerminalTab: React.FC<SshTerminalTabProps> = ({
  tab,
  compact = false,
  sendCommandRef,
}) => {
  const openTab = useAppStore((s) => s.openTab);
  const openAgentWithPrompt = useAppStore((s) => s.openAgentWithPrompt);
  const pushToast = useAppStore((s) => s.pushToast);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<XTerm | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const sessionIdRef = useRef<string | null>(null);

  const [state, setState] = useState<'connecting' | 'connected' | 'closed' | 'error'>('connecting');
  const [serverInfo, setServerInfo] = useState<ServerSystemInfo | null>(null);
  const [loadingInfo, setLoadingInfo] = useState(false);

  const fetchInfo = useCallback(async () => {
    setLoadingInfo(true);
    try {
      const info = await getApi().ssh.getServerInfo(tab.connectionId);
      setServerInfo(info);
    } catch {
      // non-fatal on restricted shells
    } finally {
      setLoadingInfo(false);
    }
  }, [tab.connectionId]);

  const startShell = useCallback(async () => {
    const term = termRef.current;
    const fit = fitRef.current;
    if (!term || !fit) return;

    if (sessionIdRef.current) {
      await getApi().ssh.closeShell(sessionIdRef.current).catch(() => {});
      sessionIdRef.current = null;
    }

    setState('connecting');
    try {
      fit.fit();
      const cols = Math.max(40, term.cols || 100);
      const rows = Math.max(10, term.rows || 28);
      const { sessionId } = await getApi().ssh.openShell(tab.connectionId, cols, rows);
      sessionIdRef.current = sessionId;
      setState('connected');
      term.focus();
    } catch (err) {
      setState('error');
      const msg = formatError(err);
      term.writeln(`\r\n\x1b[31m[SSH 终端连接失败] ${msg}\x1b[0m\r\n`);
      pushToast({ level: 'error', title: '启动 SSH 终端失败', detail: msg });
    }
  }, [tab.connectionId, pushToast]);

  useEffect(() => {
    if (sendCommandRef) {
      sendCommandRef.current = (cmd: string) => {
        if (sessionIdRef.current) {
          getApi().ssh.writeShell(sessionIdRef.current, cmd);
          termRef.current?.focus();
        }
      };
    }
    return () => {
      if (sendCommandRef) sendCommandRef.current = null;
    };
  }, [sendCommandRef]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const term = new XTerm({
      cursorBlink: true,
      cursorStyle: 'bar',
      fontSize: 13,
      lineHeight: 1.35,
      fontFamily: "'JetBrains Mono', 'Cascadia Code', 'Fira Code', Consolas, monospace",
      scrollback: 5000,
      theme: {
        background: '#090C12',
        foreground: '#E2E8F0',
        cursor: '#C084FC',
        selectionBackground: 'rgba(168, 85, 247, 0.32)',
        black: '#1E293B',
        red: '#F87171',
        green: '#4ADE80',
        yellow: '#FBBF24',
        blue: '#60A5FA',
        magenta: '#C084FC',
        cyan: '#22D3EE',
        white: '#E2E8F0',
        brightBlack: '#64748B',
        brightRed: '#FCA5A5',
        brightGreen: '#86EFAC',
        brightYellow: '#FDE68A',
        brightBlue: '#93C5FD',
        brightMagenta: '#E9D5FF',
        brightCyan: '#67E8F9',
        brightWhite: '#F8FAFC',
      },
    });

    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    termRef.current = term;
    fitRef.current = fit;

    const dataDisposable = term.onData((data) => {
      if (sessionIdRef.current) {
        getApi().ssh.writeShell(sessionIdRef.current, data);
      }
    });

    const unsubData = getApi().ssh.onShellData((ev) => {
      if (ev.sessionId === sessionIdRef.current) {
        term.write(ev.data);
      }
    });

    const unsubClosed = getApi().ssh.onShellClosed((ev) => {
      if (ev.sessionId === sessionIdRef.current) {
        sessionIdRef.current = null;
        setState('closed');
        term.writeln('\r\n\x1b[33m[会话已关闭，点击顶部「重连终端」重新打开]\x1b[0m');
      }
    });

    const resizeObserver = new ResizeObserver(() => {
      if (!el.offsetWidth || !el.offsetHeight) return;
      try {
        fit.fit();
        if (sessionIdRef.current && term.cols && term.rows) {
          getApi().ssh.resizeShell(sessionIdRef.current, term.cols, term.rows);
        }
      } catch {
        // ignore hidden tab resize
      }
    });
    resizeObserver.observe(el);

    startShell();
    fetchInfo();

    return () => {
      resizeObserver.disconnect();
      dataDisposable.dispose();
      unsubData();
      unsubClosed();
      if (sessionIdRef.current) {
        getApi().ssh.closeShell(sessionIdRef.current).catch(() => {});
        sessionIdRef.current = null;
      }
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [tab.connectionId]);

  const sendQuick = (cmd: string) => {
    if (sessionIdRef.current) {
      getApi().ssh.writeShell(sessionIdRef.current, cmd);
      termRef.current?.focus();
    }
  };

  return (
    <div className="h-full flex flex-col bg-[#090C12] text-slate-200">
      {/* Toolbar + Server Telemetry Strip */}
      <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 border-b border-slate-800 bg-[#0F141F] text-xs">
        <div className="flex items-center gap-2 min-w-0">
          <span
            className={`w-2 h-2 rounded-full shrink-0 ${
              state === 'connected'
                ? 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.7)]'
                : state === 'connecting'
                  ? 'bg-amber-400 animate-pulse'
                  : 'bg-rose-400'
            }`}
          />
          <span className="font-semibold text-slate-100 truncate">
            {serverInfo?.hostname || tab.title}
          </span>

          {serverInfo && (
            <div className="hidden lg:flex items-center gap-3 ml-2 text-[11px] text-slate-400">
              <span className="inline-flex items-center gap-1">
                <Server className="w-3 h-3 text-purple-400" />
                {serverInfo.os}
              </span>
              {serverInfo.cpuCores && (
                <span className="inline-flex items-center gap-1">
                  <Cpu className="w-3 h-3 text-cyan-400" />
                  {serverInfo.cpuCores}C {serverInfo.loadAvg ? `· Load ${serverInfo.loadAvg}` : ''}
                </span>
              )}
              {serverInfo.memTotalMb && serverInfo.memUsedMb !== undefined && (
                <span className="inline-flex items-center gap-1">
                  <Activity className="w-3 h-3 text-emerald-400" />
                  RAM {serverInfo.memUsedMb}/{serverInfo.memTotalMb} MB
                </span>
              )}
              {serverInfo.diskSummary && (
                <span className="inline-flex items-center gap-1">
                  <HardDrive className="w-3 h-3 text-amber-400" />
                  / {serverInfo.diskSummary}
                </span>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <div className="hidden xl:flex items-center gap-1 mr-1">
            {QUICK_COMMANDS.map((q) => (
              <button
                key={q.label}
                onClick={() => sendQuick(q.cmd)}
                className="px-2 py-0.5 text-[10px] font-mono-code rounded bg-slate-800/80 hover:bg-purple-600/35 text-slate-300 border border-slate-700/70 transition-colors"
              >
                {q.label}
              </button>
            ))}
          </div>

          <button
            onClick={() =>
              openAgentWithPrompt(
                `请使用只读 SSH 诊断命令全面巡检当前服务器（CPU 负载、内存、磁盘空间、监听端口、Docker/核心服务状态），并输出简明健康评估与隐患建议。`,
                {
                  connectionId: tab.connectionId,
                  connectionName: serverInfo?.hostname || tab.title,
                  dbType: 'ssh',
                },
                true
              )
            }
            className="flex items-center gap-1 px-2 py-1 rounded text-[11px] bg-brand-500/20 text-[var(--cb-accent)] border border-brand-500/35 hover:bg-brand-500/30"
          >
            <Bot className="w-3 h-3" />
            AI 诊断
          </button>

          {!compact && (
            <button
              onClick={() =>
                openTab(
                  {
                    kind: 'sftp-browser',
                    title: `SFTP · ${serverInfo?.hostname || tab.title}`,
                    connectionId: tab.connectionId,
                    dbType: 'ssh',
                  },
                  true
                )
              }
              className="flex items-center gap-1 px-2 py-1 rounded text-[11px] bg-purple-500/15 text-purple-300 border border-purple-500/35 hover:bg-purple-500/25"
            >
              <FolderOpen className="w-3 h-3" />
              SFTP
            </button>
          )}

          <button
            onClick={fetchInfo}
            disabled={loadingInfo}
            title="刷新服务器状态"
            className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-100"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingInfo ? 'animate-spin' : ''}`} />
          </button>

          <button
            onClick={startShell}
            title="重连终端"
            className="flex items-center gap-1 px-2 py-1 rounded text-[11px] hover:bg-slate-800 text-slate-300"
          >
            <RotateCw className="w-3 h-3" />
            重连
          </button>

          <button
            onClick={() => termRef.current?.clear()}
            title="清屏"
            className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-100"
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* xterm.js Canvas */}
      <div
        ref={containerRef}
        onClick={() => termRef.current?.focus()}
        className="flex-1 min-h-0 p-2 overflow-hidden"
      />
    </div>
  );
};
