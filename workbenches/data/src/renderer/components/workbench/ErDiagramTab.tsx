import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Copy, Download, KeyRound, LayoutGrid, Link2, Maximize2, RefreshCw, Table2, Wrench, ZoomIn, ZoomOut } from 'lucide-react';
import type { WorkspaceTab } from '@host/src/shared/types/workspace';
import { formatError } from '@host/src/shared/utils/formatters';
import { Alert, Button, Input, Select } from '@host/src/renderer/design-system/index';
import { getApi } from '@host/src/renderer/services/api';
import { useAppStore } from '@host/src/renderer/store/useAppStore';
import {
  CARD_WIDTH, ER_BATCH, HEADER_HEIGHT, ROW_HEIGHT, cardHeight, erCatalog, erGraph, erLayout, erLine,
  readErTables, type ErResults, type ErTable, type Point,
} from './erDiagram';
import { graphSummary, mermaidEr, svgEr } from './erDiagramExport';

type Props = { tab: WorkspaceTab };
const origin = { x: 0, y: 0 };
const clampZoom = (value: number) => Math.min(1.8, Math.max(0.2, value));

export const ErDiagramTab = ({ tab }: Props) =>
  <Diagram key={JSON.stringify([tab.connectionId, tab.database, tab.schema])} tab={tab} />;

function Diagram({ tab }: Props) {
  const { connectionId, database = '' } = tab;
  const pushToast = useAppStore(s => s.pushToast);
  const openTab = useAppStore(s => s.openTab);
  const [catalog, setCatalog] = useState<ErTable[]>([]);
  const [results, setResults] = useState<ErResults>(new Map());
  const [schema, setSchema] = useState(tab.schema ?? '');
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [hit, setHit] = useState('');
  const [hovered, setHovered] = useState('');
  const [pan, setPan] = useState(origin);
  const [zoom, setZoom] = useState(1);
  const [moved, setMoved] = useState(new Map<string, Point>());
  const [viewport, setViewport] = useState({ width: 1, height: 1 });
  const board = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id?: string; start: Point; initial: Point } | null>(null);
  const active = useRef<AbortController | null>(null);
  const marker = useId();
  const selected = useMemo(() => catalog.filter(t => !schema || t.schema === schema), [schema, catalog]);
  const schemas = useMemo(() => Array.from(new Set(catalog.flatMap(t => t.schema ? [t.schema] : []))), [catalog]);
  const graph = useMemo(() => erGraph(database, catalog, selected, results), [database, catalog, selected, results]);
  const layout = useMemo(() => erLayout(graph, moved), [graph, moved]);
  const scope = schema ? database + '.' + schema : database;
  const pending = graph.pending;
  const busy = !!status;
  const reset = () => { setPan(origin); setZoom(1); setHit(''); setHovered(''); };
  const load = useCallback(async (requested?: ErTable[]) => {
    const run = new AbortController();
    active.current?.abort();
    active.current = run;
    setError('');
    try {
      const read = getApi().sql;
      let batch = requested;
      if (!batch) {
        setStatus('正在读取表目录…');
        const tree = await read.getSchemaTree(connectionId);
        if (active.current !== run) return;
        const entries = erCatalog(tree, database);
        if (tab.schema && !tree.databases.find(d => d.name === database)?.schemas?.some(s => s.name === tab.schema))
          throw new Error('找不到指定 Schema，请刷新对象树后重新打开。');
        setCatalog(entries);
        setResults(new Map());
        setSchema(tab.schema ?? '');
        setMoved(new Map());
        reset();
        batch = entries.filter(t => !tab.schema || t.schema === tab.schema).slice(0, ER_BATCH);
      }
      if (!batch.length) return;
      const total = batch.length;
      const report = (count: number) => {
        if (count === total || count % Math.ceil(total / 100) === 0) setStatus(`读取表结构 ${count} / ${total}`);
      };
      report(0);
      const updates = await readErTables(database, batch,
        t => read.getTableStructure(connectionId, database, t.table, t.schema), run.signal, report);
      if (active.current === run) setResults(old => new Map([...old, ...updates]));
    } catch (err) {
      if (active.current === run) setError(formatError(err));
    } finally {
      if (active.current === run) { setStatus(''); active.current = null; }
    }
  }, [connectionId, database, tab.schema]);

  useEffect(() => {
    void load();
    return () => { active.current?.abort(); active.current = null; };
  }, [load]);
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setViewport({
      width: entry.contentRect.width, height: entry.contentRect.height,
    }));
    observer.observe(board.current!);
    return () => observer.disconnect();
  }, []);

  const query = search.trim().toLowerCase();
  const matches = useMemo(() => {
    if (!query) return [];
    return selected.filter(t => t.label.toLowerCase().includes(query) ||
      graph.nodes.get(t.id)?.columns.some(c => c.name.toLowerCase().includes(query)));
  }, [query, selected, graph]);
  const hitIndex = matches.findIndex(entry => entry.id === hit);
  const locate = async (step: number) => {
    if (!matches.length || busy) return;
    const entry = matches[(hitIndex < 0 ? (step > 0 ? 0 : matches.length - 1)
      : (hitIndex + step + matches.length) % matches.length)];
    if (!graph.nodes.has(entry.id)) await load([entry]);
    setHit(entry.id);
    const position = layout.positions.get(entry.id);
    if (position) center(entry.id, position);
  };
  function center(id: string, position: Point) {
    const node = graph.nodes.get(id);
    const row = node && !node.label.toLowerCase().includes(query)
      ? node.columns.findIndex(c => c.name.toLowerCase().includes(query)) : -1;
    const offset = Math.max(0, HEADER_HEIGHT + (row + 1) * ROW_HEIGHT - viewport.height / 2);
    setHovered('');
    setZoom(1);
    setPan({ x: Math.round((viewport.width - CARD_WIDTH) / 2) - position.x, y: 40 - position.y - offset });
  }
  useEffect(() => {
    if (hit && !busy) {
      const position = layout.positions.get(hit);
      if (position) center(hit, position);
    }
  }, [hit, graph, busy]);

  const changeZoom = (next: number, x = viewport.width / 2, y = viewport.height / 2) => {
    const ratio = clampZoom(next) / zoom;
    setPan({ x: x - (x - pan.x) * ratio, y: y - (y - pan.y) * ratio });
    setZoom(clampZoom(next));
  };
  const exportGraph = async (format: 'Mermaid' | 'SVG') => {
    try {
      if (format === 'Mermaid') {
        await navigator.clipboard.writeText(mermaidEr(graph, scope));
        pushToast({ level: 'success', title: '已复制当前图的 Mermaid 代码' });
      } else {
        const theme = getComputedStyle(board.current!);
        const color = (name: string) => theme.getPropertyValue('--cb-' + name).trim();
        const svg = svgEr(graph, scope, layout, {
          canvas: color('canvas'), panel: color('panel'), heading: color('surface'), text: color('text'),
          secondary: color('secondary'), border: color('border-strong'), accent: color('accent'),
        });
        const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }));
        const link = document.createElement('a');
        link.href = url;
        link.download = scope.replace(/[^\p{L}\p{N}._-]/gu, '_') + '-er-diagram.svg';
        try { link.click(); } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
      }
    } catch (err) { pushToast({ level: 'error', title: format + ' 导出失败', detail: formatError(err) }); }
  };

  const hasData = graph.nodes.size > 0;
  const canExport = hasData && !busy && !error;
  const remaining = pending.length;
  const summary = graphSummary(graph, scope);
  const related = new Set([hovered]);
  const left = -pan.x / zoom, top = -pan.y / zoom;
  const right = left + viewport.width / zoom, bottom = top + viewport.height / zoom;
  const lines = graph.links.map((link, index) => {
    const { path, x1, x2, y1, y2, dx, title } = erLine(link, layout);
    const highlighted = hovered === link.from.id || hovered === link.to.id;
    if (highlighted) { related.add(link.from.id); related.add(link.to.id); }
    if (Math.max(x1, x2, dx) < left || Math.min(x1, x2, dx) > right ||
      Math.max(y1, y2) < top - 32 || Math.min(y1, y2) > bottom + 32) return null;
    return <path key={index} d={path} fill="none" stroke="var(--cb-accent)"
      strokeOpacity={hovered && !highlighted ? 0.2 : 0.85} strokeWidth={highlighted ? 2.5 : 1.6}
      markerEnd={'url(#' + marker + ')'} pointerEvents="stroke"><title>{title}</title></path>;
  });
  return (
    <div className="flex h-full flex-col bg-[var(--cb-canvas)] select-none">
      <div className="shrink-0 max-h-[48%] overflow-auto px-3 py-2 border-b border-[var(--cb-border)] bg-[var(--cb-panel)] text-xs">
        <div className="cbui-row">
          {schemas.length > 0 && <Select aria-label="关系图 Schema" className="max-w-44" size="sm" disabled={busy}
            value={schema} onChange={e => { setSchema(e.target.value); reset(); setMoved(new Map()); }}>
            <option value="">全部 Schema</option>
            {schemas.map(value => <option key={value} value={value}>{value}</option>)}
          </Select>}
          <Input size="sm" className="max-w-48" value={search} type="search" aria-label="关系图搜索"
            placeholder="表名、Schema 或已读取列" onChange={e => { setSearch(e.target.value); setHit(''); }}
            onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void locate(e.shiftKey ? -1 : 1); }} />
          {!!search.trim() && <>
            <span role="status">{matches.length ? (hitIndex + 1) + ' / ' + matches.length : '无匹配'}</span>
            <Button size="sm" disabled={busy || !matches.length} aria-label="上一个匹配" onClick={() => locate(-1)}><ArrowUp/></Button>
            <Button size="sm" disabled={busy || !matches.length} aria-label="下一个匹配" onClick={() => locate(1)}><ArrowDown/></Button>
          </>}
          <Button size="sm" className="ml-auto" aria-label="缩小" onClick={() => changeZoom(zoom - 0.12)}><ZoomOut/></Button>
          <span className="w-10 text-center">{Math.round(zoom * 100)}%</span>
          <Button size="sm" aria-label="放大" onClick={() => changeZoom(zoom + 0.12)}><ZoomIn/></Button>
          <Button size="sm" title="重置视图" aria-label="重置视图" onClick={reset}><Maximize2/></Button>
          <Button size="sm" onClick={() => { setMoved(new Map()); reset(); }}><LayoutGrid/>自动排布</Button>
          <Button size="sm" disabled={!canExport} onClick={() => exportGraph('Mermaid')}><Copy/>Mermaid</Button>
          <Button size="sm" disabled={!canExport} onClick={() => exportGraph('SVG')}><Download/>导出 SVG</Button>
          <Button size="sm" title="刷新全部表目录" aria-label="刷新全部表目录" disabled={busy} onClick={() => load()}><RefreshCw/></Button>
        </div>
        <div className="cbui-row mt-2">
          <span role="status" className="break-all text-[var(--cb-secondary)]">{busy ? status : summary}</span>
          {busy ? <Button size="sm" disabled={!catalog.length || status === '等待当前读取完成…'}
            onClick={() => { active.current?.abort(); setStatus('等待当前读取完成…'); }}>停止后续读取</Button> : <>
            {!!remaining && <Button size="sm" onClick={() => load(pending.slice(0, ER_BATCH))}>继续读取 {Math.min(ER_BATCH, remaining)} 张</Button>}
            {remaining > ER_BATCH && <Button size="sm" onClick={() => load(pending)}>读取剩余 {remaining} 张</Button>}
            {!!graph.failed.length && <Button size="sm" onClick={() => load(graph.failed.map(f => f.entry))}>重试失败项</Button>}
          </>}
        </div>
        {error && <Alert className="mt-2" tone="danger">加载失败，请刷新表目录。{error}</Alert>}
        {!busy && (remaining > 0 || graph.failed.length > 0 || graph.unresolved.length > 0) && <details className="mt-2 text-[var(--cb-warning)]">
          <summary className="cursor-pointer">图中仅含已读取的表和已解析的关系，导出范围相同。查看遗漏明细</summary>
          <ul className="my-1 select-text break-all">
            {graph.failed.map(({ entry, error }) => <li key={entry.id}>{entry.label} · {error}</li>)}
            {graph.unresolved.map((label, i) => <li key={i}>{label}</li>)}
            {!!remaining && <li>待读取 {remaining} 张，可按表名搜索并按回车读取目标表。</li>}
          </ul>
        </details>}
      </div>
      <div ref={board} className="flex-1 min-h-0 relative overflow-hidden cursor-grab active:cursor-grabbing"
        onWheel={e => {
          setHovered('');
          if (e.ctrlKey) {
            const rect = e.currentTarget.getBoundingClientRect();
            changeZoom(zoom + (e.deltaY < 0 ? 0.1 : -0.1), e.clientX - rect.left, e.clientY - rect.top);
          } else setPan({ x: pan.x - e.deltaX, y: pan.y - e.deltaY });
        }}
        onPointerDown={e => {
          if (e.button !== 0 || (e.target as Element).closest('button')) return;
          const id = (e.target as Element).closest<HTMLElement>('[data-handle]')?.dataset.handle;
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = { id, start: { x: e.clientX, y: e.clientY }, initial: id ? layout.positions.get(id)! : pan };
        }}
        onLostPointerCapture={() => { drag.current = null; }}
        onPointerMove={e => {
          const move = drag.current;
          if (!move) return;
          const scale = move.id ? zoom : 1;
          const x = Math.round(move.initial.x + (e.clientX - move.start.x) / scale);
          const y = Math.round(move.initial.y + (e.clientY - move.start.y) / scale);
          if (!move.id) setPan({ x, y });
          else setMoved(new Map(moved).set(move.id, { x: Math.max(8, x), y: Math.max(40, y) }));
        }}>
        {!hasData && <div className="flex h-full items-center justify-center text-[var(--cb-secondary)] text-sm">
          {busy ? status : error ? '未能读取关系图' : graph.failed.length ? '请查看失败明细并重试。'
            : remaining ? '继续读取表结构，或搜索表名后按回车。' : '当前范围没有可见的数据表。'}
        </div>}
        {hasData && <div className="absolute origin-top-left" style={{
          transform: `translate(${pan.x}px,${pan.y}px) scale(${zoom})`,
          width: layout.width, height: layout.height,
        }}>
          <svg width={layout.width} height={layout.height} className="absolute inset-0">
            <defs><marker id={marker} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
              <path d="M0 0 L10 5 L0 10Z" fill="var(--cb-accent)" />
            </marker></defs>
            {lines}
          </svg>
          {Array.from(graph.nodes.values(), node => {
            const pos = layout.positions.get(node.id)!;
            if (pos.x + CARD_WIDTH < left || pos.x > right || pos.y + cardHeight(node) < top || pos.y > bottom) return null;
            const focused = hit === node.id;
            const match = query && node.label.toLowerCase().includes(query);
            const firstRow = Math.max(0, Math.floor((top - pos.y - HEADER_HEIGHT) / ROW_HEIGHT));
            const lastRow = Math.max(0, Math.ceil((bottom - pos.y - HEADER_HEIGHT) / ROW_HEIGHT));
            const foreign = new Set(node.foreignKeys.map(fk => fk.column));
            const open = (kind: 'sql-table' | 'sql-designer') => openTab({
              kind, title: (kind === 'sql-designer' ? '设计 · ' : '') + node.label,
              connectionId, dbType: tab.dbType, database, schema: node.schema, table: node.table,
            }, true);
            return <div key={node.id} data-er-card="true" onMouseEnter={() => setHovered(node.id)}
              onMouseLeave={() => setHovered('')}
              style={{ left: pos.x, top: pos.y, width: CARD_WIDTH, height: cardHeight(node),
                opacity: hovered && !related.has(node.id) ? 0.5 : 1,
                borderColor: focused || match || hovered === node.id ? 'var(--cb-accent)' : 'var(--cb-border-strong)',
                outline: focused ? '2px solid var(--cb-accent)' : undefined }}
              className="absolute rounded-md border bg-[var(--cb-panel)] overflow-hidden text-xs">
              <div data-handle={node.id} style={{ height: HEADER_HEIGHT }}
                className="flex items-center gap-1 px-2 bg-[var(--cb-surface)] border-b border-[var(--cb-border)] cursor-move">
                <strong className="truncate mr-auto" title={node.label}>{node.label}</strong>
                <Button size="sm" variant="ghost" title="打开表数据" aria-label={'打开表数据 ' + node.label} onClick={() => open('sql-table')}><Table2/></Button>
                <Button size="sm" variant="ghost" title="设计表结构" aria-label={'设计表结构 ' + node.label} onClick={() => open('sql-designer')}><Wrench/></Button>
              </div>
              {node.columns.slice(firstRow, lastRow).map((column, i) => {
                return <div key={column.name} title={column.name + ' · ' + column.type}
                  style={{ height: ROW_HEIGHT, top: HEADER_HEIGHT + (firstRow + i) * ROW_HEIGHT,
                    background: query && column.name.toLowerCase().includes(query) ? 'var(--cb-active)' : undefined }}
                  className="absolute inset-x-0 flex items-center gap-1.5 px-2 hover:bg-[var(--cb-hover)]">
                  {column.primaryKey && <KeyRound aria-label="主键" size={13} className="shrink-0 text-[var(--cb-warning)]"/>}
                  {foreign.has(column.name) && <Link2 aria-label="外键" size={13} className="shrink-0 text-[var(--cb-accent)]"/>}
                  <span className="truncate mr-auto">{column.name}</span>
                  <span className="max-w-[44%] truncate text-[var(--cb-secondary)]">{column.type}</span>
                </div>;
              })}
            </div>;
          })}
        </div>}
      </div>
    </div>
  );
}
