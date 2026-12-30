import { useEffect, useMemo, useRef, useState } from 'react';
import type { ConnectionConfig } from '@host/src/shared/types/connection';
import type { DatabaseTree } from '@host/src/shared/types/database';
import type { SchemaPair } from '@host/src/shared/types/schemaDeployment';
import { formatError } from '@host/src/shared/utils/formatters';
import type { SqlDialect } from '@host/src/shared/utils/sqlUtils';
import { Alert, Button, Dialog, DialogBody, DialogFooter, Field, Input, Select } from '@host/src/renderer/design-system/index';
import { getApi } from '@host/src/renderer/services/api';
import { useAppStore } from '@host/src/renderer/store/useAppStore';
import { SchemaDeploymentDialog } from './SchemaDeploymentDialog';
import { newTableIssue, TargetOperation } from './SchemaDeploymentReview';
import {
  availableTables, diffStructures, reviewScript, sameTable, validateStructure, type DiffTable, type StructureChange,
} from './tableStructureDiff';

interface PickerProps {
  label: string;
  connections: ConnectionConfig[];
  value: DiffTable;
  tables: DiffTable[];
  creation?: { tree?: DatabaseTree; pg: boolean };
  update: (entry: DiffTable) => void;
}
function TablePicker({ label, connections, value, tables, update, creation }: PickerProps) {
  const databases = creation?.tree?.databases ?? [];
  const dbs = Array.from(new Set(creation ? databases.map(d => d.name) : tables.map(t => t.database)));
  const inDb = tables.filter(t => t.database === value.database);
  const schemas = Array.from(new Set(creation
    ? databases.find(d => d.name === value.database)?.schemas?.map(s => s.name) ?? []
    : inDb.map(t => t.schema)));
  const hasSchemas = creation ? creation.pg : schemas.some(Boolean);
  const table = creation ? value.table : '';
  const inSchema = inDb.filter(t => t.schema === value.schema);
  const schemaValue = schemas.indexOf(value.schema);
  return <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
    <Field label={label + '连接 *'}>
      <Select size="sm" value={value.connectionId} onChange={e => update({ connectionId: e.target.value, database: '', table })}>
        <option value="">请选择</option>
        {connections.map(c => <option key={c.id} value={c.id}>{c.name} · {c.env}</option>)}
      </Select>
    </Field>
    <Field label={label + '数据库 *'}>
      <Select size="sm" value={value.database} disabled={!dbs.length}
        onChange={e => update({ connectionId: value.connectionId, database: e.target.value, table })}>
        <option value="">{value.connectionId && !dbs.length ? creation ? '无可见库' : '无可见表' : '请选择'}</option>
        {dbs.map(db => <option key={db} value={db}>{db}</option>)}
      </Select>
    </Field>
    {hasSchemas && <Field label={label + ' Schema *'}>
      <Select size="sm" value={schemaValue} disabled={!schemas.length}
        onChange={e => update({ ...value, schema: schemas[Number(e.target.value)], table })}>
        <option value={-1} disabled>请选择</option>
        {schemas.map((s, i) => <option key={i} value={i}>{s ?? '无 Schema'}</option>)}
      </Select>
    </Field>}
    {creation ? <Field label="新建目标表名 *" className={hasSchemas ? '' : 'sm:col-span-2'}>
      <Input mono size="sm" required autoComplete="off" spellCheck={false} value={value.table}
        onChange={e => update({ ...value, table: e.target.value })}/>
    </Field> : <Field label={label + '表 *'} className={hasSchemas ? '' : 'sm:col-span-2'}>
      <Select size="sm" value={value.table} disabled={!inSchema.length} onChange={e => update({ ...value, table: e.target.value })}>
        <option value="">请选择</option>
        {inSchema.map(t => <option key={t.table} value={t.table}>{t.table}</option>)}
      </Select>
    </Field>}
  </div>;
}

interface Props { initial: DiffTable; initialCreateTarget?: DiffTable; dialect: SqlDialect; close: () => void }
export function TableStructureDiffDialog({ initial, initialCreateTarget, dialect, close }: Props) {
  const connections = useAppStore(s => s.connections);
  const statuses = useAppStore(s => s.statuses);
  const trees = useAppStore(s => s.sqlTrees);
  const active = connections.filter(c => c.type === dialect && statuses[c.id]?.status === 'connected');
  const [source, setSource] = useState(initial);
  const [target, setTarget] = useState<DiffTable>(initialCreateTarget ?? { ...initial, table: '' });
  const [mode, setMode] = useState<SchemaPair['mode']>(initialCreateTarget ? 'create' : 'alter');
  const creating = mode === 'create';
  const supported = ['mysql', 'postgresql', 'sqlite'].includes(dialect);
  const [result, setResult] = useState<StructureChange[]>();
  const [deploying, setDeploying] = useState(false);
  const [selected, setSelected] = useState(new Set<number>());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const request = useRef(0);
  const sourceTables = useMemo(() => availableTables(trees[source.connectionId], source.connectionId), [trees, source.connectionId]);
  const targetTables = useMemo(() => availableTables(trees[target.connectionId], target.connectionId), [trees, target.connectionId]);
  const connected = [source, target].every(t => active.some(c => c.id === t.connectionId));
  const issue = !connected ? '请选择两个已连接的同引擎数据表。'
    : sourceTables.filter(t => sameTable(t, source)).length !== 1 ? '请选择唯一的参考表。'
    : creating ? newTableIssue(target, trees[target.connectionId], dialect)
    : targetTables.filter(t => sameTable(t, target)).length !== 1
      ? '请选齐参考表和目标表。缺少对象或表名重复时请先刷新对象树。'
      : sameTable(source, target) ? '参考表与目标表不能是同一对象。' : '';
  const unavailable = !supported
    ? '仅 MySQL、PostgreSQL 和 SQLite 支持部署结构。'
    : active.find(c => c.id === target.connectionId)?.readOnly ? '目标连接为只读，无法部署结构。' : '';
  const script = creating ? '' : reviewScript(result ?? [], selected);
  const nextColumn = result?.findIndex((row, i) => row.sql && !selected.has(i)) ?? -1;
  const revision = () => {
    const state = useAppStore.getState();
    return JSON.stringify([source, target].map(t => [
      state.connections.find(c => c.id === t.connectionId)?.updatedAt,
      state.statuses[t.connectionId]?.status, state.statuses[t.connectionId]?.connectedAt,
    ]));
  };
  const session = revision();
  useEffect(() => {
    setResult(undefined);
    setSelected(new Set());
    setError('');
    setBusy(false);
    return () => { request.current++; };
  }, [source, target, mode, session, statuses[source.connectionId], statuses[target.connectionId], issue]);

  const compare = async (open = false) => {
    if (creating || issue || busy) return;
    const id = ++request.current;
    setBusy(true);
    setError('');
    try {
      const [left, right] = await Promise.all([source, target].map(async t =>
        validateStructure(t, await getApi().sql.getTableStructure(t.connectionId, t.database, t.table, t.schema))));
      if (id !== request.current || revision() !== session) return;
      const current = diffStructures(dialect, left, right);
      if (open && script && JSON.stringify(result) === JSON.stringify(current)) {
        useAppStore.getState().openTab({
          kind: 'sql-query', connectionId: target.connectionId, dbType: dialect,
          database: target.database, schema: target.schema, title: '结构审阅 · ' + target.table, initialSql: script,
        }, false);
        close();
        return;
      }
      setSelected(new Set());
      setResult(current);
      if (open) setError('结构差异已发生变化，请重新核对并勾选。');
    } catch (err) {
      if (id === request.current) {
        setError('对比失败，请核对连接、对象和权限。' + formatError(err));
        setResult(undefined);
      }
    } finally { if (id === request.current) setBusy(false); }
  };
  return <><Dialog open onClose={close} title="对比表结构" width={890}>
    <DialogBody>
      <div className="cbui-stack">
        <p>以参考表为准，检查目标表。仅显示当前已连接的 {dialect} 数据表。</p>
        <fieldset disabled={busy} className="cbui-stack">
          <TablePicker label="参考" connections={active} value={source} tables={sourceTables} update={next => {
            if (creating && target.table === source.table) setTarget({ ...target, table: next.table });
            setSource(next);
          }}/>
          {supported && <div className="cbui-row">
            <TargetOperation mode={mode} change={next => {
              setMode(next);
              setTarget({ ...target, table: next === 'create' ? source.table : '' });
            }}/>
            {creating && <p className="text-xs">仅创建空表，不复制行数据。部署前会核验名称是否可用并预览建表 SQL。</p>}
          </div>}
          <TablePicker label="目标" connections={active} value={target} tables={targetTables} update={setTarget}
            creation={creating ? { tree: trees[target.connectionId], pg: dialect === 'postgresql' } : undefined}/>
        </fieldset>
        {issue && <p className="text-[var(--cb-secondary)]">{issue}</p>}
        {unavailable && <Alert tone="warning">{unavailable}</Alert>}
        {error && <Alert tone="danger">{error}</Alert>}
        {!creating && result && !issue && <>
          <p role="status">{result.length ? result.length + ' 项差异' : '未发现差异'} · 仅比较连接器返回的列、主键和索引元数据。</p>
          {!!result.length && <>
            <div className="overflow-auto max-h-[32vh]">
              <table className="cbui-table table-fixed min-w-[600px]">
                <thead className="sticky top-0"><tr><th>对象</th><th>参考表</th><th>目标表</th><th>风险与审阅</th></tr></thead>
                <tbody>{result.map((row, i) => <tr key={i}>
                  <td>{row.object}</td><td>{row.source}</td><td>{row.target}</td>
                  <td>{row.risk}{row.sql && <label className="cbui-row">
                    <input type="checkbox" checked={selected.has(i)} disabled={busy || (nextColumn >= 0 && i > nextColumn)}
                      aria-label={'加入脚本 ' + row.object} onChange={e => {
                        setSelected(e.target.checked ? new Set([...selected, i]) : new Set([...selected].filter(n => n < i)));
                      }} />
                    加入脚本
                  </label>}</td>
                </tr>)}</tbody>
              </table>
            </div>
            <p className="text-[var(--cb-secondary)]">
              SQL 草稿仅支持按顺序勾选末尾新增的普通可空列。取消前列会同时移除后续列。部署结构需另行预览和确认。
            </p>
          </>}
          {!!selected.size && !script && <Alert tone="warning">无法生成连续的新增列脚本，请重新核对列顺序。</Alert>}
          {script && <pre className="whitespace-pre-wrap select-text font-mono text-xs">{script}</pre>}
        </>}
      </div>
    </DialogBody>
    <DialogFooter>
      <span className="mr-auto text-xs text-[var(--cb-secondary)]">{script ? '审阅 SQL 仅打开查询标签。' : '部署前需核对目标和变更步骤。'}</span>
      <Button variant="ghost" onClick={close}>关闭</Button>
      <Button variant={creating ? 'primary' : 'secondary'} disabled={!!issue || !!unavailable || busy}
        onClick={() => setDeploying(true)}>部署结构</Button>
      {!creating && <Button variant={script ? 'secondary' : 'primary'} busy={busy} disabled={!!issue} onClick={() => compare()}>
        {result ? '重新对比' : '对比结构'}
      </Button>}
      {script && <Button variant="primary" disabled={!!issue || busy} onClick={() => compare(true)}>在目标库审阅 SQL</Button>}
    </DialogFooter>
  </Dialog>
  {deploying && <SchemaDeploymentDialog mode={mode} source={source} target={target} sourceTables={sourceTables} targetTables={targetTables}
    close={() => setDeploying(false)} invalidate={() => { setResult(undefined); setSelected(new Set()); setError(''); }}/>}
  </>;
}
