import { createHash, randomUUID } from 'node:crypto';
import { assertReadOnlySql } from '@host/sdk/readOnlySql';
import type { ColumnMeta } from '@host/src/shared/types/database';
import type { ComparedRow, ComparisonMapping, ComparisonMatch, ComparisonSummary, DifferenceType } from '@host/src/shared/types/rowComparison';
import { differenceTypes } from '@host/src/shared/types/rowComparison';
import type { TransferTable } from '@host/src/shared/types/transfer';
import { canonical, ComparisonError, comparisonTable, definition, inspect, projection, rowId } from '@host/src/shared/utils/comparisonRows';
import { comparisonKeyCodec, mappedConversions } from '@host/src/shared/utils/comparisonConversion';
import { conversionTargets, precisePostgresColumns, validateDestinations } from './conversionTargets';
import { checkSqliteSource } from '@host/src/main/io/sqliteComparison';
import type { ConnectionRegistry } from '@host/src/main/drivers/registry';
import { ComparisonSpool } from './comparisonSpool';
import type { IoJob } from '@host/src/main/io/jobs';
import { tableReader } from './tableReader';
import { captureScope, type SyncScope } from './comparisonScope';
import { captureDeletion } from './selectedDelete';
import { assertAbsent, assertBusinessKey, comparisonKeys } from './comparisonKeys';
import { mappingChoices, mappingVersions, resolveMapping, rightField } from './comparisonMapping';

type Row = Record<string, unknown>;
const partitions = 128;
const mib = 1024 * 1024;
const changed = '连接、行数或表结构已变化，或流式读取不完整，请重新对比。';
const duplicate = '发现重复主键，无法可靠对齐，请重新对比。';
const invalid = '请选择同一引擎中的两张不同表。';
const unsafeName = /[;\\\0]|--|\/\*/;

function endpoint(registry: ConnectionRegistry, t: TransferTable) {
  if (!t || Object.keys(t).some(k => !['connectionId', 'database', 'schema', 'table'].includes(k)) ||
      [t.connectionId, t.database, t.table, ...(t.schema === undefined ? [] : [t.schema])]
        .some(s => typeof s !== 'string' || !s.trim() || s.length > 1024 || unsafeName.test(s))) {
    throw new ComparisonError('请指定有效的连接、数据库和表。');
  }
  const adapter = registry.getSqlAdapter(t.connectionId);
  const type = registry.getSession(t.connectionId).config.type;
  if ((type !== 'mysql' && type !== 'postgresql' && type !== 'sqlite') ||
      typeof adapter.capabilities?.['sql.stream-rows'] !== 'function') {
    throw new ComparisonError('请使用支持流式读取的 MySQL、PostgreSQL 或 SQLite 连接器。');
  }
  if (type !== 'postgresql' && t.schema !== undefined) throw new ComparisonError(invalid);
  const table = type === 'postgresql' ? { ...t, schema: t.schema ?? 'public' } : t;
  const sql = 'SELECT COUNT(*) AS cb_count FROM ' + comparisonTable(table, type);
  assertReadOnlySql(sql, type);
  return {
    type, table, adapter,
    check() {
      if (registry.getSqlAdapter(t.connectionId) !== adapter) throw new ComparisonError(changed);
    },
    async columns(signal: AbortSignal) {
      if (type === 'sqlite') await checkSqliteSource(adapter, table, signal);
      signal.throwIfAborted();
      const result = await adapter.getTableStructure(t.database, t.table, table.schema);
      signal.throwIfAborted();
      if (type === 'sqlite') await checkSqliteSource(adapter, table, signal);
      if (result.schema !== table.schema) throw new ComparisonError(changed);
      const columns=inspect(table, result);
      return type==='postgresql' ? precisePostgresColumns(adapter,table,columns,signal) : columns;
    },
    async count(signal: AbortSignal) {
      const result = await adapter.executeQuery(sql, t.database, signal);
      const [set] = result.results;
      const n = set?.rows[0]?.cb_count;
      if (result.hasError || result.results.length !== 1 || set.error || set.cancelled ||
          set.rows.length !== 1 || set.rowCount !== 1 || !/^\d+$/.test(String(n))) {
        throw new ComparisonError('无法核对表行数，请检查读取权限。');
      }
      if (Number(n) > 1_000_000) throw new ComparisonError('每侧最多读取 100 万行，未生成结果。');
      return Number(n);
    },
  };
}

export interface ComparisonData {
  deleteIdentity?:string;
  summary: ComparisonSummary;
  checkConverted: Awaited<ReturnType<typeof conversionTargets>>;
  leftColumns: ColumnMeta[];
  rightNames: ReadonlyMap<string,string>|undefined;
  // The encrypted spool retains internal IDs for verification. Only matching columns
  // and comparable fields can be searched, displayed or exported.
  identities?: { left: string[]; right: string[] };
  scope: SyncScope;
  left: TransferTable;
  right: TransferTable;
  spool: ComparisonSpool<ComparedRow>;
  check: () => void;
}

export type ApproveKeyExchange = (left: TransferTable, right: TransferTable, keys: string[], purpose?:'delete') => Promise<boolean>;

async function inputs(registry: ConnectionRegistry, left: TransferTable, right: TransferTable,
    job: IoJob, guard: () => void) {
  const a = endpoint(registry, left);
  const b = endpoint(registry, right);
  if (a.type !== b.type || (left.connectionId === right.connectionId && left.database === right.database &&
      a.table.schema === b.table.schema && left.table === right.table)) throw new ComparisonError(invalid);
  const check = () => {
    guard();
    a.check();
    b.check();
  };
  const active = () => { job.signal.throwIfAborted(); check(); };
  active();
  const ca = await a.columns(job.signal);
  active();
  const cb = await b.columns(job.signal);
  active();
  const choices = async (signal:AbortSignal) => {
    const versions=await mappingVersions(a,b,signal,check);
    return { catalog:mappingChoices(a,b,ca,cb,versions), verified:versions.every(id=>id!==null) };
  };
  const catalog = (signal: AbortSignal, mapping:ReadonlyMap<string,string>|undefined) =>
    comparisonKeys(registry, a.table, b.table, [ca, cb], signal, check, mapping);
  return { a, b, ca, cb, active, check, catalog, choices };
}

export async function listComparisonMapping(registry: ConnectionRegistry, left: TransferTable, right: TransferTable,
    job: IoJob, guard: () => void) {
  const { choices } = await inputs(registry, left, right, job, guard);
  return (await choices(job.signal)).catalog;
}

export async function listComparisonKeys(registry: ConnectionRegistry, left: TransferTable, right: TransferTable,
    mapping:ComparisonMapping, job: IoJob, guard: () => void) {
  const { catalog, choices } = await inputs(registry, left, right, job, guard);
  const snapshot=mapping?.kind==='names' ? undefined : await choices(job.signal);
  const names=resolveMapping(mapping,'unique',snapshot?.catalog);
  const result=await catalog(job.signal,names);
  if (mapping.kind==='partial') {
    result.options=result.options.filter(option=>option.fields.length<mapping.pairs.length);
  }
  return result;
}

function businessColumns(ca: ColumnMeta[], cb: ColumnMeta[], keys: string[]) {
  const use = (cols: ColumnMeta[]) => cols.filter(c => !c.primaryKey).map(c => ({...c, primaryKey:keys.includes(c.name)}));
  const { fields, excluded } = projection(use(ca), use(cb));
  const primary = (cols: ColumnMeta[]) => cols.filter(c => c.primaryKey).map(c => c.name);
  return { keys, fields, excluded, identities: { left: primary(ca), right: primary(cb) } };
}

async function comparisonPlan(registry: ConnectionRegistry, left: TransferTable, right: TransferTable,
  mapping:ComparisonMapping, match: ComparisonMatch, job: IoJob, guard: () => void) {
  const invalidMatch = '匹配键或唯一索引已变化，请重新选择。';
  if (!match || (match.kind === 'primary' ? Object.keys(match).length !== 1 :
      match.kind !== 'unique' || Object.keys(match).length !== 5 || !Array.isArray(match.fields) ||
      !match.fields.length || !match.stamp)) throw new ComparisonError(invalidMatch);
  const { a, b, ca, cb, active, check, catalog, choices } = await inputs(registry, left, right, job, guard);
  const snapshot=mapping?.kind==='names' ? undefined : await choices(job.signal);
  const rightNames=resolveMapping(mapping,match.kind,snapshot?.catalog);
  const verifyIndex = async (signal: AbortSignal) => {
    if (match.kind !== 'unique') return;
    const { stamp, options } = await catalog(signal,rightNames);
    if (match.stamp !== stamp || !options.some(key => key.leftIndex === match.leftIndex &&
        key.rightIndex === match.rightIndex && JSON.stringify(key.fields) === JSON.stringify(match.fields))) {
      throw new ComparisonError(invalidMatch);
    }
  };
  await verifyIndex(job.signal);
  const verifyMatch=async (signal:AbortSignal)=>{
    if (snapshot && (await choices(signal)).catalog.stamp!==snapshot.catalog.stamp) {
      throw new ComparisonError('映射的库表已变化，请重新核对字段映射。');
    }
    await verifyIndex(signal);
  };
  const primary = (columns:ColumnMeta[])=>columns.filter(c=>c.primaryKey).map(c=>c.name);
  function layout() {
    if (!rightNames) return match.kind==='unique' ? businessColumns(ca,cb,match.fields)
      : {...projection(ca,cb),identities:undefined};
    const keys = match.kind==='unique' ? match.fields : primary(ca);
    const identities = match.kind==='unique' ? {left:primary(ca),right:primary(cb)} : undefined;
    return {keys, fields:[...rightNames.keys()].filter(f=>!keys.includes(f)), excluded:[], identities};
  }
  const { keys, fields, excluded, identities } = layout();
  const codec=comparisonKeyCodec(mapping,keys);
  if (mapping.kind==='partial' && !fields.length) throw new ComparisonError('请在业务键以外至少配对一个普通列。');
  const names = new Set([...keys, ...fields, ...identities?.left ?? [], ...identities?.right ?? []]);
  if ([...names].some(name => unsafeName.test(name))) throw new ComparisonError('列名含不支持的字符。');
  active();
  return { a, b, ca, cb, active, check, verifyMatch, keys, fields, excluded, identities, rightNames, codec,
    unverified:snapshot?.verified===false };
}

export async function listComparisonFields(registry: ConnectionRegistry, left: TransferTable, right: TransferTable,
    mapping:ComparisonMapping, match: ComparisonMatch, job: IoJob, guard: () => void) {
  return (await comparisonPlan(registry, left, right, mapping, match, job, guard)).fields;
}

export async function compareLargeTables(registry: ConnectionRegistry, left: TransferTable, right: TransferTable,
  mapping:ComparisonMapping, match: ComparisonMatch, ignored: string[], job: IoJob, guard: () => void,
  approveExchange?: ApproveKeyExchange): Promise<ComparisonData> {
  const { a, b, ca, cb, active, check, verifyMatch, keys, fields: ordinary, excluded, identities, rightNames, codec, unverified } =
    await comparisonPlan(registry, left, right, mapping, match, job, guard);
  const targetName=(name:string)=>rightField(rightNames,name);
  const rightKeys=keys.map(targetName);
  const invalidIgnored = '忽略列无效，请按当前表结构重新选择普通列。';
  if (!Array.isArray(ignored) || ignored.length > ordinary.length ||
      Object.keys(ignored).length !== ignored.length) throw new ComparisonError(invalidIgnored);
  const omit = new Set(ignored);
  const ordered = ordinary.filter(name => omit.has(name));
  if (ordered.length !== ignored.length || ordered.some((name, i) => ignored[i] !== name)) {
    throw new ComparisonError(invalidIgnored);
  }
  const fields = ordinary.filter(name => !omit.has(name));
  if (mapping.kind==='partial' && !fields.length) throw new ComparisonError('局部映射至少要保留一个普通列参与对比。');
  const rightFields=fields.map(targetName);
  const conversions=mappedConversions(mapping);
  const checkConverted=await conversionTargets(b,cb,mapping,job.signal);
  active();
  const checkReverse=await validateDestinations(a,ca,[...codec.rules].map(([key,rule])=>
    ({left:key,right:key,conversion:rule.inverse})),job.signal);
  active();
  const signature = JSON.stringify([definition(ca), definition(cb)]);
  const initial = await captureScope(registry,a.table,b.table,[ca,cb],excluded,job.signal);
  const scope: SyncScope = identities || rightNames ? {
    sync: initial.sync.disabled ? initial.sync : unverified
      ? { ...initial.sync, disabled:'无法核实映射表是否被重建，本次只允许查看和导出。' }
      : identities && !fields.length ? { ...initial.sync, disabled: '没有可更新的非键字段。' } : initial.sync,
    async recheck(signal) {
      await initial.recheck(signal);
      await verifyMatch(signal);
    },
  } : initial;
  active();
  const deletion=await captureDeletion(registry,a.table,b.table,rightKeys,[...rightKeys,...ordinary.map(targetName)],
    scope.sync.disabled || (identities || mapping.kind==='partial'?'删除需要完整主键匹配和全列映射。':undefined),job.signal);
  active();
  const leftRows = await a.count(job.signal);
  active();
  const rightRows = await b.count(job.signal);
  active();
  const counts = { left: 0, right: 0, changed: 0, same: 0 };

  async function read(index: number, table: TransferTable, columns: ColumnMeta[], total: number, input: ComparisonSpool<Row>) {
    let seen = 0;
    active();
    job.progress('preview', 0, total, index);
    const primary = index === 0 ? identities?.left : identities?.right;
    const localKeys = index === 0 ? keys : rightKeys;
    const localFields = index === 0 ? ordinary : ordinary.map(targetName);
    const validate=fields.flatMap(name=>{
      const converter=conversions.get(name);
      return converter ? [{source:name,name:index===0?name:targetName(name),read:index===0?converter.left:converter.right}] : [];
    });
    // Keep ignored values only in the host for whole-row insert previews and conflict checks.
    const projected = new Set([...localKeys, ...localFields, ...primary ?? []]);
    const stream = tableReader(registry, table, columns.filter(c => projected.has(c.name)), undefined, 'comparison');
    await stream(async rows => {
      active();
      if (seen + rows.length > total) throw new ComparisonError(changed);
      for (const row of rows) {
        if (primary) {
          assertBusinessKey(row, localKeys, columns, a.type);
          rowId(row, primary);
        }
        const key = codec.id(row,index===0?'left':'right',localKeys,index===0?checkConverted:checkReverse);
        // Validate even one-sided records. Retain only the originals so later
        // conflict checks and reports have the exact source and target values.
        for (const {name,source,read} of validate) {
          try {
            const value=read(row[name]);
            if (index===0) checkConverted(source,value);
          }
          catch (err) {
            if (!(err instanceof ComparisonError)) throw err;
            throw new ComparisonError((index===0?'左方':'右方')+'列「'+name+'」'+err.message);
          }
        }
        // Hashes select a partition only. A collision cannot make two keys equal.
        const part = createHash('sha256').update(key).digest()[0] % partitions;
        await input.append(part, row, true);
        for (const field of localFields) canonical(row[field]);
      }
      seen += rows.length;
      if (seen % 1024 < rows.length || seen === total) job.progress('preview', seen, total, index);
    }, job.signal);
    active();
    if (seen !== total) throw new ComparisonError(changed);
    await input.flush();
    active();
  }

  const spool = await ComparisonSpool.create<ComparedRow>(768 * mib);
  const missing = { left: [] as Row[], right: [] as Row[] };
  let granted = left.connectionId === right.connectionId;
  async function verifyMissing(side: 'left' | 'right') {
    const rows = missing[side];
    if (!rows.length) return;
    active();
    if (!granted) {
      const labels=keys.map((key,i)=>key===rightKeys[i]?key:key+' → '+rightKeys[i]);
      granted = await approveExchange?.(a.table,b.table,labels) === true;
      active();
      if (!granted) throw new ComparisonError('未允许跨连接核验匹配键，已停止对比。');
      await verifyMatch(job.signal);
    }
    await assertAbsent(registry, side === 'left' ? b.table : a.table, side==='left'?rightKeys:keys, rows, job.signal, active);
    rows.length = 0;
  }
  async function save(status: DifferenceType, row: Row, different: string[] = [], other?: Row) {
    const key = Object.fromEntries(keys.map((name,i) => [name, row[status==='right'?rightKeys[i]:name]]));
    if ((identities || codec.rules.size) && status !== 'changed') {
      const opposite=codec.opposite(key,status,status==='left'?rightKeys:keys);
      missing[status].push(opposite);
      if (missing[status].length === 100) await verifyMissing(status);
    }
    counts[status]++;
    await spool.append(differenceTypes.indexOf(status), {
      status, key, different, left: status === 'right' ? undefined : row, right: status === 'right' ? row : other,
    });
  }

  async function join(lhs: ComparisonSpool<Row>, rhs: ComparisonSpool<Row>) {
    let processed = 0;
    for (let part = 0; part < partitions; part++) {
      const pending = new Map<string, Row>();
      const seen = new Set<string>();
      for await (const rows of lhs.blocks(part)) {
        active();
        for (const row of rows) {
          const id = codec.id(row,'left');
          if (pending.has(id)) throw new ComparisonError(identities ? '左方业务键重复，已停止对比。' : duplicate);
          pending.set(id, row);
        }
        processed += rows.length;
      }
      for await (const rows of rhs.blocks(part)) {
        active();
        for (const row of rows) {
          const id = codec.id(row,'right',rightKeys);
          if (seen.has(id)) throw new ComparisonError(identities ? '右方业务键重复，已停止对比。' : duplicate);
          seen.add(id);
          const l = pending.get(id);
          if (!l) await save('right', row);
          else {
            pending.delete(id);
            const diff = fields.filter((f,i) => {
              const rule=conversions.get(f), right=row[rightFields[i]];
              return rule ? rule.left(l[f])!==rule.right(right) :
                JSON.stringify(canonical(l[f]))!==JSON.stringify(canonical(right));
            });
            if (diff.length) await save('changed', l, diff, row);
            else counts.same++;
          }
        }
        processed += rows.length;
      }
      for (const row of pending.values()) {
        job.signal.throwIfAborted();
        await save('left', row);
      }
      job.progress('preview', processed, leftRows + rightRows, 2);
    }
    await verifyMissing('left');
    await verifyMissing('right');
    await spool.flush();
  }

  try {
    const lhs = await ComparisonSpool.create<Row>(256 * mib);
    try {
      await read(0, a.table, ca, leftRows, lhs);
      const rhs = await ComparisonSpool.create<Row>(256 * mib);
      try {
        await read(1, b.table, cb, rightRows, rhs);
        await join(lhs, rhs);
      } finally { await rhs.close(); }
    } finally { await lhs.close(); }
    active();
    if (counts.same + counts.changed + counts.left !== leftRows ||
        counts.same + counts.changed + counts.right !== rightRows ||
        await a.count(job.signal) !== leftRows) throw new ComparisonError(changed);
    active();
    if (await b.count(job.signal) !== rightRows) throw new ComparisonError(changed);
    active();
    const currentA = await a.columns(job.signal);
    active();
    if (JSON.stringify([definition(currentA), definition(await b.columns(job.signal))]) !== signature) {
      throw new ComparisonError(changed);
    }
    active();
    if (!scope.sync.disabled) await scope.recheck(job.signal);
    else await verifyMatch(job.signal);
    active();
    return {
      left: a.table, right: b.table, check, checkConverted, spool, leftColumns:ca, scope, identities, rightNames,
      deleteIdentity:deletion.identity,
      summary: { kind: 'report', token: randomUUID(), counts, keys, fields, ignored: ordered, excluded, leftRows, rightRows, match, mapping,
        sync:{...scope.sync},...(counts.right?{deletion:deletion.disabled?{disabled:deletion.disabled}:{}}:{}) },
    };
  } catch (error) {
    await spool.close();
    throw error;
  }
}
