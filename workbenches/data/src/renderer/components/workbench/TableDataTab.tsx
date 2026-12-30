import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown, ArrowLeftRight, ArrowUp, Check, ChevronLeft, ChevronRight, Code2, Copy, DatabaseZap, Download, Filter,
  KeyRound, ListFilter, Loader2, Plus, Redo2, RefreshCw, Replace, RotateCcw, Search, Trash2, Undo2, Upload, Wrench,
} from 'lucide-react';
import type { TableDataResponse } from '@host/src/shared/types/database';
import type { TransferMapping } from '@host/src/shared/types/transfer';
import type { WorkspaceTab } from '@host/src/shared/types/workspace';
import { formatCellValue, formatDuration, formatError } from '@host/src/shared/utils/formatters';
import { buildMutationSql, isSqlDb } from '@host/src/shared/utils/sqlUtils';
import type { FilterGroup } from '../../../shared/utils/gridFilters';
import { Alert, Button, Dialog, DialogBody, DialogFooter } from '@host/src/renderer/design-system/index';
import { getApi } from '@host/src/renderer/services/api';
import { continueWorkspaceClose, useAppStore } from '@host/src/renderer/store/useAppStore';
import { ExportModal } from '../modals/ExportModal';
import { ImportModal } from '../modals/ImportModal';
import { GridChangeDialog } from './GridChangeDialog';
import { GridBatchDialog } from './GridBatchDialog';
import { GridFilterDialog } from './GridFilterDialog';
import { GridPageFind } from './GridPageFind';
import { localGrid, type LocalGridFilter } from './localGrid';
import { PluginSnapshotDialog } from './PluginSnapshotDialog';
import {snapshotLimits} from '@host/src/shared/types/pluginSnapshot';
import {usePluginResult} from './usePluginResult';
import { RowComparisonDialog } from './RowComparisonDialog';
import { TransferDialog, transferEngine } from './TransferDialog';
import {
  applyCellEdit, editDraft, emptyDraftHistory, gridChanges, hasCellEdit, redoDraft, revertChange, undoDraft,
  type CellEditor, type GridDraft,
} from './gridDraft';

interface View {
  page: number;
  pageSize: number;
  sortCol?: string;
  sortDir: 'ASC' | 'DESC';
  appliedWhere: string;
  filters?: FilterGroup;
}

const emptyFind:LocalGridFilter={query:'',field:'',sort:'',value:''};

type NextAction =
  | { kind: 'load'; label: string; view: View }
  | { kind: 'discard' | 'import' | 'tab' | 'window' | 'reload'; label: string };

export const TableDataTab: React.FC<{ tab: WorkspaceTab }> = ({ tab }) => {
  const settings = useAppStore(s => s.settings);
  const openTab = useAppStore(s => s.openTab);
  const updateTab = useAppStore(s => s.updateTab);
  const refreshSchema = useAppStore(s => s.refreshSchema);
  const pushToast = useAppStore(s => s.pushToast);
  const closeRequest = useAppStore(s => s.gridCloseRequest?.id === tab.id ? s.gridCloseRequest : undefined);
  const cancelGridClose = useAppStore(s => s.cancelGridClose);
  const connection = useAppStore(s => s.connections.find(c => c.id === tab.connectionId));
  const connected = useAppStore(s => s.statuses[tab.connectionId]?.status === 'connected');
  const database = tab.database || '';
  const table = tab.table || '';
  const initialView = useRef<View>({
    page: 1, pageSize: settings.defaultPageSize || 100, appliedWhere: '', sortDir: 'ASC',
  });
  const [snapshot, setSnapshot] = useState<{
    data: TableDataResponse; view: View; revision?: string;
  }>();
  const data = snapshot?.data;
  const view = snapshot?.view ?? initialView.current;
  const { page, pageSize, sortCol, sortDir, appliedWhere } = view;
  const [whereInput, setWhereInput] = useState('');
  const [history, setHistory] = useState(emptyDraftHistory);
  const draft = history.current;
  const { editedCells, newRows, deletedRowIdxs } = draft;
  const [selectedRowIdxs, setSelectedRowIdxs] = useState<Set<number>>(new Set());
  const [editingCell, setEditingCell] = useState<CellEditor | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);
  const [find,setFind]=useState<LocalGridFilter>();
  const findInput=useRef<HTMLInputElement>(null);
  const findButton=useRef<HTMLButtonElement>(null);
  const endFind=()=>{
    setFind(undefined);
    findButton.current?.focus();
  };
  const [compareOpen, setCompareOpen] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [transferOpen, setTransferOpen] = useState(false);
  const [batchOpen, setBatchOpen] = useState(false);
  const [transferMapping, setTransferMapping] = useState<TransferMapping[]>();
  const [exportOpen, setExportOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [commitError, setCommitError] = useState('');
  const [next, setNext] = useState<NextAction>();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const request = useRef(0);
  const saving = useRef(false);
  const busy = loading || committing;
  useEffect(()=>{
    if (busy || !data?.columns.length || editingCell) return;
    const focusFind=(e:KeyboardEvent)=>{
      if (e.defaultPrevented || e.isComposing || e.altKey || e.shiftKey || !(e.ctrlKey || e.metaKey) ||
          e.key.toLowerCase()!=='f' || document.querySelector('dialog[open]')) return;
      const state=useAppStore.getState();
      if (state.activeTabId!==tab.id || state.page!=='workbench' || state.agentPanelOpen ||
          (e.target!==findInput.current && e.target instanceof Element &&
            e.target.closest('input,textarea,select,[contenteditable]'))) return;
      e.preventDefault();
      if (findInput.current) findInput.current.select();
      else setFind(emptyFind);
    };
    window.addEventListener('keydown',focusFind);
    return ()=>window.removeEventListener('keydown',focusFind);
  },[busy,data,editingCell,tab.id]);
  const changedConnection = snapshot && snapshot.revision !== connection?.updatedAt;
  const readOnlyReason = !connected ? '连接已断开，请先重新连接'
    : changedConnection ? '连接配置已更改，请重新加载'
    : connection?.readOnly ? '连接已启用只读模式'
    : data?.mutationReadOnlyReason || (data && !data.columns.some(c => c.primaryKey) ? '缺少可靠的主键' : '');
  const editable = Boolean(data && !busy && !readOnlyReason && !loadError);
  const setDraft = (update: (current: GridDraft) => GridDraft) => {
    setHistory(prev => editDraft(prev, update));
    setCommitError('');
  };
  const moveHistory = useCallback((redo: boolean) => {
    setHistory(redo ? redoDraft : undoDraft);
    setCommitError('');
  }, []);

  useEffect(() => {
    if (busy || previewOpen || editingCell || (!history.past.length && !history.future.length)) return;
    const handleKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.defaultPrevented ||
          document.querySelector('dialog[open]') ||
          (event.target instanceof Element && event.target.closest('input,textarea,select,[contenteditable]'))) return;
      const state = useAppStore.getState();
      if (state.activeTabId !== tab.id || state.page !== 'workbench' || state.agentPanelOpen) return;
      const key = event.key.toLowerCase();
      if (key !== 'z' && key !== 'y') return;
      event.preventDefault();
      moveHistory(key === 'y' || event.shiftKey);
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [busy, previewOpen, editingCell, history.past.length, history.future.length, tab.id, moveHistory]);

  // Never publish new page numbers or export filters until the matching rows arrive.
  const loadData = useCallback(async (target: View, replaceWhere = false) => {
    const ticket = ++request.current;
    const revision = useAppStore.getState().connections.find(c => c.id === tab.connectionId)?.updatedAt;
    setLoading(true);
    try {
      const result = await getApi().sql.getTableData({
        connectionId: tab.connectionId, database, schema: tab.schema, table,
        page: target.page, pageSize: target.pageSize, sortColumn: target.sortCol,
        sortDirection: target.sortDir, whereClause: target.appliedWhere || undefined,
      });
      if (ticket !== request.current) return;
      initialView.current = target;
      setSnapshot({ data: result, view: target, revision });
      setFind(undefined);
      if (replaceWhere) setWhereInput(target.appliedWhere);
      setHistory(emptyDraftHistory());
      setSelectedRowIdxs(new Set());
      setLoadError('');
    } catch (err) {
      if (ticket === request.current) setLoadError(formatError(err));
    } finally {
      if (ticket === request.current) setLoading(false);
    }
  }, [tab.connectionId, database, tab.schema, table]);

  useEffect(() => {
    void loadData(initialView.current);
    return () => { request.current++; };
  }, [loadData]);

  const changes = useMemo(() => data ? gridChanges(data, draft) : [], [data, draft]);
  // Only presentation order changes. Selection, drafts and mutations always use snapshot indices.
  const fields=useMemo(()=>data?.columns.map(c=>c.name)??[],[data]);
  const {indices,values}=useMemo(()=>data && find ? localGrid(data.rows,fields,find)
    : {indices:data?.rows.map((_,i)=>i)??[],values:[]},[data,fields,find]);
  const visible=useMemo(()=>new Set(indices),[indices]);
  const visibleSelected=indices.reduce((n,i)=>n+Number(selectedRowIdxs.has(i)),0);
  const hiddenSelected=selectedRowIdxs.size-visibleSelected;
  const hiddenChanges=changes.filter(c=>c.mutation.type!=='insert' && !visible.has(c.rowIdx)).length;
  const displaySort=find?.sort?find.field:sortCol;
  const ascending=find?.sort?find.sort==='asc':sortDir==='ASC';
  const stagedMutations = useMemo(() => changes.map(c => c.mutation), [changes]);
  const hasPending = stagedMutations.length > 0;
  const dirty = hasPending || Boolean(editingCell && hasCellEdit(editingCell));
  const transferIssue = !connected || changedConnection || loadError || !data ? '请刷新源表后再传输'
    : dirty ? '请先提交或放弃暂存的修改'
    : whereInput.trim() !== appliedWhere ? '请先应用或清除未生效的筛选条件'
    : selectedRowIdxs.size ? '传输整表或全部匹配行，请先取消勾选'
    : !data.columns.some(c => c.primaryKey) ? '跨库传输需要完整主键' : '';
  useLayoutEffect(() => {
    updateTab(tab.id, { dirty });
    if (!dirty && useAppStore.getState().gridCloseRequest?.id === tab.id) cancelGridClose();
  }, [dirty, tab.id, updateTab, cancelGridClose]);

  const stagedSqlPreview = useMemo(() => {
    const dialect = tab.dbType;
    if (!previewOpen || !isSqlDb(dialect)) return [];
    return stagedMutations.map(m => buildMutationSql(m, table, dialect, database, tab.schema));
  }, [previewOpen, stagedMutations, table, tab.dbType, database, tab.schema]);

  const cancelAction = () => {
    if (saving.current) return;
    setNext(undefined);
    if (closeRequest) cancelGridClose();
  };
  const action: NextAction | undefined = dirty && closeRequest
    ? { kind: closeRequest.target, label: { window: '关闭窗口', tab: '关闭标签页', reload: '重新加载工作台' }[closeRequest.target] }
    : next;

  function clearDraft() {
    setHistory(emptyDraftHistory());
    setEditingCell(null);
    setCommitError('');
    setPreviewOpen(false);
    updateTab(tab.id, { dirty: false });
  }

  function proceed(target: NextAction) {
    setNext(undefined);
    if (closeRequest) cancelGridClose();
    if (target.kind === 'load') void loadData(target.view, target.view.appliedWhere !== appliedWhere);
    if (target.kind === 'import') setImportOpen(true);
    if (target.kind === 'tab') useAppStore.getState().closeTab(tab.id);
    if (target.kind === 'window' || target.kind === 'reload') {
      continueWorkspaceClose(target.kind);
    }
  }

  const navigate = (target: NextAction) => {
    if (busy || saving.current) return;
    if (dirty) setNext(target);
    else proceed(target);
  };
  const reload = (label: string, patch: Partial<View> = {}) =>
    navigate({ kind: 'load', view: { ...view, ...patch }, label });
  const filter = () => reload('筛选', {
    page: 1, appliedWhere: whereInput.trim(), filters: appliedWhere === whereInput.trim() ? view.filters : undefined,
  });
  const handleSort = (name: string) => {
    const same = name === sortCol;
    reload('排序', {
      page: 1, sortCol: same && sortDir === 'DESC' ? undefined : name,
      sortDir: same && sortDir === 'ASC' ? 'DESC' : 'ASC',
    });
  };

  const handleAddRow = () => {
    if (!editable || !data) return;
    const blank = Object.fromEntries(data.columns.filter(c => !c.autoIncrement)
      .map(c => [c.name, c.nullable ? null : '']));
    setDraft(prev => ({ ...prev, newRows: [...prev.newRows, blank] }));
  };

  const handleMarkDeleteSelected = () => {
    if (!editable || !selectedRowIdxs.size) return;
    setDraft(prev => {
      const deleted = new Set(prev.deletedRowIdxs);
      const restore = [...selectedRowIdxs].every(i => deleted.has(i));
      for (const i of selectedRowIdxs) {
        if (restore) deleted.delete(i);
        else deleted.add(i);
      }
      return { ...prev, deletedRowIdxs: deleted };
    });
    setSelectedRowIdxs(new Set());
  };

  const copySelection = async () => {
    if (!data || !selectedRowIdxs.size) return;
    const rows = data.rows.filter((_, i) => selectedRowIdxs.has(i));
    try {
      await navigator.clipboard.writeText(rows.map(row =>
        data.columns.map(col => formatCellValue(row[col.name]).text).join('\t')
      ).join('\n'));
      pushToast({ level: 'info', title: `已复制 ${rows.length} 行原始数据` });
    } catch (err) {
      pushToast({ level: 'error', title: '复制失败', detail: formatError(err) });
    }
  };

  const commitInlineEdit = (setNull = false) => {
    if (!editingCell || !data || saving.current) return;
    setDraft(prev => applyCellEdit(data, prev, editingCell, setNull));
    setEditingCell(null);
  };

  const editorInput = (editor: CellEditor, nullable: boolean) => (
    <input
      autoFocus value={editor.draft} aria-label={`编辑 ${editor.colName}`}
      title={nullable ? 'Ctrl+Delete 设为 NULL，Esc 取消' : 'Esc 取消'}
      onChange={e => setEditingCell({ ...editor, draft: e.target.value, touched: true })}
      onBlur={() => commitInlineEdit()}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === 'Enter') commitInlineEdit();
        if (e.key === 'Escape') setEditingCell(null);
        if (nullable && e.ctrlKey && e.key === 'Delete') {
          e.preventDefault();
          commitInlineEdit(true);
        }
      }}
      className="w-full min-w-20 px-1.5 py-0.5 rounded bg-[var(--cb-input)] border border-[var(--cb-focus)] text-xs text-[var(--cb-text)]"
    />
  );

  const handleCommitChanges = async (after?: NextAction) => {
    if (!editable || saving.current || !stagedMutations.length) return;
    saving.current = true;
    setCommitting(true);
    setCommitError('');
    try {
      const result = await getApi().sql.applyMutations({
        connectionId: tab.connectionId, database, schema: tab.schema, table, mutations: stagedMutations,
      });
      if (!result.success) throw new Error(result.error || '提交失败，请核对原值后再试。');
      if (result.affectedRows !== stagedMutations.length) throw new Error('影响行数与预期不符，请先核对数据库记录。');
      // Invalidate the old snapshot immediately. A failed readback must never resubmit committed rows.
      clearDraft();
      setSnapshot(undefined);
      setSelectedRowIdxs(new Set());
      pushToast({ level: 'success', title: `已提交 ${stagedMutations.length} 项变更，影响 ${result.affectedRows} 行` });
      void refreshSchema(tab.connectionId,false,'automatic');
      if (after) proceed(after);
      if (!after || after.kind === 'import' || after.kind === 'window' || after.kind === 'reload') void loadData(view);
    } catch (err) {
      setCommitError(formatError(err));
      setPreviewOpen(false);
      setNext(undefined);
      if (useAppStore.getState().gridCloseRequest?.id === tab.id) cancelGridClose();
    } finally {
      saving.current = false;
      setCommitting(false);
    }
  };

  const totalPages = data ? Math.max(1, Math.ceil(data.totalRows / pageSize)) : 1;
  const resultView=usePluginResult({connectionId:tab.connectionId,columns:data?.columns??[],
    source:busy||changedConnection||loadError||dirty||hiddenSelected?undefined:data?.snapshotSource,
    rows:visibleSelected && visibleSelected<=snapshotLimits.rows?indices.filter(i=>selectedRowIdxs.has(i)):[]});
  if(resultView.panel)return resultView.panel;

  return (
    <div className="h-full flex flex-col bg-[var(--cb-canvas)]">
      <div className="shrink-0 flex flex-wrap items-center gap-1.5 px-3 py-2 border-b border-[var(--cb-border)] bg-[var(--cb-panel)]">
        <Button size="sm" disabled={busy} onClick={() => reload('刷新数据')} title="刷新数据" aria-label="刷新数据">
          <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
        </Button>
        <form onSubmit={e => { e.preventDefault(); filter(); }}
          className="flex items-center min-w-0 rounded-md bg-[var(--cb-input)] border border-[var(--cb-border)] focus-within:border-[var(--cb-focus)] overflow-hidden">
          <label className="min-w-0 flex items-center gap-1 pl-2 font-mono-code text-xs text-[var(--cb-accent)]">
            <Filter size={13} /> WHERE
            <input aria-label="WHERE" value={whereInput} disabled={busy} onChange={e => setWhereInput(e.target.value)}
              placeholder="status = 'completed' AND total > 1000"
              className="w-56 min-w-0 px-2 py-1 bg-transparent text-[var(--cb-text)] placeholder:text-[var(--cb-muted)]" />
          </label>
          <Button type="submit" variant="ghost" size="sm" disabled={busy}>筛选</Button>
        </form>
        <Button size="sm" onClick={() => setFilterOpen(true)} disabled={busy || !data?.columns.length}
          aria-label="组合筛选" title="组合筛选">
          <ListFilter size={14} />{view.filters?.rules.length}
        </Button>
        <Button ref={findButton} size="sm" disabled={busy || !data?.columns.length} aria-expanded={!!find}
          title="查找、筛选和排序本页原值 (Ctrl+F)" onClick={()=>find?endFind():setFind(emptyFind)}>
          <Search size={14} />本页查找
        </Button>
        {appliedWhere && (
          <Button size="sm" disabled={!editable || dirty || !!selectedRowIdxs.size || whereInput.trim() !== appliedWhere}
            title={dirty ? '请先处理暂存的修改' : selectedRowIdxs.size ? '请先取消勾选，批改范围包含全部匹配行'
              : whereInput.trim() !== appliedWhere ? '请先应用当前条件' : '按完整主键核对全部匹配行'}
            onClick={() => setBatchOpen(true)}>
            <Replace size={14} />按条件批改
          </Button>
        )}
        <Button size="sm" disabled={!editable} onClick={handleAddRow}><Plus size={14} />新增行</Button>
        <Button size="sm" disabled={!editable || !selectedRowIdxs.size} onClick={handleMarkDeleteSelected}>
          <Trash2 size={14} />
          {selectedRowIdxs.size && [...selectedRowIdxs].every(i => deletedRowIdxs.has(i)) ? '撤销删除' : '标记删除'}
          {selectedRowIdxs.size > 0 && ` (${selectedRowIdxs.size})`}
        </Button>
        <Button size="sm" disabled={busy || !selectedRowIdxs.size} onClick={copySelection}
          title="复制选中行的原始数据" aria-label="复制选中行">
          <Copy size={14} />
        </Button>
        <Button size="sm" disabled={!data || busy || !connected || !!changedConnection || !!loadError || dirty}
          title={dirty ? '请先提交或放弃暂存修改' : '向隔离工具发送快照，或授权一次只读查询'} onClick={() => setSharing(true)}>
          工具快照
        </Button>
        {resultView.picker}
        {!!(history.past.length || history.future.length) && (
          <div className="flex items-center gap-1">
            <Button size="sm" variant="ghost" disabled={busy || !history.past.length}
              aria-label="撤销" title="撤销 (Ctrl+Z)" onClick={() => moveHistory(false)}><Undo2 size={14} /></Button>
            <Button size="sm" variant="ghost" disabled={busy || !history.future.length}
              aria-label="重做" title="重做 (Ctrl+Y)" onClick={() => moveHistory(true)}><Redo2 size={14} /></Button>
          </div>
        )}
        {hasPending && (
          <>
            <Button size="sm" disabled={busy} onClick={() => setPreviewOpen(true)}>
              <Code2 size={14} />预览 SQL ({stagedMutations.length})
            </Button>
            <Button size="sm" variant="primary" busy={committing} disabled={!editable}
              onClick={() => hiddenChanges ? setPreviewOpen(true) : handleCommitChanges()}>
              <Check size={14} />提交变更
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} title="放弃所有未提交的更改" aria-label="放弃所有未提交的更改"
              onClick={() => navigate({ kind: 'discard', label: '放弃变更' })}>
              <RotateCcw size={14} />
            </Button>
          </>
        )}
        <div className="flex flex-wrap items-center ml-auto">
          <Button variant="ghost" size="sm" onClick={() => openTab({
            kind: 'sql-designer', title: `设计 · ${table}`, connectionId: tab.connectionId,
            dbType: tab.dbType, database, schema: tab.schema, table,
          }, true)}>
            <Wrench size={14} />表结构 / DDL
          </Button>
          <Button size="sm" variant="ghost" disabled={busy || !connected || Boolean(changedConnection)}
            onClick={() => setCompareOpen(true)}>
            <ArrowLeftRight size={14} />对比表数据
          </Button>
          {transferEngine(tab.dbType) && (
            <Button size="sm" variant="ghost" disabled={busy || !!transferIssue} title={transferIssue || '复制到其他连接中的已有表'}
              onClick={() => setTransferOpen(true)}>
              <DatabaseZap size={14} />跨库传输
            </Button>
          )}
          <Button variant="ghost" size="sm" disabled={busy || !connected || Boolean(changedConnection)}
            onClick={() => navigate({ kind: 'import', label: '导入数据' })}>
            <Upload size={14} />{connection?.readOnly ? '核对' : '导入'}
          </Button>
          <Button variant="ghost" size="sm" disabled={busy || !data || !!loadError || !connected || Boolean(changedConnection)}
            onClick={() => setExportOpen(true)}>
            <Download size={14} />导出
          </Button>
        </div>
      </div>

      {find && data && <GridPageFind input={findInput} fields={fields} options={values} current={find}
        update={setFind} close={endFind} disabled={busy} count={indices.length} total={data.rows.length}
        hiddenSelected={hiddenSelected} hiddenChanges={hiddenChanges}
        clearHidden={()=>setSelectedRowIdxs(new Set(indices.filter(i=>selectedRowIdxs.has(i))))} />}
      {readOnlyReason && <Alert tone="info">只读 · {readOnlyReason}。可选择行复制。</Alert>}
      {loadError && <Alert tone="danger">加载失败，{loadError}。{data ? '当前仍显示上次读取的记录。' : ''}请刷新重试。</Alert>}
      {commitError && <Alert tone="danger">变更未确认，草稿已保留。{commitError}</Alert>}

      <div className="flex-1 min-h-0 overflow-auto relative" aria-busy={loading}>
        {loading && !data ? (
          <div className="h-full flex items-center justify-center gap-2 text-xs text-[var(--cb-muted)]">
            <Loader2 className="w-4 h-4 animate-spin text-[var(--cb-accent)]" />读取表数据中…
          </div>
        ) : data ? (
          <table className="w-full border-collapse text-xs font-mono-code">
            <thead className="sticky top-0 z-10 bg-[var(--cb-surface)]">
              <tr>
                <th className="w-9 px-2 py-2 border-b border-r border-[var(--cb-border)] text-center">
                  <input type="checkbox" aria-label={find?'选择本页可见行':'选择当前页全部行'}
                    disabled={!indices.length || busy} checked={indices.length>0 && visibleSelected===indices.length}
                    ref={box=>{if(box)box.indeterminate=visibleSelected>0 && visibleSelected<indices.length;}}
                    onChange={e => {
                      const selected=new Set(selectedRowIdxs);
                      for (const i of indices) {
                        if (e.target.checked) selected.add(i);
                        else selected.delete(i);
                      }
                      setSelectedRowIdxs(selected);
                    }} />
                </th>
                <th className="w-10 px-2 py-1 text-right text-[var(--cb-muted)] border-b border-r border-[var(--cb-border)]">#</th>
                {data.columns.map(col => (
                  <th key={col.name} aria-sort={displaySort === col.name ? ascending ? 'ascending' : 'descending' : 'none'}
                    className="border-b border-r border-[var(--cb-border)] hover:bg-[var(--cb-hover)] whitespace-nowrap">
                    <button className="w-full px-3 py-1.5 flex items-center gap-1.5" disabled={busy}
                      title={find?'点击按数据库排序，重新读取后退出本页查找':undefined} onClick={() => handleSort(col.name)}>
                      {col.primaryKey && <KeyRound size={13} className="text-[var(--cb-warning)] shrink-0" aria-label="主键" />}
                      <span className="font-semibold text-[var(--cb-text)]">{col.name}</span>
                      <span className="text-[10px] font-normal text-[var(--cb-muted)]">{col.type}</span>
                      {displaySort === col.name && (ascending ? <ArrowUp size={14} /> : <ArrowDown size={14} />)}
                    </button>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {newRows.map((nr, nrIdx) => (
                <tr key={`new-${nrIdx}`} className="bg-[var(--cb-success-bg)]">
                  <td className="px-2 py-1 border-b border-r border-[var(--cb-border)] text-center">
                    <button disabled={busy} onClick={() => setDraft(prev => ({
                      ...prev, newRows: prev.newRows.filter((_, i) => i !== nrIdx),
                    }))} title="移除新增行" aria-label="移除新增行" className="text-[var(--cb-danger)]">
                      <Trash2 size={13} />
                    </button>
                  </td>
                  <td className="px-2 py-1 text-right text-[10px] text-[var(--cb-success)] font-semibold border-b border-r border-[var(--cb-border)]">NEW</td>
                  {data.columns.map(col => {
                    const isEditing = editingCell?.isNew && editingCell.rowIdx === nrIdx && editingCell.colName === col.name;
                    const cell = formatCellValue(nr[col.name]);
                    const text = cell.isNull ? '' : cell.text;
                    return (
                      <td key={col.name} onDoubleClick={() => {
                        if (editable) setEditingCell({ isNew: true, rowIdx: nrIdx, colName: col.name, draft: text, initialText: cell.isNull ? null : text });
                      }} className="px-3 py-1 border-b border-r border-[var(--cb-border)] max-w-[300px] truncate cursor-text">
                        {isEditing ? editorInput(editingCell, col.nullable) : col.autoIncrement && nr[col.name] === undefined ? (
                          <span className="text-[10px] italic text-[var(--cb-success)]">(AUTO)</span>
                        ) : cell.isNull ? (
                          <span className="text-[10px] italic text-[var(--cb-muted)]">NULL</span>
                        ) : cell.text}
                      </td>
                    );
                  })}
                </tr>
              ))}
              {indices.map(rIdx => {
                const row=data.rows[rIdx];
                const isDeleted = deletedRowIdxs.has(rIdx);
                const rowEdits = editedCells[rIdx] || {};
                const selected = selectedRowIdxs.has(rIdx);
                const number = (page - 1) * pageSize + rIdx + 1;
                return (
                  <tr key={rIdx} className={isDeleted ? 'bg-[var(--cb-danger-bg)] line-through'
                    : selected ? 'bg-[var(--cb-active)]' : 'hover:bg-[var(--cb-hover)] even:bg-[var(--cb-stripe)]'}>
                    <td className="px-2 py-1 border-b border-r border-[var(--cb-border)] text-center">
                      <input type="checkbox" aria-label={`选择第 ${number} 行`} checked={selected} onChange={e => {
                        const selection = new Set(selectedRowIdxs);
                        if (e.target.checked) selection.add(rIdx);
                        else selection.delete(rIdx);
                        setSelectedRowIdxs(selection);
                      }} />
                    </td>
                    <td className="px-2 py-1 text-right text-[10px] text-[var(--cb-muted)] border-b border-r border-[var(--cb-border)] select-none">{number}</td>
                    {data.columns.map(col => {
                      const isEdited = Object.hasOwn(rowEdits, col.name);
                      const cell = formatCellValue(isEdited ? rowEdits[col.name] : row[col.name]);
                      const isEditing = editingCell && !editingCell.isNew && editingCell.rowIdx === rIdx && editingCell.colName === col.name;
                      const canEdit = editable && !isDeleted && !col.primaryKey;
                      const text = cell.isNull ? '' : cell.text;
                      const title = isEdited ? `原值：${formatCellValue(row[col.name]).text}\n新值：${cell.text}`
                        : col.primaryKey ? '主键列只读' : canEdit ? '双击行内编辑' : cell.text;
                      return (
                        <td key={col.name} title={title} onDoubleClick={() => {
                          if (canEdit) setEditingCell({ isNew: false, rowIdx: rIdx, colName: col.name, draft: text, initialText: cell.isNull ? null : text });
                        }}
                          className={`px-3 py-1 border-b border-r border-[var(--cb-border)] max-w-[320px] truncate whitespace-nowrap cursor-text select-text ${
                            isEdited ? 'bg-[var(--cb-warning-bg)] text-[var(--cb-warning)]' : ''
                          }`}>
                          {isEditing ? editorInput(editingCell, col.nullable) : cell.isNull ? (
                            <span className="text-[10px] italic px-1 rounded bg-[var(--cb-surface)] text-[var(--cb-muted)]">NULL</span>
                          ) : <span className={cell.isJson ? 'text-[var(--cb-info)]' : ''}>{cell.text}</span>}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
              {indices.length === 0 && (newRows.length === 0 || !!find) && (
                <tr><td colSpan={data.columns.length + 2} className="py-12 text-center text-xs text-[var(--cb-muted)]">
                  {data.rows.length?'本页没有匹配的行，请调整查找条件。':'暂无数据记录'}
                </td></tr>
              )}
            </tbody>
          </table>
        ) : null}
      </div>

      <div className="h-9 shrink-0 flex items-center justify-between px-3 border-t border-[var(--cb-border)] bg-[var(--cb-panel)] text-[11px] text-[var(--cb-secondary)]">
        <div className="flex items-center gap-3 min-w-0">
          <span className="shrink-0">共 {data?.totalRows ?? 0} 行</span>
          {data && <span className="text-[var(--cb-muted)]">耗时 {formatDuration(data.durationMs)}</span>}
          {editable && <span className="text-[var(--cb-muted)] truncate hidden md:inline">双击编辑非主键列，Ctrl+Delete 设为 NULL</span>}
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <select value={pageSize} aria-label="每页行数" disabled={busy}
            onChange={e => reload('更改每页行数', { pageSize: Number(e.target.value), page: 1 })}
            className="px-2 py-0.5 rounded bg-[var(--cb-input)] border border-[var(--cb-border)] text-[11px]">
            {[50, 100, 200, 500].map(n => <option key={n} value={n}>{n} 行/页</option>)}
          </select>
          <Button variant="ghost" size="sm" disabled={busy || page <= 1} aria-label="上一页"
            onClick={() => reload('翻页', { page: page - 1 })}><ChevronLeft size={16} /></Button>
          <span>{page} / {totalPages}</span>
          <Button variant="ghost" size="sm" disabled={busy || page >= totalPages} aria-label="下一页"
            onClick={() => reload('翻页', { page: page + 1 })}><ChevronRight size={16} /></Button>
        </div>
      </div>

      <Dialog open={!!action} title={`${action?.label} · ${table}`} width={470} onClose={cancelAction} initialFocusRef={cancelRef}>
        <DialogBody>
          <p className="break-all">{[connection?.name, database, tab.schema, table].filter(Boolean).join(' / ')}</p>
          <p>有 {stagedMutations.length} 项未提交的变更。放弃后无法恢复。</p>
          {hiddenChanges>0 && <Alert tone="warning">包括本页查找未显示的 {hiddenChanges} 项变更。</Alert>}
          {readOnlyReason && <Alert tone="warning">{readOnlyReason}</Alert>}
        </DialogBody>
        <DialogFooter>
          <Button ref={cancelRef} disabled={committing} onClick={cancelAction}>取消</Button>
          <Button variant="danger" disabled={committing} onClick={() => {
            if (!action || saving.current) return;
            clearDraft();
            proceed(action);
          }}>放弃变更</Button>
          {action?.kind !== 'discard' && (
            <Button variant="primary" busy={committing} disabled={!editable || !hasPending}
              onClick={() => handleCommitChanges(action)}>提交并继续</Button>
          )}
        </DialogFooter>
      </Dialog>
      {previewOpen && hasPending && (
        <GridChangeDialog target={[connection?.name, database, tab.schema, table].filter(Boolean).join(' / ')}
          changes={changes} statements={stagedSqlPreview} busy={committing}
          onRevert={(change, column) => {
            if (saving.current) return;
            setDraft(prev => revertChange(prev, change, column));
            if (changes.length === 1 && column === undefined) setPreviewOpen(false);
          }}
          onClose={() => setPreviewOpen(false)} onCommit={editable ? () => handleCommitChanges() : undefined} />
      )}
      {filterOpen && data && isSqlDb(tab.dbType) && (
        <GridFilterDialog columns={data.columns} dialect={tab.dbType} initial={view.filters}
          currentWhere={appliedWhere} onClose={() => setFilterOpen(false)}
          onApply={(where, filters) => {
            setFilterOpen(false);
            reload('组合筛选', { page: 1, appliedWhere: where, filters });
          }} />
      )}
      {resultView.dialog}
      {sharing && data && connected && !changedConnection && !dirty && !busy && !loadError && (
        <PluginSnapshotDialog source={data.snapshotSource} columns={data.columns} table={table}
          rows={[...selectedRowIdxs].sort((a, b) => a - b)} onClose={() => setSharing(false)} />
      )}
      {compareOpen && connection && isSqlDb(tab.dbType) && (
        <RowComparisonDialog source={{
          connectionId: tab.connectionId, connectionName: connection.name,
          database, schema: tab.schema, table, dialect: tab.dbType,
        }} onClose={() => setCompareOpen(false)} />
      )}
      {batchOpen && data && (
        <GridBatchDialog target={{ connectionId: tab.connectionId, database, schema: tab.schema, table }}
          revision={snapshot?.revision} columns={data.columns} where={appliedWhere} total={data.totalRows}
          onClose={() => setBatchOpen(false)} onApplied={count => {
            setBatchOpen(false);
            setSnapshot(undefined);
            pushToast({ level: 'success', title: '已批改 ' + count + ' 行' });
            void loadData(view);
          }} />
      )}
      {transferOpen && data && (
        <TransferDialog source={{ connectionId: tab.connectionId, database, schema: tab.schema, table }}
          columns={data.columns} revision={snapshot?.revision}
          matching={appliedWhere ? {
            whereClause: appliedWhere, sortColumn: sortCol, sortDirection: sortDir, totalRows: data.totalRows,
          } : undefined}
          remembered={transferMapping} onRemember={setTransferMapping} onClose={() => setTransferOpen(false)} />
      )}
      <ExportModal open={exportOpen} connectionId={tab.connectionId} dbType={tab.dbType} database={database}
        schema={tab.schema} tableOrCollection={table} currentRows={data?.rows}
        selectedRows={data?.rows.filter((_, i) => selectedRowIdxs.has(i))}
        matching={data && appliedWhere ? {
          whereClause: appliedWhere, sortColumn: sortCol, sortDirection: sortDir, totalRows: data.totalRows,
        } : undefined}
        onClose={() => setExportOpen(false)} />
      <ImportModal open={importOpen} connectionId={tab.connectionId} dbType={tab.dbType} database={database}
        readOnly={connection?.readOnly}
        schema={tab.schema} tableOrCollection={table} onImported={() => reload('重新加载')} onClose={() => setImportOpen(false)} />
    </div>
  );
};
