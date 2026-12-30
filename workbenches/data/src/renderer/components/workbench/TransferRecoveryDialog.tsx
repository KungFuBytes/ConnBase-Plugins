import { useEffect, useRef, useState } from 'react';
import type { ConnectionConfig } from '@host/src/shared/types/connection';
import { transferBatchLimit, type TransferItem, type TransferRecovery, type TransferTable } from '@host/src/shared/types/transfer';
import { isProduction } from '@host/src/shared/utils/production';
import { Alert, Button, Dialog, DialogBody, DialogFooter } from '@host/src/renderer/design-system/index';
import { getApi } from '@host/src/renderer/services/api';
import { useAppStore } from '@host/src/renderer/store/useAppStore';
import { TransferBatchDialog, transferStatuses } from './TransferBatchDialog';
import { inspectMapping, type TransferDraft } from './TransferMappingPanel';
import { modes } from './TransferReview';

const text = (s: unknown) => typeof s === 'string' && !!s && !s.includes('\0');
const ref = ({ id, revision }: TransferRecovery) => ({ id, revision });
const scope = (side: TransferTable) => JSON.stringify([side.connectionId, side.database, side.schema]);
function validRecord(record: TransferRecovery) {
  if (!record || !text(record.id) || !text(record.revision) || !Number.isFinite(Date.parse(record.updatedAt)) ||
      typeof record.active !== 'boolean' || !Array.isArray(record.entries) ||
      !record.entries.length || record.entries.length > transferBatchLimit) return false;
  const seen = { source: new Set<string>(), target: new Set<string>() };
  for (const { item, status } of record.entries) {
    if (!Object.hasOwn(transferStatuses, status) || !Object.hasOwn(modes, item.mode) || Object.hasOwn(item, 'filter') ||
        !Array.isArray(item.mapping) || !item.mapping.length || item.source.connectionId === item.target.connectionId) return false;
    for (const side of ['source', 'target'] as const) {
      const table = item[side];
      if (![table.connectionId, table.database, table.table].every(text) || (table.schema !== undefined && !text(table.schema)) ||
          scope(table) !== scope(record.entries[0].item[side]) || seen[side].has(table.table)) return false;
      seen[side].add(table.table);
    }
  }
  return true;
}

type Store = Pick<ReturnType<typeof useAppStore.getState>, 'connections' | 'statuses'>;
const config = (state: Store, side: TransferTable) => state.connections.find(c => c.id === side.connectionId);
const path = (connection: ConnectionConfig | undefined, side: TransferTable) =>
  [connection?.name ?? '连接已删除', connection?.type, side.database, side.schema].filter(Boolean).join(' / ');

function unavailable(state: Store, record: TransferRecovery) {
  if (record.active) return '正在执行，完成后请刷新。';
  if (!record.entries.some(entry => entry.status === 'not-run')) return '没有可续做的表，请回查传输结果。';
  const { source, target } = record.entries[0].item;
  if ([source, target].some(t => !config(state, t) || state.statuses[t.connectionId]?.status !== 'connected'))
    return '请先连接来源和目标库。';
  if (config(state, target)?.readOnly) return '目标连接只读，不能续做。';
  return '';
}

async function draft(item: TransferItem): Promise<TransferDraft> {
  const read = async (side: TransferTable) => {
    const result = await getApi().sql.getTableStructure(side.connectionId, side.database, side.table, side.schema);
    if (result.database !== side.database || result.schema !== side.schema ||
        result.table !== side.table || !result.columns?.length) throw Error();
    return result.columns;
  };
  const [columns, targets] = await Promise.all([read(item.source), read(item.target)]);
  if (columns.some((c, i) => c.name !== item.mapping[i]?.source) ||
      inspectMapping(item.mode, columns, targets, item.mapping.map(m => m.target)).issue) throw Error();
  return { item, columns, targets };
}

type OpenBatch = { record: TransferRecovery; entries: TransferDraft[]; current: (state: Store) => boolean };

export function TransferRecoveryDialog({ onClose }: { onClose: () => void }) {
  const connections = useAppStore(s => s.connections);
  const statuses = useAppStore(s => s.statuses);
  const state = { connections, statuses };
  const [records, setRecords] = useState<TransferRecovery[]>([]);
  const [opened, setOpened] = useState<OpenBatch>();
  const [removing, setRemoving] = useState<TransferRecovery>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const sequence = useRef(0);

  async function load(remove?: TransferRecovery) {
    const ticket = ++sequence.current;
    setBusy(true);
    setError('');
    setRemoving(undefined);
    try {
      const list = await getApi().io.transferRecovery(remove ? { action: 'remove', ...ref(remove) } : { action: 'list' });
      if (ticket !== sequence.current) return;
      if (!Array.isArray(list) || list.length > 20 || !Array.from(list).every(validRecord) ||
          new Set(list.map(r => r.id)).size !== list.length) throw Error();
      setRecords(list);
    } catch {
      if (ticket !== sequence.current) return;
      setRecords([]);
      setError(remove ? '无法确认移除结果，请刷新续做记录。' : '未能读取续做记录，请刷新后重试。');
    } finally {
      if (ticket === sequence.current) setBusy(false);
    }
  }

  useEffect(() => {
    void load();
    return () => { sequence.current++; };
  }, []);

  async function open(record: TransferRecovery) {
    if (busy || unavailable(state, record)) return;
    const { source, target } = record.entries[0].item;
    const current = (live: Store) => !unavailable(live, record) && [source, target].every(t =>
      statuses[t.connectionId] === live.statuses[t.connectionId] && config(state, t) === config(live, t));
    const ticket = ++sequence.current;
    setBusy(true);
    setError('');
    setRemoving(undefined);
    try {
      const list = await getApi().io.transferRecovery({ action: 'open', ...ref(record) });
      if (ticket !== sequence.current) return;
      const checked = list[0];
      if (list.length !== 1 || !validRecord(checked) || checked.active || checked.id !== record.id ||
          checked.revision !== record.revision || JSON.stringify(checked.entries) !== JSON.stringify(record.entries)) throw Error();
      const entries: TransferDraft[] = [];
      for (const { item, status } of checked.entries) {
        if (status !== 'not-run') continue;
        if (ticket !== sequence.current) return;
        if (!current(useAppStore.getState())) throw Error();
        entries.push(await draft(item));
      }
      if (ticket !== sequence.current) return;
      if (!current(useAppStore.getState()) || !entries.length) throw Error();
      setOpened({ record, entries, current });
    } catch {
      if (ticket === sequence.current) setError('无法核对续做记录、连接或表结构，请刷新后重试。');
    } finally {
      if (ticket === sequence.current) setBusy(false);
    }
  }

  if (opened) {
    const { source, target } = opened.entries[0].item;
    return <TransferBatchDialog initial={opened.entries} recovery={ref(opened.record)} stale={!opened.current(state)}
      production={isProduction(config(state, target), target.database)}
      sourcePath={path(config(state, source), source)} targetPath={path(config(state, target), target)}
      onClose={() => { setOpened(undefined); void load(); }} />;
  }

  return <Dialog open title="恢复多表传输" width={720} onClose={onClose}>
    <DialogBody>
      <div className="cbui-stack text-[13px] break-all">
        <p>仅续做未执行的表。已提交、失败、已停止或提交结果未知的表不会重传，请先回查目标库。</p>
        {error && <Alert tone="danger">{error}</Alert>}
        {busy && <p role="status">正在核对续做记录…</p>}
        {!busy && !error && !records.length && <p>暂无续做记录。</p>}
        {records.map((record, i) => {
          const { source, target } = record.entries[0].item;
          const reason = unavailable(state, record);
          return <section key={record.id} aria-label={'传输记录 ' + (i + 1)}
            className="space-y-2 border-t border-[var(--cb-border)] pt-3">
            <div className="text-xs text-[var(--cb-secondary)]">{new Date(record.updatedAt).toLocaleString('zh-CN')}</div>
            <p>来源　{path(config(state, source), source)}</p>
            <p>目标　{path(config(state, target), target)} {isProduction(config(state, target), target.database) && '· 生产环境'}</p>
            <table className="cbui-table table-fixed" aria-label="批次执行状态">
              <thead><tr><th>源表 → 目标表</th><th className="w-1/4">策略</th><th className="w-1/4">状态</th></tr></thead>
              <tbody>{record.entries.map(({ item, status }) => <tr key={item.target.table}>
                <td>{item.source.table} → {item.target.table}</td><td>{modes[item.mode]}</td><td>{transferStatuses[status]}</td>
              </tr>)}</tbody>
            </table>
            {reason && <p className="text-xs">{reason}</p>}
            {removing === record ? <>
              <Alert tone="warning">只移除本机续做记录，不会撤销数据库写入。请先回查目标表，移除后无法再续做。</Alert>
              <div className="cbui-row justify-end">
                <Button onClick={() => setRemoving(undefined)}>取消移除</Button>
                <Button variant="danger" onClick={() => load(record)}>确认移除记录</Button>
              </div>
            </> : <div className="cbui-row justify-end">
              <Button disabled={busy || record.active} onClick={() => setRemoving(record)}>移除记录</Button>
              <Button disabled={busy || !!reason} onClick={() => open(record)}>核对未执行表</Button>
            </div>}
          </section>;
        })}
      </div>
    </DialogBody>
    <DialogFooter>
      <Button disabled={busy} onClick={() => load()}>刷新记录</Button>
      <Button onClick={onClose}>返回历史</Button>
    </DialogFooter>
  </Dialog>;
}
