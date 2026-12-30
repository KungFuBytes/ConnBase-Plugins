import { assertReadOnlySql } from '@host/sdk/readOnlySql';
import type { SqlPush } from '@host/sdk/adapter';
import type { TransferTable } from '@host/src/shared/types/transfer';
import type { ColumnMeta } from '@host/src/shared/types/database';
import type { ExportFilter } from '@host/src/shared/types/workspace';
import { assertGridFilter } from '../../shared/utils/gridFilters';
import { isSqlDb, qualifyTable, quoteIdent } from '@host/src/shared/utils/sqlUtils';
import type { ConnectionRegistry } from '@host/src/main/drivers/registry';
import { comparisonTable } from '@host/src/shared/utils/comparisonRows';
import { decodeSqliteText, sqliteProjection } from '@host/src/main/io/sqliteComparison';

export function tableReader(registry: ConnectionRegistry, source: TransferTable, columns: ColumnMeta[], filter?: ExportFilter,
  projection: 'all'|'keys'|'comparison'|'transfer' = 'all') {
  const {connectionId,table,database,schema} = source;
  const {type} = registry.getSession(connectionId).config;
  if (!isSqlDb(type) || !columns.length || new Set(columns.map(c=>c.name)).size !== columns.length) {
    throw Error('无法确认读取范围或表结构。');
  }
  const adapter = registry.getSqlAdapter(connectionId);
  const stream = adapter.capabilities?.['sql.stream-rows'];
  const fields = columns.filter(c=>projection!=='keys'||c.primaryKey).map(c=>c.name);
  if (!fields.length) throw Error('无法核对完整主键。');
  const order: string[] = [];
  const sqliteExact = projection !== 'all' && type === 'sqlite';
  const select = projection === 'all' ? '*' : sqliteExact ? sqliteProjection(fields) :
    fields.map(name => quoteIdent(name, type)).join(', ');
  const from = sqliteExact ? comparisonTable(source, type) : qualifyTable(table,type,database,schema);
  let sql = 'SELECT '+select+' FROM '+from;
  if (filter !== undefined) {
    if (!filter || !Number.isSafeInteger(filter.totalRows) || filter.totalRows < 0 ||
        !['ASC','DESC'].includes(filter.sortDirection)) throw Error('需要有效的筛选和排序。');
    assertGridFilter(filter.whereClause,type);
    sql += ' WHERE ('+filter.whereClause+')';
    if (filter.sortColumn !== undefined) {
      if (!fields.includes(filter.sortColumn)) throw Error('排序字段已变化，请刷新表格。');
      order.push(quoteIdent(filter.sortColumn,type)+' '+filter.sortDirection);
    }
  }
  // Hash partitioning compares complete keys regardless of database sort order.
  if (projection!=='comparison') {
    for (const c of columns) if (c.primaryKey && c.name !== filter?.sortColumn) order.push(quoteIdent(c.name,type));
  }
  if (order.length) sql += ' ORDER BY '+order.join(', ');
  assertReadOnlySql(sql,type);
  return async (push: SqlPush,signal: AbortSignal) => {
    if (typeof stream !== 'function') throw Error('源连接器未声明流式读取能力。');
    let count = 0;
    const check = () => {
      signal.throwIfAborted();
      if (registry.getSqlAdapter(connectionId)!==adapter) throw Error('来源连接已变化，请重试。');
    };
    check();
    const committed = type==='sqlite' && projection==='transfer';
    await stream({sql,fields,database,...(committed && {requireCommitted:true as const})},async rows => {
      check();
      if (!Array.isArray(rows) || rows.length>128 || rows.some(row => !row || Object.keys(row).length!==fields.length ||
          fields.some(name=>!Object.hasOwn(row,name) || row[name]===undefined))) throw Error('读取到不完整的字段或批次。');
      if (sqliteExact) for (const row of rows) decodeSqliteText(row, fields);
      await push(rows);
      count += rows.length;
      // Yield even for a fully synchronous in-memory SQLite source.
      await new Promise<void>(resolve=>setImmediate(resolve));
      check();
    },signal);
    check();
    if (filter && count!==filter.totalRows) throw Error('匹配行数已变化或结果不完整，请刷新表格后重试。');
    return count;
  };
}
