import React from 'react';
import { Check, Copy, Play, X } from 'lucide-react';
import { useAppStore } from '@host/src/renderer/store/useAppStore';

interface SqlPreviewModalProps {
  open: boolean;
  title: string;
  statements: string[];
  onClose: () => void;
  onConfirm?: () => void;
  confirmLabel?: string;
  executing?: boolean;
}

export const SqlPreviewModal: React.FC<SqlPreviewModalProps> = ({
  open,
  title,
  statements,
  onClose,
  onConfirm,
  confirmLabel = '确认执行',
  executing = false,
}) => {
  const pushToast = useAppStore((s) => s.pushToast);

  if (!open) return null;

  const fullText = statements.map((s) => (s.trim().endsWith(';') ? s : `${s};`)).join('\n\n');

  const handleCopy = async () => {
    await navigator.clipboard.writeText(fullText);
    pushToast({ level: 'info', title: '已复制 SQL 到剪贴板' });
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-sm p-4">
      <div className="w-full max-w-2xl rounded-xl border border-[var(--cb-border-strong)] bg-[var(--cb-panel)] shadow-2xl overflow-hidden flex flex-col max-h-[82vh]">
        <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--cb-border)] bg-[var(--cb-sidebar)]">
          <h3 className="text-xs font-semibold text-[var(--cb-text)]">
            {title} ({statements.length} 条语句)
          </h3>
          <button
            onClick={onClose}
            className="p-1 rounded text-[var(--cb-muted)] hover:text-[var(--cb-text)]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-4 bg-[var(--cb-canvas)]">
          {statements.length === 0 ? (
            <p className="text-xs text-[var(--cb-muted)]">没有待执行的 SQL 变更。</p>
          ) : (
            <pre className="font-mono-code text-xs text-sky-300 whitespace-pre-wrap break-all leading-relaxed">
              {fullText}
            </pre>
          )}
        </div>

        <div className="flex items-center justify-between px-4 py-3 border-t border-[var(--cb-border)] bg-[var(--cb-sidebar)]">
          <button
            onClick={handleCopy}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs border border-[var(--cb-border-strong)] hover:bg-[var(--cb-hover)]"
          >
            <Copy className="w-3.5 h-3.5" />
            复制 SQL
          </button>

          <div className="flex items-center gap-2">
            <button
              onClick={onClose}
              className="px-3 py-1.5 rounded-md text-xs text-[var(--cb-secondary)] hover:bg-[var(--cb-hover)]"
            >
              关闭
            </button>
            {onConfirm && statements.length > 0 && (
              <button
                onClick={onConfirm}
                disabled={executing}
                className="flex items-center gap-1.5 px-4 py-1.5 rounded-md text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 text-white disabled:opacity-50"
              >
                {executing ? <Check className="w-3.5 h-3.5 animate-pulse" /> : <Play className="w-3.5 h-3.5" />}
                {executing ? '执行中...' : confirmLabel}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
