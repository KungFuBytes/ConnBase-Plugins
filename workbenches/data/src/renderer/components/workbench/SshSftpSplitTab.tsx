import React, { useRef, useState } from 'react';
import { Columns2, Rows2 } from 'lucide-react';
import type { WorkspaceTab } from '@host/src/shared/types/workspace';
import { SftpBrowserTab } from './SftpBrowserTab';
import { SshTerminalTab } from './SshTerminalTab';

interface SshSftpSplitTabProps {
  tab: WorkspaceTab;
}

export const SshSftpSplitTab: React.FC<SshSftpSplitTabProps> = ({ tab }) => {
  const [orientation, setOrientation] = useState<'vertical' | 'horizontal'>('vertical');
  const [ratio, setRatio] = useState(56);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const sendCommandRef = useRef<((cmd: string) => void) | null>(null);

  const startResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const el = containerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();

    const onMove = (ev: MouseEvent) => {
      const next =
        orientation === 'vertical'
          ? ((ev.clientY - rect.top) / rect.height) * 100
          : ((ev.clientX - rect.left) / rect.width) * 100;
      setRatio(Math.max(25, Math.min(78, next)));
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const handleSyncDir = (dir: string) => {
    const escaped = dir.replace(/'/g, "'\\''");
    sendCommandRef.current?.(`cd '${escaped}' && pwd\n`);
  };

  return (
    <div className="h-full flex flex-col bg-[var(--cb-canvas)]">
      {/* Compact Layout Toggle Header */}
      <div className="h-7 shrink-0 flex items-center justify-between px-3 border-b border-[var(--cb-border)] bg-[var(--cb-sidebar)] text-[11px] text-[var(--cb-secondary)]">
        <span>SSH 交互终端 + SFTP 文件协同工作台</span>
        <div className="flex items-center gap-1">
          <button
            onClick={() => setOrientation('vertical')}
            className={`flex items-center gap-1 px-2 py-0.5 rounded ${
              orientation === 'vertical'
                ? 'bg-purple-600 text-white'
                : 'hover:bg-[var(--cb-hover)]'
            }`}
          >
            <Rows2 className="w-3 h-3" />
            上下分屏
          </button>
          <button
            onClick={() => setOrientation('horizontal')}
            className={`flex items-center gap-1 px-2 py-0.5 rounded ${
              orientation === 'horizontal'
                ? 'bg-purple-600 text-white'
                : 'hover:bg-[var(--cb-hover)]'
            }`}
          >
            <Columns2 className="w-3 h-3" />
            左右分屏
          </button>
        </div>
      </div>

      {/* Split Content */}
      <div
        ref={containerRef}
        className={`flex-1 min-h-0 flex ${orientation === 'vertical' ? 'flex-col' : 'flex-row'}`}
      >
        <div
          style={orientation === 'vertical' ? { height: `${ratio}%` } : { width: `${ratio}%` }}
          className="min-h-0 min-w-0 overflow-hidden"
        >
          <SshTerminalTab tab={tab} compact sendCommandRef={sendCommandRef} />
        </div>

        <div
          onMouseDown={startResize}
          className={`shrink-0 bg-[var(--cb-border)] hover:bg-purple-500/70 transition-colors ${
            orientation === 'vertical' ? 'h-1.5 cursor-row-resize' : 'w-1.5 cursor-col-resize'
          }`}
        />

        <div className="flex-1 min-h-0 min-w-0 overflow-hidden">
          <SftpBrowserTab tab={tab} onSyncTerminalDir={handleSyncDir} />
        </div>
      </div>
    </div>
  );
};
