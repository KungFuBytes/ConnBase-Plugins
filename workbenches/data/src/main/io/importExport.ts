import fs from 'node:fs';
import path from 'node:path';
import { beginFileOutput } from '@host/src/main/io/fileOutput';
import Papa from 'papaparse';
import { assertReadOnlySql } from '@host/sdk/readOnlySql';
import { assertGridFilter } from '../../shared/utils/gridFilters';
import type { DatasetExportRequest, ExportFormat, ExportRequest } from '@host/src/shared/types/workspace';
import { reviewForExport } from './importDataset';
import { reviewWorkbook } from './reviewWorkbook';
import { tableReader } from './tableReader';
import type { IoJob } from '@host/src/main/io/jobs';
import {
  buildInsertSqlExport, escapeSqlLiteral, isSqlDb, qualifyTable, quoteIdent, type SqlDialect,
} from '@host/src/shared/utils/sqlUtils';
import type { ConnectionRegistry } from '@host/src/main/drivers/registry';

export { parseImportRecords } from './importRecords';
export { handleImportRequest, importDatasetFromFile } from './importDataset';

export {serializeExportContent} from '@host/src/main/io/exportContent';
import {serializeExportContent} from '@host/src/main/io/exportContent';
async function readMatches(req: Extract<ExportRequest, { scope: 'matching' }>, registry: ConnectionRegistry) {
  const { dbType, filter, database, schema, tableOrCollection } = req;
  if (!isSqlDb(dbType) || typeof filter?.whereClause !== 'string' || !filter.whereClause.trim()
      || !Number.isSafeInteger(filter.totalRows) || filter.totalRows < 0
      || !['ASC', 'DESC'].includes(filter.sortDirection)) {
    throw new Error('导出范围需要已应用的筛选和有效的排序。');
  }
  const { whereClause, sortColumn, sortDirection, totalRows } = filter;
  // Validate the fragment by itself, so it cannot close the outer WHERE group.
  assertGridFilter(whereClause, dbType);
  const adapter = registry.getSqlAdapter(req.connectionId);
  const { columns } = await adapter.getTableStructure(database, tableOrCollection, schema);
  if (sortColumn !== undefined && !columns.some(c => c.name === sortColumn)) {
    throw new Error('排序字段已变化，请刷新表格后重试。');
  }
  // One SELECT avoids offset drift. Primary keys resolve ties in the requested order.
  const order = columns.filter(c => c.primaryKey && c.name !== sortColumn).map(c => quoteIdent(c.name, dbType));
  if (sortColumn !== undefined) order.unshift(`${quoteIdent(sortColumn, dbType)} ${sortDirection}`);
  const sql = `SELECT * FROM ${qualifyTable(tableOrCollection, dbType, database, schema)} WHERE (${whereClause})` +
    (order.length ? ` ORDER BY ${order.join(', ')}` : '');
  assertReadOnlySql(sql, dbType);
  const result = await adapter.executeQuery(sql, database);
  const [set] = result.results;
  if (result.hasError || result.results.length !== 1 || set.error || set.cancelled) {
    throw new Error(set?.error || '筛选结果读取中断，未写入文件。');
  }
  if (set.rows.length !== totalRows) throw new Error('匹配行数已变化或结果不完整，请刷新表格后重试。');
  return set.rows;
}

async function readExportRows(req: DatasetExportRequest, registry: ConnectionRegistry) {
  const invalidScope = '请明确选择导出范围。';
  if ('exportWholeTable' in req) throw new Error(invalidScope);
  if (req.scope === 'page' || req.scope === 'selected') {
    if (!Array.isArray(req.rows) || 'filter' in req || req.rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
      throw new Error(invalidScope);
    }
    return req.rows;
  }
  if ('rows' in req || (req.scope !== 'matching' && (req.scope !== 'table' || 'filter' in req))) {
    throw new Error(invalidScope);
  }
  const { connectionId, dbType, database, tableOrCollection, schema } = req;
  if (registry.getSession(connectionId).config.type !== dbType) throw new Error('连接类型已变化，请重新选择。');
  if (req.scope === 'matching') return readMatches(req, registry);
  if (isSqlDb(dbType)) return registry.getSqlAdapter(connectionId).getAllRows(database, tableOrCollection, schema);
  if (dbType === 'mongodb') return registry.getMongoAdapter(connectionId).getAllDocuments(database, tableOrCollection);
  if (dbType === 'elasticsearch') return registry.getEsAdapter(connectionId).getAllDocuments(tableOrCollection);
  throw new Error('该连接不支持整表导出。');
}

type WriteFile = (file: fs.promises.FileHandle) => Promise<void>;

export async function publishFile(filePath: string, content: string | Uint8Array | WriteFile, signal?: AbortSignal) {
  const output=await beginFileOutput(filePath);
  try {
    signal?.throwIfAborted();
    if (typeof content==='function') await content(output.file);
    else await output.file.writeFile(content);
    await output.finish(()=>signal?.throwIfAborted());
  } finally {
    await output.discard();
  }
}

async function publishExport(filePath: string, content: string | Uint8Array, rowCount: number, job?: IoJob) {
  await publishFile(filePath, async handle => {
    await handle.writeFile(content);
    job?.progress('export', rowCount, rowCount);
  }, job?.signal);
  return { rowCount };
}

async function streamExport(filePath:string, req:Extract<DatasetExportRequest,{scope:'matching'|'table'}>,
  registry:ConnectionRegistry, job?:IoJob) {
  const {connectionId,tableOrCollection:table,dbType,database,schema,format}=req;
  const filter=req.scope==='matching'?req.filter:undefined;
  if (!isSqlDb(dbType) || 'rows' in req || 'exportWholeTable' in req ||
      (req.scope==='matching' ? !filter : 'filter' in req)) throw Error('请明确选择导出范围。');
  const adapter=registry.getSqlAdapter(connectionId);
  const {columns}=await adapter.getTableStructure(database,table,schema);
  if (adapter!==registry.getSqlAdapter(connectionId)) throw Error('来源连接已变化。');
  const read=tableReader(registry,{connectionId,database,schema,table},columns,filter);
  const fields=columns.map(c=>c.name);
  const insert='INSERT INTO '+qualifyTable(table,dbType,database,schema)+' ('+
    fields.map(f=>quoteIdent(f,dbType)).join(', ')+') VALUES ';
  const signal=job?.signal??new AbortController().signal;
  let count=0;
  await publishFile(filePath,async handle=>{
    if (format==='json') await handle.writeFile('[');
    if (format==='csv') await handle.writeFile('\uFEFF');
    await read(async rows=>{
      if (!rows.length) return;
      let content: string;
      if (format==='json') content=(count?',':'')+rows.map(row=>JSON.stringify(row)).join(',\n');
      else if (format==='sql') content=rows.map(row=>insert+'('+
        fields.map(f=>escapeSqlLiteral(row[f],dbType)).join(', ')+');\n').join('');
      else {
        const data=rows.map(row=>fields.map(f=>row[f]!==null && typeof row[f]==='object'?JSON.stringify(row[f]):row[f]));
        content=Papa.unparse({fields,data},{header:count===0})+'\r\n';
      }
      await handle.writeFile(content);
      count+=rows.length;
      job?.progress('export',count,filter?.totalRows);
    },signal);
    if (format==='json') await handle.writeFile(']\n');
    if (format==='sql' && count===0) await handle.writeFile('-- No rows exported\n');
    if (count===0) job?.progress('export', 0, filter?.totalRows);
  },signal);
  return {rowCount:count};
}

export async function exportDatasetToFile(
  filePath: string,
  req: ExportRequest,
  registry: ConnectionRegistry,
  job?: IoJob
): Promise<{ rowCount: number }> {
  if (req.scope === 'review') {
    if (req.format !== 'xlsx' || !Array.isArray(req.selection) || 'rows' in req || 'exportWholeTable' in req) {
      throw new Error('差异报告需要有效的核对结果。');
    }
    const { source, review } = reviewForExport(registry, req.connectionId, req.token);
    const destination = await fs.promises.realpath(filePath).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return path.resolve(filePath);
    });
    if (destination.toLowerCase() === (await fs.promises.realpath(source)).toLowerCase()) {
      throw new Error('差异报告不能覆盖源文件，请另选路径。');
    }
    return publishExport(filePath, reviewWorkbook(review, req.selection), review.rows.length, job);
  }
  if (!['csv', 'json', 'sql'].includes(req.format) || (req.format === 'sql' && !isSqlDb(req.dbType))) {
    throw new Error('不支持的导出格式。');
  }
  if ((req.scope==='table'||req.scope==='matching') && isSqlDb(req.dbType)) {
    if ('rows' in req || 'exportWholeTable' in req || (req.scope==='table' ? 'filter' in req : !req.filter)) {
      throw Error('请明确选择导出范围。');
    }
    const {config}=registry.getSession(req.connectionId);
    if (config.type!==req.dbType) throw Error('连接类型已变化，请重新选择。');
    if (typeof registry.getSqlAdapter(req.connectionId).capabilities?.['sql.stream-rows']==='function') {
      return streamExport(filePath,req,registry,job);
    }
  }
  const rows = await readExportRows(req, registry);
  job?.signal.throwIfAborted();
  const dialect: SqlDialect = isSqlDb(req.dbType) ? req.dbType : 'sqlite';
  const content = serializeExportContent({ ...req, rows, dialect });
  return publishExport(filePath, content, rows.length, job);
}
