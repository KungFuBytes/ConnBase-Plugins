import {extname} from 'node:path';
import type {CsvStreamRequest,ImportMapping,ImportPreview} from '@host/src/shared/types/workspace';
import type {TransferTable} from '@host/src/shared/types/transfer';
import type {ConnectionRegistry} from '@host/src/main/drivers/registry';
import {scanCsv} from './csvStream';
import type {IoJob} from '@host/src/main/io/jobs';
import {checkSqliteSource} from '@host/src/main/io/sqliteComparison';

export class CsvFailure extends Error {}
export const expired='文件、连接或目标表已变化，请重新预览。';
export const unknownCommit='提交结果未知，请先核对目标表，不要重复提交。';
export type ApproveCsv=(target:TransferTable,total:number,mode?:'update')=>Promise<void>;

export function requireCsv(ok:unknown,message=expired):asserts ok {
  if(!ok) throw new CsvFailure(message);
}
export function targetOf(req:CsvStreamRequest):TransferTable {
  const fields=['action','requestId','connectionId','database','schema','tableOrCollection','dbType','format'];
  if(req.action==='resume-review' || req.action==='forget-review') fields.push('revision');
  else if(req.action!=='preview' && req.action!=='review-preview' && req.action!=='review-task') fields.push('token');
  if(req.action==='compare') fields.push('mapping','match');
  if(req.action==='page') fields.push('page','filter');
  if(req.action==='export-review') fields.push('filter','selection');
  if(req.action==='update') fields.push('selection');
  if(req.action==='apply') fields.push('mapping');
  const {connectionId,database,schema,tableOrCollection:table,dbType}=req;
  requireCsv(['preview','apply','discard','review-preview','review-task','resume-review','save-review','forget-review',
    'compare','page','export-review','update','discard-review'].includes(req.action) && req.format==='csv' &&
    ['mysql','postgresql','sqlite'].includes(dbType) && Object.keys(req).every(k=>fields.includes(k)) &&
    (schema===undefined || dbType==='postgresql') &&
    [connectionId,database,table,...(schema===undefined?[]:[schema])].every(n=>
      typeof n==='string' && !!n.trim() && n.length<=512 && !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(n)),
    '请指定 MySQL、PostgreSQL 或 SQLite 表。');
  return {connectionId,database,table,...(schema!==undefined && {schema})};
}

export function validateMapping(mapping:ImportMapping[], sources:string[]) {
  requireCsv(Array.isArray(mapping) && mapping.length===sources.length && mapping.every(m=>m &&
    typeof m.source==='string' && (typeof m.target==='string'||m.target===null) && typeof m.conversion==='string' &&
    Object.keys(m).length===3 && ['source','target','conversion'].every(k=>Object.hasOwn(m,k))));
}

export async function readTarget(registry:ConnectionRegistry,req:CsvStreamRequest,target:TransferTable,
    signal:AbortSignal,check:()=>void) {
  check();
  const {database,table,schema,connectionId}=target;
  const session=registry.getSession(connectionId),adapter=registry.getSqlAdapter(connectionId);
  if(req.dbType==='sqlite'){
    // The registry excludes local file paths. Verify the visible name with the
    // running connector, which owns exactly one SQLite main database.
    const catalog=adapter.capabilities?.['sql.catalog-search'];
    requireCsv(typeof catalog==='function','请更新 SQLite 连接器以核对目标库。');
    const names=await catalog({action:'databases'},signal);
    requireCsv(names.kind==='names' && names.names.length===1 &&
      (database==='main' || database===names.names[0]));
    const stream=adapter.capabilities?.['sql.stream-rows'];
    requireCsv(adapter.capabilities?.['sql.committed-stream'] && typeof stream==='function',
      '请更新 SQLite 连接器并重新连接。');
    await checkSqliteSource(adapter,target,signal);
    await stream({database,sql:'SELECT 1 AS ready',fields:['ready'],requireCommitted:true},async()=>{},signal);
  }
  const info=await adapter.getTableStructure(database,table,schema);
  check();
  const {columns}=info;
  requireCsv(info.database===database && info.table===table &&
    info.schema===(schema??(req.dbType==='postgresql'?'public':undefined)));
  requireCsv(columns.length>0 && columns.length<=1024 && columns.some(c=>c.primaryKey) &&
    new Set(columns.map(c=>c.name)).size===columns.length,'请选择有主键且列定义明确的表。');
  const signature=JSON.stringify([columns,info.indexes,info.foreignKeys,session.config.env,session.config.productionDatabases,session.config.readOnly]);
  return {signature,columns};
}

export function reporter({progress}:IoJob,phase:'preview'|'write'|'export') {
  let last=0;
  return (count:number,total?:number)=>{
    if(!last || count===total || Date.now()-last>=100){
      progress(phase,count,total);
      last=Date.now();
    }
  };
}

export async function readSample(file:string,job:IoJob,check:()=>void,limit=Infinity) {
  const {signal,progress}=job;
  requireCsv(extname(file).toLowerCase()==='.csv','请选择 UTF-8 CSV 文件。');
  const sample:ImportPreview['sample']=[];
  let count=0;
  const report=reporter(job,'preview');
  const {digest,fields,total}=await scanCsv(file,signal,async batch=>{
    if(sample.length<5) sample.push(...batch.slice(0,5-sample.length));
    count+=batch.length;
    requireCsv(count<=limit,'核对已有记录最多支持 100,000 行。');
    report(count);
  },check);
  check();
  requireCsv(total>0,'CSV 中没有数据行。');
  progress('preview',total,total);
  return {digest,fields,total,sample};
}
