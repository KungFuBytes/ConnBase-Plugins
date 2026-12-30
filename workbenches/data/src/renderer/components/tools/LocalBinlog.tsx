import { useEffect, useMemo, useRef, useState } from 'react';
import { FileSearch } from 'lucide-react';
import type { LocalBinlogView, LocalBinlogRow, LocalTransaction, RowImage } from '@host/src/shared/types/localBinlog';
import { formatError } from '@host/src/shared/utils/formatters';
import { Alert, Button, Dialog, DialogBody, DialogFooter, Input, Select } from '@host/src/renderer/design-system/index';
import { getApi } from '@host/src/renderer/services/api';
import { matchesTable, type BinlogTable } from '@host/src/renderer/components/tools/binlogScope';
import './localBinlog.css';

type Scope = { target?: BinlogTable };
const pageSize = 25;

export function LocalBinlogButton({target}: Scope) {
  const [open, setOpen] = useState(false);
  return <>
    <Button onClick={() => setOpen(true)}><FileSearch size={15}/>本地行预览</Button>
    {open && <LocalViewer target={target} close={() => setOpen(false)}/>}
  </>;
}

function LocalViewer({target, close}: Scope & {close: () => void}) {
  const choose = useRef<HTMLButtonElement>(null);
  const [result, setResult] = useState<LocalBinlogView>();
  const [trail, setTrail] = useState<number[]>([]);
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const token = useRef<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<string | undefined>(undefined);
  useEffect(() => () => {
    const id = pending.current;
    pending.current = undefined;
    if (id) void getApi().tools.cancelLocalBinlog(id).catch(() => {});
    if (token.current) void getApi().tools.closeLocalBinlog(token.current).catch(() => {});
    token.current = undefined;
  }, []);
  async function load(firstRow?: number, previous = false) {
    if (pending.current || saving) return false;
    const id = crypto.randomUUID();
    pending.current = id;
    setBusy(true); setError(''); setSaved(false);
    try {
      const next = firstRow !== undefined && result
        ? await getApi().tools.pageLocalBinlog(id, result.token, firstRow)
        : await getApi().tools.openLocalBinlog(id);
      if (!next) return false;
      if (pending.current !== id) {
        void getApi().tools.closeLocalBinlog(next.token).catch(() => {});
        return false;
      }
      setTrail(firstRow === undefined || !result ? [] : previous ? trail.slice(0, -1) : [...trail, result.firstRow]);
      token.current = next.token;
      setResult(next);
      return true;
    } catch (err) {
      if (pending.current === id) setError(formatError(err).replace(/^Error invoking remote method '[^']+': (?:\w+Error: |Error: )?/, ''));
      return false;
    } finally {
      if (pending.current === id) { pending.current = undefined; setBusy(false); }
    }
  }
  async function save() {
    if (!result || saving || pending.current) return;
    setSaving(true); setError(''); setSaved(false);
    try { setSaved(await getApi().tools.exportLocalBinlog(result.token)); }
    catch (err) { setError(formatError(err)); }
    finally { setSaving(false); }
  }
  return <Dialog open onClose={close} title="本地 Binlog 行预览" width={1050} initialFocusRef={choose}
    description="只读查看已轮换的 MySQL 8 原始文件。行值可能敏感，仅在本窗口显示，不传给插件或 AI。">
    <DialogBody>
      <div className="bl-local">
        {error && <Alert tone="danger">{error}{result && '。下方仍显示上次读取的文件。'}</Alert>}
        {busy && <p role="status">等候文件选择或校验日志中…</p>}
        {saved && <p role="status">已导出全文件事务计数与位置，不含文件名、库表名、XID 或行值。</p>}
        {!result ? <p>选择启用 CRC32 的未加密文件。最大 1 GiB、50 万事件、2 万事务、100 万行变更。只读核对 ROW 行镜像。</p>
          : <Preview key={result.token} preview={result} target={target} load={load} back={trail.at(-1)} busy={busy || saving}/>}
      </div>
    </DialogBody>
    <DialogFooter>
      <Button onClick={close}>{busy ? '取消并关闭' : '关闭预览'}</Button>
      {result && <Button busy={saving} disabled={busy} onClick={() => void save()}>导出全文件脱敏事务摘要</Button>}
      <Button variant="primary" ref={choose} busy={busy} disabled={saving} onClick={() => void load()}>{result ? '另选文件' : '选择日志文件'}</Button>
    </DialogFooter>
  </Dialog>;
}

type Navigation = { busy: boolean; back?: number; load: (firstRow: number, previous?: boolean) => Promise<boolean> };

function Preview({preview, target, load, back, busy}: Scope & Navigation & {preview: LocalBinlogView}) {
  const [query, setQuery] = useState('');
  const [operation, setOperation] = useState('');
  const [scoped, setScoped] = useState(Boolean(target));
  const [selected, setSelected] = useState(0);
  const term = query.trim().toLowerCase();
  const rows = useMemo(() => preview.rows.filter(row =>
    (!scoped || matchesTable(row, target)) && (!operation || row.operation === operation) &&
    (!term || [row.database + '.' + row.table, String(row.position), row.xid].some(value => value?.toLowerCase().includes(term)))
  ), [preview, scoped, target, operation, term]);
  const index = selected < rows.length ? selected : 0;
  const row = rows[index];
  const offset = index - index % pageSize;
  const until = preview.firstRow + preview.rows.length;
  async function move(firstRow: number, previous = false) {
    if (await load(firstRow, previous)) setSelected(0);
  }
  async function jump(firstRow: number) {
    const visible = firstRow >= preview.firstRow && firstRow < until;
    if (!visible && !await load(firstRow)) return;
    setScoped(false); setQuery(''); setOperation('');
    setSelected(visible ? firstRow - preview.firstRow : 0);
  }
  return <>
    <div className="bl-local-source">
      <b>{preview.file}</b> · MySQL {preview.version} · CRC32 已通过 · 位置 [4, {preview.size})
      <p>全文件 {preview.events} 个事件 · {preview.rowEvents} 个行事件 · {preview.totalRows} 行变更 · {preview.missing} 个列值未记录</p>
      {preview.otherQueries > 0 && <Alert tone="warning">{preview.otherQueries} 个语句事件未展开，行数仅统计可解码的 ROW 事件。</Alert>}
    </div>
    {!!preview.transactions.length && <Transactions list={preview.transactions} jump={jump} busy={busy}/>}
    {preview.totalRows > preview.rows.length && <div className="bl-local-pages">
      <span>行筛选仅覆盖第 {preview.firstRow + 1}–{until} 行，共 {preview.totalRows} 行。切段时重新校验全文件。</span>
      {back !== undefined && <Button size="sm" disabled={busy} onClick={() => void move(back, true)}>返回上一段</Button>}
      {preview.firstRow > 0 && <Button size="sm" disabled={busy} onClick={() => void move(0)}>首段</Button>}
      <Button size="sm" disabled={busy || until >= preview.totalRows} onClick={() => void move(until)}>读取下一段</Button>
    </div>}
    <div className="bl-local-filters">
      <Input type="search" aria-label="筛选本地行" placeholder="库表、起始位置或 XID" value={query}
        onChange={e => { setQuery(e.target.value); setSelected(0); }}/>
      <Select aria-label="本地变更类型" value={operation} onChange={e => { setOperation(e.target.value); setSelected(0); }}>
        <option value="">全部变更</option>
        {['INSERT', 'UPDATE', 'DELETE'].map(op => <option key={op}>{op}</option>)}
      </Select>
      {target && <label><input type="checkbox" checked={scoped}
        onChange={e => { setScoped(e.target.checked); setSelected(0); }}/> 仅 {target.database}.{target.table}</label>}
    </div>
    {!row ? <p role="status">{preview.rows.length ? '没有匹配的行，请调整筛选条件。' : '此文件没有可预览的行事件。'}</p> :
      <div className="bl-local-results">
        <div>
          <div className="bl-local-table" key={offset}>
            <table className="cbui-table" aria-label="本地行变更">
              <thead><tr><th>位置 · 事件内行号</th><th>操作</th><th>库表</th></tr></thead>
              <tbody>{rows.slice(offset, offset + pageSize).map((item, n) =>
                <tr key={n} aria-selected={item === row} onClick={() => setSelected(offset + n)}>
                  <td><button className="ct-link" onClick={() => setSelected(offset + n)}>{item.position} · #{item.ordinal}</button></td>
                  <td>{item.operation}</td><td>{item.database}.{item.table}</td>
                </tr>)}</tbody>
            </table>
          </div>
          <div className="bl-local-pages">
            <span>{offset + 1}–{Math.min(rows.length, offset + pageSize)} / {rows.length} 行</span>
            <Button size="sm" disabled={!offset} onClick={() => setSelected(offset - pageSize)}>上一页</Button>
            <Button size="sm" disabled={offset + pageSize >= rows.length} onClick={() => setSelected(offset + pageSize)}>下一页</Button>
          </div>
        </div>
        <Details key={row.position + '/' + row.ordinal} row={row} tx={preview.transactions[row.transaction]}/>
      </div>}
  </>;
}

function display(image: RowImage | undefined, i: number) {
  if (!image) return <em>不适用</em>;
  if (image[i] === undefined) return <em>未记录</em>;
  if (image[i] === null) return <em>NULL</em>;
  return <code>{image[i]}</code>;
}

function Transactions({list, busy, jump}: {
  list: LocalTransaction[]; busy: boolean; jump: (position: number) => Promise<void>;
}) {
  const [page, setPage] = useState(0);
  const [threshold, setThreshold] = useState('');
  const ranked = useMemo(() => list.map((tx, index) => ({tx, index}))
    .filter(({tx}) => tx.rows >= Number(threshold))
    .sort((a,b) => b.tx.rows - a.tx.rows || a.tx.start - b.tx.start), [list, threshold]);
  const largest = useMemo(() => list.reduce((n,t) => Math.max(n, t.rows), 0), [list]);
  return <details className="bl-local-transactions">
    <summary>全文件 {list.length} 个已提交事务 · 最大 {largest} 行变更</summary>
    <div className="bl-local-pages">
      <span>按变更行数排序，共 {ranked.length} 个。定位首行将清除行筛选。</span>
      <Input type="number" min={0} aria-label="事务最少变更行数" placeholder="最少行数" value={threshold}
        onChange={e => { setThreshold(e.target.value); setPage(0); }}/>
    </div>
    <div className="bl-local-table">
      <table className="cbui-table" aria-label="全文件事务">
        <thead><tr><th>事务</th><th>位置 [起点, 终点)</th><th>字节</th><th>行事件</th><th>行变更</th><th>插入 / 更新 / 删除</th><th>证据</th></tr></thead>
        <tbody>{ranked.slice(page, page + 10).map(({tx, index}) =>
          <tr key={tx.start}><td>#{index + 1}</td><td>{tx.start}–{tx.end}</td><td>{tx.end - tx.start}</td>
            <td>{tx.rowEvents}</td><td>{tx.rows}</td><td>{tx.counts.INSERT} / {tx.counts.UPDATE} / {tx.counts.DELETE}</td>
            <td><Button size="sm" disabled={busy || !tx.rows} onClick={() => void jump(tx.firstRow)}>定位首行</Button></td>
          </tr>)}</tbody>
      </table>
    </div>
    {ranked.length > 10 && <div className="bl-local-pages">
      <span>{page + 1}–{Math.min(page + 10, ranked.length)} / {ranked.length} 个</span>
      <Button size="sm" disabled={!page} onClick={() => setPage(page - 10)}>上一批事务</Button>
      <Button size="sm" disabled={page + 10 >= ranked.length} onClick={() => setPage(page + 10)}>下一批事务</Button>
    </div>}
  </details>;
}

function Details({row, tx}: {row: LocalBinlogRow; tx: LocalTransaction}) {
  return <section className="bl-local-detail">
    <b>{row.operation} · {row.database}.{row.table}</b>
    <p>事务 #{row.transaction + 1} · 位置 [{tx.start}, {tx.end}) · {tx.rowEvents} 个行事件 · 共 {tx.rows} 行变更</p>
    <p>{row.position} → {row.endPosition} · 第 {row.ordinal} 行 · XID {row.xid} · Server ID {row.serverId}</p>
    <p>{new Date(row.timestamp * 1000).toISOString().replace('T', ' ').replace('.000Z', ' UTC')}</p>
    <div className="bl-local-table">
      <table className="cbui-table" aria-label="行镜像">
        <thead><tr><th>列序号</th><th>变更前</th><th>变更后</th></tr></thead>
        <tbody>{row.columns.map((column, i) =>
          <tr key={i}>
            <td>@{i + 1} {column.name}{column.primary && ' · 主键'}<small>{column.type}</small></td>
            <td>{display(row.before, i)}</td><td>{display(row.after, i)}</td>
          </tr>)}</tbody>
      </table>
    </div>
    <small>列序号来自日志中的表映射。未记录的值无法推断。文本带引号，0x 表示原始字节。</small>
  </section>;
}
