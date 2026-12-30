import React, { useLayoutEffect, useRef, useState } from 'react';
import { snapshotLimits, snapshotTools, type SnapshotPreview, type SnapshotRequest } from '@host/src/shared/types/pluginSnapshot';
import type { ScriptResult } from '@host/src/shared/types/pluginScript';
import { formatError } from '@host/src/shared/utils/formatters';
import { Alert, Button, Dialog, DialogBody, DialogFooter, Field, Select } from '@host/src/renderer/design-system/index';
import { getApi } from '@host/src/renderer/services/api';
import { useAppStore } from '@host/src/renderer/store/useAppStore';
import { ScriptOutput } from '@host/src/renderer/components/tools/ScriptRunner';
import {toolRevision} from '@host/src/shared/utils/binlogAnalysis';
import {toolViews} from '@host/src/shared/types/localTools';

interface Props {
  source?: string;
  columns: { name: string }[];
  rows: number[];
  table?: string;
  view?:{revision:string;id:string;accept:(result:ScriptResult)=>void};
  onClose(): void;
}

type Rule = SnapshotRequest['columns'][number]['rule'];

function revoke(token: string) {
  void getApi().plugins.revokeSnapshot(token).catch(() => {});
}

export function PluginSnapshotDialog({ source, columns, rows, table, onClose, view }: Props) {
  const installed = useAppStore(s => s.localTools);
  const [live, setLive] = useState(false);
  const [limit, setLimit] = useState(20);
  const tools = snapshotTools(installed).filter(t => view
    ? toolRevision(t)===view.revision && toolViews(t.extension,'result').some(v=>v.id===view.id)
    : !live || t.extension?.runtime.type !== 'pipeline');
  const [toolId, setToolId] = useState(tools.length === 1 ? tools[0].id : '');
  const tool = tools.find(item => item.id === toolId);
  const [schema, setSchema] = useState(!!table && !rows.length);
  const [rules, setRules] = useState(new Map<number, Rule>());
  const [includeNames, setIncludeNames] = useState(false);
  const [preview, setPreview] = useState<SnapshotPreview>();
  const [result, setResult] = useState<ScriptResult>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<string | null>(null);
  const epoch = useRef(0);
  const selection = rows.join(',');
  const selectionIssue = !live && !schema && rows.length > snapshotLimits.rows ? '请减少选择，每次最多传递 200 行。'
    : rules.size > snapshotLimits.columns ? '每次最多传递 32 列。' : '';

  function invalidate() {
    epoch.current++;
    if (pending.current) revoke(pending.current);
    pending.current = null;
  }
  function reset() {
    invalidate();
    setPreview(undefined);
    setResult(undefined);
    setBusy(false);
    setError('');
  }

  useLayoutEffect(() => {
    reset();
    return invalidate;
  }, [installed, source, selection]);

  async function review() {
    if (!tool?.scriptHash || !source || busy) return;
    const ticket = ++epoch.current;
    setBusy(true);
    setError('');
    try {
      const ref = { id: tool.id, version: tool.version, scriptHash: tool.scriptHash };
      const next = live ? await getApi().plugins.previewToolQuery({
        source, tool: ref, limit, columns: columns.flatMap((_, index) => rules.has(index) ? [index] : []),
      }) : await getApi().plugins.previewSnapshot({
        ...(view && {resultViewId:view.id}),
        source, kind: schema ? 'schema' : 'rows', rows: schema ? [] : rows, includeNames: !schema && includeNames,
        columns: columns.flatMap((_, index) => rules.has(index) ? [{ index, rule: rules.get(index)! }] : []),
        tool: ref,
      });
      if (ticket !== epoch.current) return revoke(next.token);
      if (live !== !!next.query || (live && (next.rowCount < 1 || next.rowCount > limit ||
          !Number.isSafeInteger(next.rowCount) || !next.text || next.columnCount > rules.size))) {
        revoke(next.token);
        return setError('授权范围与选择不符，请重新预览。');
      }
      pending.current = next.token;
      setPreview(next);
    } catch (err) {
      if (ticket === epoch.current) setError(formatError(err));
    } finally {
      if (ticket === epoch.current) setBusy(false);
    }
  }

  async function run() {
    if (!preview || busy || pending.current !== preview.token) return;
    const ticket = ++epoch.current;
    setBusy(true);
    try {
      const output = await getApi().plugins.runSnapshot(preview.token);
      if (ticket === epoch.current) {
        if(view)view.accept(output);
        else setResult(output);
      }
    } catch (err) {
      if (ticket === epoch.current) {
        setPreview(undefined);
        setError(formatError(err));
      }
    } finally {
      if (ticket === epoch.current) {
        pending.current = null;
        setBusy(false);
      }
    }
  }

  const close = () => { invalidate(); onClose(); };
  return <Dialog open title={result ? '工具输出' : preview ? live ? '核对只读查询' : '核对快照' :
    view ? '预览插件视图数据' : live ? '授权工具查询当前表' : '发送快照到工具'} width={620} onClose={close}>
    <DialogBody>
      {preview ? <>
        <p className="break-all">{preview.target}</p>
        <div className="break-all text-xs text-[var(--cb-secondary)]">
          {preview.recipients.map((name, i) => <p key={i}>{name}</p>)}
        </div>
        {result ? <div className="qs-result"><ScriptOutput value={result} /></div> : <>
          {live ? <>
            <Alert tone="warning">查询整表范围内最多 {preview.rowCount} 行、{preview.columnCount} 列的最新原值。
              工具只收到列别名和结果，不受页面行选择限制。</Alert>
            <pre tabIndex={0} aria-label="本次只读 SQL"
              className="max-h-56 overflow-auto whitespace-pre-wrap break-all select-text text-xs p-3 bg-[var(--cb-input)]">{preview.text}</pre>
          </> : <>
          <p>{schema ? '仅表结构' : preview.rowCount + ' 行'} · {preview.columnCount} 列 · {preview.bytes} 字节</p>
          {(preview.plainCount > 0 || preview.includeNames) && <Alert tone="warning">
            {schema ? '包含 ' + preview.plainCount + ' 个原列名' : '包含 ' + preview.plainCount + ' 列原值' +
              (preview.includeNames ? '和原列名' : '')}，请核对下方完整内容。
          </Alert>}
          <pre tabIndex={0} aria-label="快照完整内容"
            className="max-h-56 overflow-auto whitespace-pre-wrap break-all select-text text-xs p-3 bg-[var(--cb-input)]">{preview.text}</pre>
          </>}
          <p className="text-xs text-[var(--cb-secondary)]">授权仅本次有效，90 秒内可确认。关闭窗口即撤销。</p>
        </>}
      </> : !source ? <Alert tone="danger">当前结果缺少有效来源，请重新查询并确保列名唯一。</Alert>
        : !tools.length && !live ? <Alert>请先在扩展中心安装并启用 QuickJS、Wasm 或组合工具。</Alert>
        : <>
          {view && tool ? <p className="break-all">{toolViews(tool.extension,'result').find(v=>v.id===view.id)?.label} · {tool.name} · {tool.author} · v{tool.version} · {tool.id}</p>
          : <Field label="接收工具">
            <Select value={toolId} disabled={busy} onChange={e => { setToolId(e.target.value); setError(''); }}>
              <option value="" disabled>选择工具</option>
              {tools.map(item => <option key={item.id} value={item.id}>{item.name} · {item.author} · v{item.version} · {item.id}</option>)}
            </Select>
          </Field>}
          {!view && table && <Field label="快照内容">
            <Select disabled={busy} value={live ? 'query' : schema ? 'schema' : 'rows'} onChange={e => {
              setLive(e.target.value === 'query');
              if (e.target.value === 'query' && tool?.extension?.runtime.type === 'pipeline') setToolId('');
              setSchema(e.target.value === 'schema');
              setRules(new Map());
              setIncludeNames(false);
              setError('');
            }}>
              <option value="rows" disabled={!rows.length}>选中行（{rows.length}）</option>
              <option value="schema">表结构 · {table}</option>
              <option value="query">实时只读查询 · {table}</option>
            </Select>
          </Field>}
          {live ? <>
            <Field label="查询行数上限">
              <Select disabled={busy} value={limit} onChange={e => { setLimit(Number(e.target.value)); setError(''); }}>
                {[10,20,50,100,200].map(n => <option key={n} value={n}>{n} 行</option>)}
              </Select>
            </Field>
            <p className="text-xs text-[var(--cb-secondary)]">仅适用于支持 queryData 的 QuickJS 或 Wasm 工具。
              按表格列顺序分配别名。工具先用别名提出查询，确认后可读取所选列的原值。</p>
          </> : <p className="text-xs text-[var(--cb-secondary)]">{schema
            ? '仅传递选中列的名称或别名、基础类型、可空和主键信息。'
            : '已选 ' + rows.length + ' 行。掩码统一替换为 ***，列名默认使用 c1、c2 等别名。'}</p>}
          <div className="max-h-56 overflow-y-auto divide-y divide-[var(--cb-border)]">
            {columns.map(({ name }, index) => <div className="flex gap-2 items-center py-1" key={index}>
              <label className="flex gap-2 min-w-0 flex-1 items-center">
                <input type="checkbox" disabled={busy} checked={rules.has(index)} onChange={e => {
                  const next = new Map(rules);
                  if (e.target.checked) next.set(index, 'mask');
                  else next.delete(index);
                  setRules(next);
                  setError('');
                }} />
                <span className="truncate" title={name}>{name}</span>
              </label>
              {live && rules.has(index) && <span>c{1 + [...rules.keys()].filter(k => k < index).length} · 原值</span>}
              {!live && rules.has(index) && <div className="w-32">
                <Select aria-label={name + ' 脱敏规则'} size="sm" value={rules.get(index)} disabled={busy}
                  onChange={e => { setRules(new Map(rules).set(index, e.target.value as Rule)); setError(''); }}>
                  <option value="mask">{schema ? '使用别名' : '掩码'}</option>
                  <option value="plain">{schema ? '原列名' : '原值'}</option>
                </Select>
              </div>}
            </div>)}
          </div>
          {!schema && !live && <label className="flex items-center gap-2">
            <input type="checkbox" checked={includeNames} disabled={busy} onChange={e => setIncludeNames(e.target.checked)} />包含原列名
          </label>}
          <p className="text-xs text-[var(--cb-secondary)]">已选 {rules.size} 列 · 最多 200 行、32 列、64 KiB</p>
          {selectionIssue && <Alert tone="warning">{selectionIssue}</Alert>}
        </>}
      {error && <Alert tone="danger">{error}</Alert>}
    </DialogBody>
    <DialogFooter>
      <Button onClick={close}>{result || !tools.length || !source ? '完成' : preview ? '撤销并关闭' : '取消'}</Button>
      {preview ? <>
        {!busy && <Button onClick={reset}>{result ? '重新配置' : '返回修改'}</Button>}
        {!result && <Button variant="primary" busy={busy} onClick={run}>确认本次授权</Button>}
      </> : !!tools.length && !!source && <Button variant="primary" busy={busy} onClick={review}
        disabled={!tool || !rules.size || !!selectionIssue || (!live && !schema && !rows.length)}>
        {live ? '预览只读查询' : '预览快照'}</Button>}
    </DialogFooter>
  </Dialog>;
}
