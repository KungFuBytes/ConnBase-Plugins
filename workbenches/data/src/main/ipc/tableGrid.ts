import type { BrowserWindow } from 'electron';
import type { ApplyMutationsRequest, ColumnMeta, TableDataRequest, TableStructure } from '@host/src/shared/types/database';
import type { ConnectionRegistry } from '@host/src/main/drivers/registry';
import { assertGridFilter } from '../../shared/utils/gridFilters';
import { isSqlDb } from '@host/src/shared/utils/sqlUtils';

type GridRegistry = Pick<ConnectionRegistry, 'getSession' | 'getSqlAdapter'>;

function record(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function matchesColumns(values: Record<string, unknown>, names: string[]) {
  return Object.keys(values).length === names.length && names.every(name => Object.hasOwn(values, name));
}

function scalar(value: unknown) {
  if (typeof value === 'number') {
    return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value));
  }
  return typeof value === 'boolean' || (typeof value === 'string' && !value.includes('\0'));
}

function primaryKeyColumns(columns: ColumnMeta[]) {
  if (columns.some(c => !c.name || typeof c.primaryKey !== 'boolean') ||
      new Set(columns.map(c => c.name)).size !== columns.length) return [];
  return columns.filter(c => c.primaryKey).map(c => c.name);
}

// Use the same column order for all entries. Never build a key from an entire record.
function identity(values: Record<string, unknown>, names: string[]) {
  const key = names.map(name => Object.hasOwn(values, name) ? values[name] : undefined);
  if (!key.every(value => scalar(value) && String(value).trim() !== '')) return;
  return JSON.stringify(key.map(String));
}

function writeRestriction(registry: GridRegistry, connectionId: string) {
  const { config, adapter } = registry.getSession(connectionId);
  if (config.readOnly) return '连接已启用只读模式';
  if (adapter.capabilities?.['sql.safe-mutations'] !== true) {
    return '当前连接器不支持在事务中校验原值和影响行数';
  }
}

const noKey = '缺少可靠的主键，无法唯一定位记录';
const invalidKey = '主键值缺失、重复或无法精确表示';

export async function getGridData(registry: GridRegistry, req: TableDataRequest) {
  if (!req || !Number.isSafeInteger(req.page) || req.page < 1 ||
      !Number.isSafeInteger(req.pageSize) || req.pageSize < 1 ||
      !Number.isSafeInteger((req.page - 1) * req.pageSize) ||
      (req.sortColumn !== undefined && typeof req.sortColumn !== 'string') ||
      (req.sortDirection !== undefined && req.sortDirection !== 'ASC' && req.sortDirection !== 'DESC')) {
    throw new Error('分页或排序参数无效。');
  }
  const adapter = registry.getSqlAdapter(req.connectionId);
  if (req.whereClause !== undefined) {
    const { type } = registry.getSession(req.connectionId).config;
    if (!isSqlDb(type)) throw new Error('请选择 SQL 连接。');
    assertGridFilter(req.whereClause, type);
  }
  const data = await adapter.getTableData(req);
  if (adapter !== registry.getSqlAdapter(req.connectionId)) throw new Error('连接已更换，请重新加载。');
  const keys = primaryKeyColumns(data.columns);
  let reason = !keys.length ? noKey : writeRestriction(registry, req.connectionId) || data.mutationReadOnlyReason;
  if (!reason) {
    const seen = new Set<string>();
    for (const row of data.rows) {
      const id = identity(row, keys);
      if (!id || seen.has(id)) {
        reason = invalidKey;
        break;
      }
      if (data.columns.some(c => !Object.hasOwn(row, c.name) || row[c.name] === undefined)) {
        reason = '当前页缺少完整的列原值';
        break;
      }
      seen.add(id);
    }
  }
  return { ...data, mutationReadOnlyReason: reason };
}

function checkValues(values: unknown, allowed: Set<string>) {
  if (!record(values)) throw new Error('变更值或原值格式无效。');
  for (const [name, value] of Object.entries(values)) {
    if (!allowed.has(name)) throw new Error(`不能写入主键或未知列「${name}」。`);
    if (value !== null && !scalar(value)) throw new Error(`列「${name}」的值无法精确比较。`);
  }
}

export async function applyGridMutations(registry: GridRegistry, req: ApplyMutationsRequest,
  beforeWrite?: (structure:TableStructure)=>void) {
  if (!req || typeof req.connectionId !== 'string' || typeof req.database !== 'string' ||
      typeof req.table !== 'string' || !req.table || (req.schema !== undefined && typeof req.schema !== 'string') ||
      !Array.isArray(req.mutations) || !req.mutations.length) throw new Error('表格变更请求无效。');
  const adapter = registry.getSqlAdapter(req.connectionId);
  const reason = writeRestriction(registry, req.connectionId);
  if (reason) throw new Error(reason);
  const structure = await adapter.getTableStructure(req.database, req.table, req.schema);
  const { columns } = structure;
  if (adapter !== registry.getSqlAdapter(req.connectionId)) throw new Error('连接已更换，请重新加载。');
  const keys = primaryKeyColumns(columns);
  if (!keys.length) throw new Error(noKey);
  const names = new Set(columns.map(c => c.name));
  const writable = new Set(columns.filter(c => !c.primaryKey).map(c => c.name));
  const seen = new Set<string>();
  for (const change of req.mutations) {
    if (!record(change)) throw new Error('表格变更格式无效。');
    if (change.type === 'insert') {
      if (!matchesColumns(change, ['type', 'values'])) throw new Error('新增行格式无效。');
      checkValues(change.values, names);
      continue;
    }
    if (change.type !== 'update' && change.type !== 'delete') throw new Error('不支持的表格变更类型。');
    const fields = change.type === 'delete' ? ['type', 'primaryKeys', 'originalValues']
      : ['type', 'primaryKeys', 'originalValues', 'changes'];
    if (!matchesColumns(change, fields)) throw new Error('变更格式无效，请提供完整主键和列原值。');
    if (!record(change.primaryKeys) || !matchesColumns(change.primaryKeys, keys)) {
      throw new Error('行标识必须且只能包含完整主键。');
    }
    const id = identity(change.primaryKeys, keys);
    if (!id || seen.has(id)) throw new Error(invalidKey);
    seen.add(id);
    if (change.type === 'update') {
      checkValues(change.changes, writable);
      if (!Object.keys(change.changes).length) throw new Error('没有要修改的列。');
    }
    const required = change.type === 'update' ? Object.keys(change.changes) : [...writable];
    if (!record(change.originalValues) || !matchesColumns(change.originalValues, required)) {
      throw new Error('缺少匹配的列原值，请重新加载。');
    }
    checkValues(change.originalValues, writable);
  }
  // Drivers recheck the snapshot and affected row count inside their own transaction.
  beforeWrite?.(structure);
  return adapter.applyMutations(req);
}

/** Intercept normal closes only. A security lock must still destroy the old document. */
export function protectGridDrafts(win: BrowserWindow) {
  const contents = win.webContents;
  let pending = false;
  contents.ipc.on('window:gridDrafts', (event, value) => {
    if (event.senderFrame === contents.mainFrame && typeof value === 'boolean') pending = value;
  });
  contents.on('did-navigate', () => { pending = false; });
  contents.on('render-process-gone', () => { pending = false; });
  contents.on('before-input-event', (event, input) => {
    if (!pending || input.type !== 'keyDown') return;
    if (input.key === 'F5' || ((input.control || input.meta) && input.key.toLowerCase() === 'r')) {
      event.preventDefault();
      if (!input.isAutoRepeat) contents.send('window:reviewGridDrafts', 'reload');
    }
  });
  win.on('close', event => {
    if (!pending) return;
    event.preventDefault();
    contents.send('window:reviewGridDrafts', 'window');
  });
}
