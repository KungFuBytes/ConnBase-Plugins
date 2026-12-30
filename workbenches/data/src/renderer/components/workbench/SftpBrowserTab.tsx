import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowUp,
  Bot,
  ChevronRight,
  Copy,
  Download,
  Edit3,
  Eye,
  EyeOff,
  FileCode2,
  FilePlus2,
  FileText,
  Folder,
  FolderPlus,
  Home,
  Link2,
  Loader2,
  Pencil,
  RefreshCw,
  Save,
  Search,
  Shield,
  Terminal,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type { SftpEntry, SftpTransferProgress } from '@host/src/shared/types/ssh';
import type { WorkspaceTab } from '@host/src/shared/types/workspace';
import { formatBytes, formatError } from '@host/src/shared/utils/formatters';
import { getApi } from '@host/src/renderer/services/api';
import { useAppStore } from '@host/src/renderer/store/useAppStore';
import { CodeEditor } from '@host/src/renderer/components/common/CodeEditor';

interface SftpBrowserTabProps {
  tab: WorkspaceTab;
  onSyncTerminalDir?: (dir: string) => void;
}

const QUICK_DIRS = ['~', '/', '/etc', '/var/log', '/opt', '/tmp'];

function detectEditorLang(filename: string): 'json' | 'sql' | 'plain' {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.json')) return 'json';
  if (lower.endsWith('.sql')) return 'sql';
  return 'plain';
}

export const SftpBrowserTab: React.FC<SftpBrowserTabProps> = ({ tab, onSyncTerminalDir }) => {
  const settings = useAppStore((s) => s.settings);
  const openTab = useAppStore((s) => s.openTab);
  const openAgentWithPrompt = useAppStore((s) => s.openAgentWithPrompt);
  const pushToast = useAppStore((s) => s.pushToast);

  const [currentPath, setCurrentPath] = useState(tab.sftpInitialPath || '~');
  const [pathInput, setPathInput] = useState(tab.sftpInitialPath || '~');
  const [entries, setEntries] = useState<SftpEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [filter, setFilter] = useState('');
  const [showHidden, setShowHidden] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [transfer, setTransfer] = useState<SftpTransferProgress | null>(null);

  // Inline File Editor Modal
  const [editingFile, setEditingFile] = useState<{ path: string; name: string; content: string } | null>(null);
  const [savingFile, setSavingFile] = useState(false);

  // Prompt Dialog (mkdir / createFile / rename / chmod)
  const [promptModal, setPromptModal] = useState<{
    kind: 'mkdir' | 'createFile' | 'rename' | 'chmod';
    title: string;
    label: string;
    value: string;
    targetEntry?: SftpEntry;
  } | null>(null);

  const loadDir = useCallback(
    async (targetPath?: string) => {
      setLoading(true);
      try {
        const res = await getApi().sftp.listDir(tab.connectionId, targetPath ?? currentPath);
        setCurrentPath(res.path);
        setPathInput(res.path);
        setEntries(res.entries);
      } catch (err) {
        pushToast({ level: 'error', title: 'SFTP 读取目录失败', detail: formatError(err) });
      } finally {
        setLoading(false);
      }
    },
    [tab.connectionId, currentPath, pushToast]
  );

  useEffect(() => {
    loadDir(tab.sftpInitialPath || '~');
  }, [tab.connectionId]);

  useEffect(() => {
    const unsub = getApi().sftp.onProgress((ev) => {
      setTransfer(ev);
      if (ev.done) {
        setTimeout(() => {
          setTransfer((cur) => (cur?.transferId === ev.transferId ? null : cur));
        }, 1600);
      }
    });
    return unsub;
  }, []);

  const visibleEntries = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return entries.filter((e) => {
      if (!showHidden && e.name.startsWith('.')) return false;
      if (q && !e.name.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [entries, filter, showHidden]);

  const breadcrumbs = useMemo(() => {
    const parts = currentPath.split('/').filter(Boolean);
    const list: Array<{ label: string; path: string }> = [{ label: '/', path: '/' }];
    let acc = '';
    for (const p of parts) {
      acc += `/${p}`;
      list.push({ label: p, path: acc });
    }
    return list;
  }, [currentPath]);

  const goParent = () => {
    if (currentPath === '/') return;
    const parts = currentPath.split('/').filter(Boolean);
    parts.pop();
    const parent = parts.length === 0 ? '/' : `/${parts.join('/')}`;
    loadDir(parent);
  };

  const openEditor = async (entry: SftpEntry) => {
    try {
      const res = await getApi().sftp.readFile(tab.connectionId, entry.fullPath);
      setEditingFile({ path: entry.fullPath, name: entry.name, content: res.content });
    } catch (err) {
      pushToast({ level: 'error', title: `无法打开文件 ${entry.name}`, detail: formatError(err) });
    }
  };

  const handleSaveRemoteFile = async () => {
    if (!editingFile) return;
    setSavingFile(true);
    try {
      const res = await getApi().sftp.writeFile(
        tab.connectionId,
        editingFile.path,
        editingFile.content
      );
      if (res.success) {
        pushToast({ level: 'success', title: `已保存远程文件 ${editingFile.name}` });
        setEditingFile(null);
        loadDir(currentPath);
      } else {
        pushToast({ level: 'error', title: '保存失败', detail: res.error });
      }
    } finally {
      setSavingFile(false);
    }
  };

  const handleUpload = async (localPaths?: string[]) => {
    const res = await getApi().sftp.uploadFiles(tab.connectionId, currentPath, localPaths);
    if (res.canceled) return;
    if (res.success) {
      pushToast({ level: 'success', title: `已上传 ${res.uploaded} 个文件至 ${currentPath}` });
      loadDir(currentPath);
    } else {
      pushToast({ level: 'error', title: '上传失败', detail: res.error });
    }
  };

  const handleDownload = async (entry: SftpEntry) => {
    const res = await getApi().sftp.downloadFile(tab.connectionId, entry.fullPath);
    if (res.canceled) return;
    if (res.success) {
      pushToast({ level: 'success', title: `下载完成: ${entry.name}`, detail: res.localPath });
    } else {
      pushToast({ level: 'error', title: '下载失败', detail: res.error });
    }
  };

  const handleDelete = async (entry: SftpEntry) => {
    const msg = entry.isDirectory
      ? `确定递归删除文件夹「${entry.fullPath}」及其全部子内容吗？此操作不可恢复！`
      : `确定删除文件「${entry.fullPath}」吗？`;
    if (!confirm(msg)) return;

    const res = await getApi().sftp.deleteEntry(tab.connectionId, entry.fullPath, entry.isDirectory);
    if (res.success) {
      pushToast({ level: 'info', title: `已删除 ${entry.name}` });
      loadDir(currentPath);
    } else {
      pushToast({ level: 'error', title: '删除失败', detail: res.error });
    }
  };

  const handlePromptConfirm = async () => {
    if (!promptModal) return;
    const val = promptModal.value.trim();
    if (!val) return;

    let res: { success: boolean; error?: string } = { success: false };
    if (promptModal.kind === 'mkdir') {
      const target = currentPath === '/' ? `/${val}` : `${currentPath}/${val}`;
      res = await getApi().sftp.mkdir(tab.connectionId, target);
    } else if (promptModal.kind === 'createFile') {
      const target = currentPath === '/' ? `/${val}` : `${currentPath}/${val}`;
      res = await getApi().sftp.createFile(tab.connectionId, target);
    } else if (promptModal.kind === 'rename' && promptModal.targetEntry) {
      const parent = currentPath === '/' ? '' : currentPath;
      const newPath = val.startsWith('/') ? val : `${parent}/${val}`;
      res = await getApi().sftp.rename(tab.connectionId, promptModal.targetEntry.fullPath, newPath);
    } else if (promptModal.kind === 'chmod' && promptModal.targetEntry) {
      res = await getApi().sftp.chmod(tab.connectionId, promptModal.targetEntry.fullPath, val);
    }

    if (res.success) {
      pushToast({ level: 'success', title: '操作成功' });
      setPromptModal(null);
      loadDir(currentPath);
    } else {
      pushToast({ level: 'error', title: '操作失败', detail: res.error });
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    const files = Array.from(e.dataTransfer.files || []);
    if (files.length === 0) return;
    const api = getApi();
    const localPaths = files
      .map((f) => {
        try {
          return api.window.getPathForFile(f);
        } catch {
          return '';
        }
      })
      .filter(Boolean);
    if (localPaths.length > 0) {
      handleUpload(localPaths);
    }
  };

  return (
    <div
      onDragOver={(e) => {
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node)) return;
        setDragOver(false);
      }}
      onDrop={handleDrop}
      className="h-full flex flex-col bg-[var(--cb-canvas)] relative"
    >
      {/* Drag & Drop Upload Overlay */}
      {dragOver && (
        <div className="absolute inset-0 z-30 flex flex-col items-center justify-center bg-purple-950/75 backdrop-blur-xs border-2 border-dashed border-purple-400 pointer-events-none">
          <Upload className="w-10 h-10 text-purple-300 mb-2" />
          <div className="text-sm font-semibold text-white">松开鼠标上传文件至 {currentPath}</div>
        </div>
      )}

      {/* Top Path + Action Toolbar */}
      <div className="shrink-0 px-3 py-2 border-b border-[var(--cb-border)] bg-[var(--cb-panel)] space-y-2">
        <div className="flex items-center gap-1.5 flex-wrap">
          <button
            onClick={goParent}
            disabled={currentPath === '/'}
            title="返回上级目录"
            className="p-1.5 rounded border border-[var(--cb-border)] hover:bg-[var(--cb-hover)] disabled:opacity-35"
          >
            <ArrowUp className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={() => loadDir('~')}
            title="主目录 (~)"
            className="p-1.5 rounded border border-[var(--cb-border)] hover:bg-[var(--cb-hover)]"
          >
            <Home className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={() => loadDir(currentPath)}
            disabled={loading}
            title="刷新当前目录"
            className="p-1.5 rounded border border-[var(--cb-border)] hover:bg-[var(--cb-hover)]"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin text-purple-400' : ''}`} />
          </button>

          {/* Editable Remote Path Input */}
          <input
            value={pathInput}
            onChange={(e) => setPathInput(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && loadDir(pathInput)}
            className="flex-1 min-w-[200px] px-2.5 py-1 text-xs font-mono-code rounded bg-[var(--cb-input)] border border-[var(--cb-border)] focus:border-purple-500 outline-none"
          />

          <div className="relative w-44">
            <Search className="w-3.5 h-3.5 absolute left-2 top-1/2 -translate-y-1/2 text-[var(--cb-muted)]" />
            <input
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="过滤当前目录..."
              className="w-full pl-7 pr-2 py-1 text-xs rounded bg-[var(--cb-input)] border border-[var(--cb-border)] focus:border-purple-500 outline-none"
            />
          </div>

          <button
            onClick={() => setShowHidden((v) => !v)}
            title={showHidden ? '隐藏点文件' : '显示隐藏文件 (.env/.ssh)'}
            className={`p-1.5 rounded border border-[var(--cb-border)] hover:bg-[var(--cb-hover)] ${
              showHidden ? 'text-purple-400 border-purple-500/40' : 'text-[var(--cb-secondary)]'
            }`}
          >
            {showHidden ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
          </button>
        </div>

        <div className="flex items-center justify-between gap-2 flex-wrap">
          {/* Breadcrumbs + Quick Dirs */}
          <div className="flex items-center gap-1 overflow-x-auto text-[11px]">
            {breadcrumbs.map((b, i) => (
              <React.Fragment key={b.path}>
                {i > 0 && <ChevronRight className="w-3 h-3 text-[var(--cb-muted)] shrink-0" />}
                <button
                  onClick={() => loadDir(b.path)}
                  className="px-1.5 py-0.5 rounded hover:bg-[var(--cb-hover)] font-mono-code text-[var(--cb-secondary)] hover:text-[var(--cb-text)] whitespace-nowrap"
                >
                  {b.label}
                </button>
              </React.Fragment>
            ))}
            <span className="mx-1 text-[var(--cb-border-strong)]">|</span>
            {QUICK_DIRS.map((d) => (
              <button
                key={d}
                onClick={() => loadDir(d)}
                className="px-1.5 py-0.5 rounded text-[10px] font-mono-code bg-[var(--cb-canvas)] hover:bg-purple-500/15 text-[var(--cb-muted)] hover:text-purple-400"
              >
                {d}
              </button>
            ))}
          </div>

          {/* SFTP Action Buttons */}
          <div className="flex items-center gap-1.5">
            <button
              onClick={() => handleUpload()}
              className="flex items-center gap-1 px-2.5 py-1 rounded text-xs font-medium bg-purple-600 hover:bg-purple-500 text-white"
            >
              <Upload className="w-3.5 h-3.5" />
              上传文件
            </button>
            <button
              onClick={() =>
                setPromptModal({
                  kind: 'mkdir',
                  title: '新建文件夹',
                  label: '文件夹名称',
                  value: '',
                })
              }
              className="flex items-center gap-1 px-2 py-1 rounded text-xs border border-[var(--cb-border)] hover:bg-[var(--cb-hover)] text-[var(--cb-secondary)]"
            >
              <FolderPlus className="w-3.5 h-3.5 text-amber-400" />
              新建目录
            </button>
            <button
              onClick={() =>
                setPromptModal({
                  kind: 'createFile',
                  title: '新建空白文件',
                  label: '文件名称',
                  value: '',
                })
              }
              className="flex items-center gap-1 px-2 py-1 rounded text-xs border border-[var(--cb-border)] hover:bg-[var(--cb-hover)] text-[var(--cb-secondary)]"
            >
              <FilePlus2 className="w-3.5 h-3.5 text-sky-400" />
              新建文件
            </button>

            {onSyncTerminalDir ? (
              <button
                onClick={() => onSyncTerminalDir(currentPath)}
                className="flex items-center gap-1 px-2 py-1 rounded text-xs border border-purple-500/35 bg-purple-500/12 text-purple-700 dark:text-purple-300 hover:bg-purple-500/20"
                title="让上方 SSH 终端自动 cd 到当前 SFTP 目录"
              >
                <Terminal className="w-3.5 h-3.5" />
                终端 cd 此处
              </button>
            ) : (
              <button
                onClick={() =>
                  openTab(
                    {
                      kind: 'ssh-terminal',
                      title: `SSH · ${tab.title.replace(/^SFTP\s*·\s*/, '')}`,
                      connectionId: tab.connectionId,
                      dbType: 'ssh',
                    },
                    false
                  )
                }
                className="flex items-center gap-1 px-2 py-1 rounded text-xs border border-purple-500/35 bg-purple-500/12 text-purple-700 dark:text-purple-300 hover:bg-purple-500/20"
              >
                <Terminal className="w-3.5 h-3.5" />
                打开 SSH
              </button>
            )}
          </div>
        </div>
      </div>

      {/* File Table */}
      <div className="flex-1 min-h-0 overflow-auto">
        {loading && entries.length === 0 ? (
          <div className="h-full flex items-center justify-center gap-2 text-xs text-[var(--cb-muted)]">
            <Loader2 className="w-4 h-4 animate-spin text-purple-400" />
            正在读取远程目录...
          </div>
        ) : (
          <table className="w-full border-collapse text-xs">
            <thead className="sticky top-0 z-10 bg-[var(--cb-surface)] text-[var(--cb-secondary)]">
              <tr>
                <th className="px-3 py-1.5 text-left border-b border-[var(--cb-border)]">名称</th>
                <th className="px-3 py-1.5 text-right border-b border-[var(--cb-border)] w-24">大小</th>
                <th className="px-3 py-1.5 text-left border-b border-[var(--cb-border)] w-32">权限</th>
                <th className="px-3 py-1.5 text-left border-b border-[var(--cb-border)] w-44">修改时间</th>
                <th className="px-3 py-1.5 text-right border-b border-[var(--cb-border)] w-44">操作</th>
              </tr>
            </thead>
            <tbody>
              {visibleEntries.map((entry) => (
                <tr
                  key={entry.fullPath}
                  onDoubleClick={() => {
                    if (entry.isDirectory) loadDir(entry.fullPath);
                    else openEditor(entry);
                  }}
                  className="group border-b border-[var(--cb-border)]/70 hover:bg-[var(--cb-hover)]/70 cursor-pointer"
                >
                  <td className="px-3 py-1.5">
                    <div className="flex items-center gap-2 min-w-0">
                      {entry.isDirectory ? (
                        <Folder className="w-4 h-4 text-amber-400 shrink-0" />
                      ) : entry.isSymlink ? (
                        <Link2 className="w-4 h-4 text-cyan-400 shrink-0" />
                      ) : /\.(json|ya?ml|conf|ini|env|sh|py|ts|js|sql|xml|properties|toml|md)$/i.test(
                          entry.name
                        ) ? (
                        <FileCode2 className="w-4 h-4 text-sky-400 shrink-0" />
                      ) : (
                        <FileText className="w-4 h-4 text-[var(--cb-muted)] shrink-0" />
                      )}
                      <span className="font-mono-code truncate text-[var(--cb-text)]">
                        {entry.name}
                      </span>
                    </div>
                  </td>
                  <td className="px-3 py-1.5 text-right font-mono-code text-[11px] text-[var(--cb-secondary)]">
                    {entry.isDirectory ? '-' : formatBytes(entry.size)}
                  </td>
                  <td className="px-3 py-1.5 font-mono-code text-[11px] text-[var(--cb-secondary)]">
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        setPromptModal({
                          kind: 'chmod',
                          title: `修改权限 · ${entry.name}`,
                          label: '八进制权限码（例如 755 / 644）',
                          value: entry.permissionsOctal,
                          targetEntry: entry,
                        });
                      }}
                      title="点击修改权限 (chmod)"
                      className="hover:text-purple-400"
                    >
                      {entry.permissions}{' '}
                      <span className="text-[10px] text-[var(--cb-muted)]">
                        ({entry.permissionsOctal})
                      </span>
                    </button>
                  </td>
                  <td className="px-3 py-1.5 font-mono-code text-[11px] text-[var(--cb-muted)]">
                    {new Date(entry.modifiedAt).toLocaleString()}
                  </td>
                  <td className="px-3 py-1.5 text-right">
                    <div className="inline-flex items-center gap-1 opacity-75 group-hover:opacity-100">
                      {!entry.isDirectory && (
                        <>
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              openEditor(entry);
                            }}
                            title="在线编辑文本"
                            className="p-1 rounded hover:bg-brand-500/20 text-[var(--cb-secondary)] hover:text-[var(--cb-accent)]"
                          >
                            <Edit3 className="w-3.5 h-3.5" />
                          </button>
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              handleDownload(entry);
                            }}
                            title="下载到本地"
                            className="p-1 rounded hover:bg-sky-500/20 text-[var(--cb-secondary)] hover:text-sky-400"
                          >
                            <Download className="w-3.5 h-3.5" />
                          </button>
                        </>
                      )}
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          setPromptModal({
                            kind: 'rename',
                            title: `重命名 / 移动 · ${entry.name}`,
                            label: '新名称或完整路径',
                            value: entry.name,
                            targetEntry: entry,
                          });
                        }}
                        title="重命名"
                        className="p-1 rounded hover:bg-amber-500/20 text-[var(--cb-secondary)] hover:text-amber-400"
                      >
                        <Pencil className="w-3.5 h-3.5" />
                      </button>
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          navigator.clipboard.writeText(entry.fullPath);
                          pushToast({ level: 'info', title: '已复制完整路径', detail: entry.fullPath });
                        }}
                        title="复制完整路径"
                        className="p-1 rounded hover:bg-[var(--cb-hover)] text-[var(--cb-secondary)]"
                      >
                        <Copy className="w-3.5 h-3.5" />
                      </button>
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          handleDelete(entry);
                        }}
                        title="删除"
                        className="p-1 rounded hover:bg-rose-500/20 text-[var(--cb-secondary)] hover:text-rose-400"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
              {visibleEntries.length === 0 && (
                <tr>
                  <td colSpan={5} className="py-10 text-center text-xs text-[var(--cb-muted)]">
                    当前目录为空（可直接拖入本地文件上传）
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        )}
      </div>

      {/* Footer + Transfer Progress Bar */}
      <div className="h-8 shrink-0 flex items-center justify-between px-3 border-t border-[var(--cb-border)] bg-[var(--cb-panel)] text-[11px] text-[var(--cb-secondary)]">
        <span>
          共 {visibleEntries.length} 项（可拖拽本地文件到此窗口上传，双击文本文件在线编辑）
        </span>

        {transfer && (
          <div className="flex items-center gap-2">
            <span className="text-purple-400 font-medium">
              {transfer.direction === 'upload' ? '上传' : '下载'} {transfer.fileName}
            </span>
            <div className="w-28 h-1.5 rounded-full bg-[var(--cb-canvas)] overflow-hidden">
              <div
                className="h-full bg-purple-500 transition-all"
                style={{ width: `${transfer.percent}%` }}
              />
            </div>
            <span className="font-mono-code w-9 text-right">{transfer.percent}%</span>
          </div>
        )}
      </div>

      {/* Online Remote File Editor Modal */}
      {editingFile && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-sm p-4">
          <div className="w-full max-w-4xl rounded-xl border border-[var(--cb-border-strong)] bg-[var(--cb-panel)] shadow-2xl overflow-hidden flex flex-col h-[82vh]">
            <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--cb-border)] bg-[var(--cb-sidebar)]">
              <div className="flex items-center gap-2 min-w-0">
                <FileCode2 className="w-4 h-4 text-purple-400 shrink-0" />
                <span className="text-xs font-semibold font-mono-code truncate">
                  {editingFile.path}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => {
                    const targetPath = editingFile.path;
                    setEditingFile(null);
                    openAgentWithPrompt(
                      `请通过 sftp_read_file 查看远程文件 "${targetPath}"，并按我的要求用 sftp_write_file 生成 Diff 方案供我审批修改：\n（请在此补充你的修改需求，例如：新增反向代理/调整日志级别）`,
                      {
                        connectionId: tab.connectionId,
                        dbType: 'ssh',
                        sftpPath: targetPath,
                      },
                      false
                    );
                  }}
                  className="flex items-center gap-1 px-2.5 py-1 rounded text-xs font-medium bg-brand-500/15 text-[var(--cb-accent)] border border-brand-500/35 hover:bg-brand-500/25"
                >
                  <Bot className="w-3.5 h-3.5" />
                  AI 修改此配置 (Diff)
                </button>
                <button
                  onClick={handleSaveRemoteFile}
                  disabled={savingFile}
                  className="flex items-center gap-1.5 px-3 py-1 rounded text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 text-white disabled:opacity-50"
                >
                  <Save className="w-3.5 h-3.5" />
                  {savingFile ? '保存中...' : '保存到服务器'}
                </button>
                <button
                  onClick={() => setEditingFile(null)}
                  className="p-1 text-[var(--cb-muted)] hover:text-[var(--cb-text)]"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
            <div className="flex-1 min-h-0">
              <CodeEditor
                value={editingFile.content}
                onChange={(val) => setEditingFile((prev) => (prev ? { ...prev, content: val } : null))}
                language={detectEditorLang(editingFile.name)}
                theme={settings.theme}
                onExecute={handleSaveRemoteFile}
              />
            </div>
          </div>
        </div>
      )}

      {/* Prompt Modal (mkdir / createFile / rename / chmod) */}
      {promptModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4">
          <div className="w-full max-w-sm rounded-xl border border-[var(--cb-border-strong)] bg-[var(--cb-panel)] shadow-2xl overflow-hidden">
            <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--cb-border)] bg-[var(--cb-sidebar)]">
              <span className="text-xs font-semibold flex items-center gap-1.5">
                {promptModal.kind === 'chmod' && <Shield className="w-3.5 h-3.5 text-purple-400" />}
                {promptModal.title}
              </span>
              <button onClick={() => setPromptModal(null)} className="p-1 text-[var(--cb-muted)]">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-4 space-y-2">
              <label className="block text-[11px] text-[var(--cb-secondary)]">
                {promptModal.label}
              </label>
              <input
                autoFocus
                value={promptModal.value}
                onChange={(e) => setPromptModal({ ...promptModal, value: e.target.value })}
                onKeyDown={(e) => e.key === 'Enter' && handlePromptConfirm()}
                className="w-full px-3 py-1.5 text-xs font-mono-code rounded bg-[var(--cb-input)] border border-[var(--cb-border-strong)] focus:border-purple-500 outline-none"
              />
            </div>
            <div className="flex justify-end gap-2 px-4 py-3 border-t border-[var(--cb-border)] bg-[var(--cb-sidebar)]">
              <button
                onClick={() => setPromptModal(null)}
                className="px-3 py-1 text-xs rounded text-[var(--cb-secondary)] hover:bg-[var(--cb-hover)]"
              >
                取消
              </button>
              <button
                onClick={handlePromptConfirm}
                className="px-4 py-1 text-xs font-semibold rounded bg-purple-600 hover:bg-purple-500 text-white"
              >
                确定
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
