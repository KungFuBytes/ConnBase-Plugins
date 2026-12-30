import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { replacePageSize, type IoProgress, type ReplaceRequest, type ReplaceResult,
  type TransferMapping, type TransferTable } from '@host/src/shared/types/transfer';
import { Alert, Button, Dialog, DialogBody, DialogFooter, Field, Input } from '@host/src/renderer/design-system/index';
import { getApi } from '@host/src/renderer/services/api';
import { useAppStore } from '@host/src/renderer/store/useAppStore';
import { usePreviewExpiry, validConversions } from './TransferReview';

export interface ReplaceTarget {
  source: TransferTable;
  target: TransferTable;
  mapping: TransferMapping[];
  sourcePath: string;
  targetPath: string;
  production: boolean;
  sqliteTarget: boolean;
  fields: string[];
  keys: string[];
}
interface Props extends ReplaceTarget {
  stale: boolean;
  dirty: boolean;
  back: () => void;
  close: () => void;
}
type Plan = Extract<ReplaceResult, { kind: 'preview' }>;
type Page = Extract<ReplaceResult, { kind: 'page' }>;
type Done = Extract<ReplaceResult, { kind: 'done' }>;

const mismatch = '预览数据与目标字段、主键或行数不符，请重新预览。';
const phases = { preview: '正在核对', write: '正在写入', commit: '正在提交', export: '正在导出' };
const same = (actual: string[], expected: string[]) => Array.isArray(actual) && !!expected.length &&
  actual.length === expected.length && expected.every((field, i) => field === actual[i]);

function validPlan(plan: Plan, expected: ReplaceTarget) {
  return typeof plan.token === 'string' && !!plan.token.trim() &&
    validConversions(plan.conversions,expected.mapping) &&
    same(plan.fields, expected.fields) && same(plan.keys, expected.keys) &&
    Number.isSafeInteger(plan.before) && plan.before >= 0 && Number.isSafeInteger(plan.after) && plan.after > 0 &&
    Math.max(plan.before, plan.after) <= 100_000 && Math.max(plan.before, plan.after) * plan.fields.length <= 1_000_000;
}

function validPage(plan: Plan, result: Page, side: Page['side'], offset: number) {
  if (result.side !== side || result.offset !== offset || !Array.isArray(result.rows) ||
      result.rows.length !== Math.min(replacePageSize, plan[side] - offset)) return false;
  const keys = new Set<string>();
  for (const row of result.rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).length !== plan.fields.length ||
        plan.keys.some(k => row[k] == null)) return false;
    for (const field of plan.fields) {
      const v = row[field];
      if (!Object.hasOwn(row, field) || !(v === null || typeof v === 'boolean' ||
          (typeof v === 'string' && !/[\0\ufffd\ud800-\udfff]/u.test(v)) ||
          (typeof v === 'number' && Number.isFinite(v) && (!Number.isInteger(v) || Number.isSafeInteger(v))))) return false;
    }
    const key = JSON.stringify(plan.keys.map(k => String(row[k])));
    if (keys.has(key)) return false;
    keys.add(key);
  }
  return true;
}

function Records({ plan, page, load }: {
  plan: Plan; page: Page; load: (side: Page['side'], offset: number) => void;
}) {
  const { side, rows, offset } = page;
  const total = plan[side];
  return <>
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" aria-pressed={side === 'before'} variant={side === 'before' ? 'primary' : 'secondary'}
        onClick={() => load('before', 0)}>目标原记录</Button>
      <Button size="sm" aria-pressed={side === 'after'} variant={side === 'after' ? 'primary' : 'secondary'}
        onClick={() => load('after', 0)}>拟写记录</Button>
      {total > 0 && <div className="ml-auto flex flex-wrap items-center gap-2 text-xs tabular-nums">
        <span role="status">{offset + 1} – {offset + rows.length} / {total} 行</span>
        <Button size="sm" disabled={!offset} onClick={() => load(side, offset - replacePageSize)}>上一页</Button>
        <Button size="sm" disabled={offset + rows.length >= total} onClick={() => load(side, offset + replacePageSize)}>下一页</Button>
      </div>}
    </div>
    {total === 0 ? <p>目标表没有记录。</p> :
      <div className="max-h-[36vh] overflow-auto" key={side + offset}>
        <table aria-label="覆盖数据" className="cbui-table table-fixed" style={{ minWidth: plan.fields.length * 164 }}>
          <thead className="sticky top-0 z-10"><tr>{plan.fields.map(field =>
            <th className="whitespace-pre-wrap break-all" key={field}>{field}</th>)}</tr></thead>
          <tbody>{rows.map((row, i) => <tr key={i}>{plan.fields.map(field =>
            <td className="align-top" key={field}>
              <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-all select-text font-mono-code">
                {row[field] === null ? 'NULL' : JSON.stringify(row[field])}
              </pre>
            </td>)}</tr>)}</tbody>
        </table>
      </div>}
  </>;
}

export function ReplaceTableDialog(props: Props) {
  const { source, target, mapping, stale, dirty, production, back, close } = props;
  const [plan, setPlan] = useState<Plan>();
  const [page, setPage] = useState<Page>();
  const [table, setTable] = useState('');
  const [count, setCount] = useState('');
  const [error, setError] = useState('');
  const [done, setDone] = useState<Done>();
  const [unknown, setUnknown] = useState(false);
  const [progress, setProgress] = useState<IoProgress>();
  const [stopping, setStopping] = useState(false);
  const active = useRef<ReplaceRequest | undefined>(undefined);
  const notice = useRef<HTMLDivElement>(null);
  const blocked = stale ? '连接、权限或表结构已变化，请返回传输并重新选择。' :
    dirty ? '源表或目标表存在未提交编辑，请先处理后再预览。' : '';
  const confirmed = !!plan && !!page && table === target.table && count === String(plan.before);

  useEffect(() => {
    const io = getApi().io;
    const unsubscribe = io.onProgress(event => {
      if (active.current?.requestId === event.requestId) setProgress(event);
    });
    return () => {
      unsubscribe();
      const job = active.current;
      active.current = undefined;
      if (job) void io.cancelJob(job.requestId).catch(() => {});
    };
  }, []);
  useEffect(() => { notice.current?.focus(); }, [error, blocked, done, unknown, plan]);

  function clearReview() {
    setPlan(undefined);
    setPage(undefined);
    setTable('');
    setCount('');
  }

  // Discard stale reads, but always wait for a definitive write result.
  function invalidate(message: string) {
    const job = active.current;
    if (job?.action === 'apply') return;
    if (job) {
      active.current = undefined;
      void getApi().io.cancelJob(job.requestId).catch(() => {});
      setProgress(undefined);
      setStopping(false);
    }
    clearReview();
    setError(message);
  }

  useLayoutEffect(() => {
    if (!blocked) return;
    if (active.current?.action === 'apply') void stop();
    else invalidate('');
  }, [blocked]);
  usePreviewExpiry(plan?.token, () => invalidate('预览已失效，请重新预览。'));

  async function stop() {
    const job = active.current;
    if (!job || stopping || progress?.phase === 'commit') return;
    if (job.action !== 'apply') return invalidate('已取消读取，请重新预览。');
    setStopping(true);
    try { await getApi().io.cancelJob(job.requestId); }
    catch {
      if (active.current !== job) return;
      setStopping(false);
      setError('停止请求失败，操作可能仍在进行。');
    }
  }

  function loadPage(snapshot: Plan, side: Page['side'], offset: number) {
    return run({ action: 'page', requestId: crypto.randomUUID(), token: snapshot.token, side, offset }, snapshot);
  }

  async function run(req: ReplaceRequest, snapshot = plan): Promise<void> {
    if (active.current || blocked || done || unknown || (req.action === 'apply' && !confirmed)) return;
    active.current = req;
    setError('');
    setStopping(false);
    setProgress({ requestId: req.requestId, phase: req.action === 'apply' ? 'write' : 'preview', rows: 0 });
    if (req.action !== 'page') clearReview();
    try {
      const result = await getApi().io.replaceTable(req);
      if (active.current !== req) return;
      if (result.kind === 'error') {
        clearReview();
        if (result.unknown) return setUnknown(true);
        return setError(result.message || '操作未完成，请重新预览。');
      }
      if (req.action === 'apply') {
        if (result.kind !== 'done' || result.deleted !== snapshot?.before || result.inserted !== snapshot?.after)
          return setUnknown(true);
        setDone(result);
        void useAppStore.getState().refreshSchema(target.connectionId);
        return;
      }
      if (req.action === 'preview' && result.kind === 'preview' && validPlan(result, props)) {
        setPlan(result);
        active.current = undefined;
        return loadPage(result, result.before ? 'before' : 'after', 0);
      }
      if (req.action === 'page' && result.kind === 'page' && snapshot &&
          validPage(snapshot, result, req.side, req.offset)) {
        setPage(result);
        return;
      }
      clearReview();
      setError(mismatch);
    } catch {
      if (active.current !== req) return;
      clearReview();
      if (req.action === 'apply') setUnknown(true);
      else setError('无法读取预览，请检查连接并重新预览。');
    } finally {
      if (active.current === req) {
        active.current = undefined;
        setProgress(undefined);
        setStopping(false);
      }
    }
  }

  return <Dialog open title="覆盖整表" width={850} onClose={() => { if (!active.current) close(); }}>
    <DialogBody>
      <div className="cbui-stack text-[13px]">
        <div className="break-all whitespace-pre-wrap">
          <p>源表　{props.sourcePath}</p>
          <p>目标　{props.targetPath}</p>
        </div>
        {done ? <>
          <Alert tone="success" tabIndex={-1} ref={notice}>已覆盖整表，删除 {done.deleted} 行，写入 {done.inserted} 行。</Alert>
          <p>如已打开目标表，请刷新数据页查看最新记录。</p>
        </> : unknown ?
          <Alert tone="danger" tabIndex={-1} ref={notice}>提交结果未知，请先回查目标表，勿重复提交。</Alert> :
          <>
            <Alert tone="danger">
              将删除目标表的全部记录，再写入源表数据。不会合并或保留旧记录。请先备份目标表。
              {props.sqliteTarget && '仅用于离线 SQLite 文件。请先关闭其他访问目标文件的程序，直至覆盖完成。'}
              {production && '目标为生产环境，提交前还需单独确认。'}
            </Alert>
            {(blocked || error) && <Alert tone="warning" ref={notice} tabIndex={-1}>{blocked || error}</Alert>}
            {!blocked && !progress && (plan && page ? <>
              <div className="tabular-nums" ref={notice} tabIndex={-1}>将删除 {plan.before} 行，写入 {plan.after} 行。预览有效期为 5 分钟。</div>
              {plan.conversions && <details className="text-xs">
                <summary className="cursor-pointer">已核对 {plan.conversions.length} 列类型转换，拟写记录显示转换后的值</summary>
                <ul className="max-h-28 overflow-auto break-all">
                  {plan.conversions.map(c=><li key={c.source}>{c.source}（{c.from}） → {c.target}（{c.to}）</li>)}
                </ul>
              </details>}
              <Records plan={plan} page={page} load={(side, offset) => loadPage(plan, side, offset)} />
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field label="输入目标表全名" hint={<span className="whitespace-pre-wrap">{target.table}</span>}>
                  <Input mono value={table} autoComplete="off" spellCheck={false} onChange={e => setTable(e.target.value)} />
                </Field>
                <Field label="输入目标原行数" hint={'原有 ' + plan.before + ' 行'}>
                  <Input mono value={count} autoComplete="off" inputMode="numeric" onChange={e => setCount(e.target.value)} />
                </Field>
              </div>
            </> : <p>源表和目标表各限 10 万行、100 万个单元格、32 MiB。源表不能为空。预览不会写入数据。</p>)}
          </>}
      </div>
    </DialogBody>
    <DialogFooter>
      {done || unknown ? <Button variant="primary" onClick={close}>完成</Button> : progress ? <>
        <span role="status" className="mr-auto text-xs tabular-nums">
          {stopping ? '等待停止' : phases[progress.phase]} · {progress.rows}
          {progress.total !== undefined && ' / ' + progress.total} 行
        </span>
        <Button disabled={progress.phase === 'commit'} busy={stopping} onClick={stop}>停止覆盖</Button>
      </> : <>
        <Button className="mr-auto" onClick={back}>返回传输</Button>
        <Button variant={plan ? 'secondary' : 'primary'} disabled={!!blocked}
          onClick={() => run({ action: 'preview', requestId: crypto.randomUUID(), source, target, mapping })}>
          {plan ? '重新预览' : '预览整表覆盖'}
        </Button>
        {!blocked && plan && page && <Button variant="danger" disabled={!confirmed}
          onClick={() => run({ action: 'apply', requestId: crypto.randomUUID(), token: plan.token,
            confirmTable: table, confirmRows: Number(count) })}>确认覆盖整表</Button>}
      </>}
    </DialogFooter>
  </Dialog>;
}
