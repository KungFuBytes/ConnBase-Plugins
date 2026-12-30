import { lstat } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import type { ImportPreview } from '@host/src/shared/types/workspace';
import { CsvFailure, reporter, requireCsv } from './csvSource';
import { CsvInputError, scanCsv } from './csvStream';
import type { IoJob } from '@host/src/main/io/jobs';

export type CsvReviewFile = { file:string; identity:string; digest:string; total:number };
type Batch=ImportPreview['sample'];
const changed='CSV 文件已变化，请重新预览。';
const limit=100_000;
const sameFields=(actual:string[],fields:string[])=>actual.length===fields.length &&
  actual.every(name=>fields.includes(name));

export async function csvFileIdentity(file:string) {
  const st=await lstat(file,{bigint:true});
  requireCsv(st.isFile(),'请选择普通 CSV 文件。');
  return {identity:[st.dev,st.ino,st.size,st.ctimeNs,st.mtimeNs].join('/'),bytes:st.size};
}

export async function verifyCsvFiles(files:CsvReviewFile[],check:()=>void) {
  for (const item of files) {
    check();
    requireCsv((await csvFileIdentity(item.file)).identity===item.identity,changed);
  }
  check();
}

// Retain physical line numbers separately. In a group, positions are ordered,
// unique selection handles across the entire scan, even for multiline cells.
function locate(batch:Batch,name:string,offset:number) {
  for (const [i,entry] of batch.entries()) {
    entry.csvSource={file:name,row:entry.position};
    entry.position=offset+i+2;
  }
}

async function scan(file:string,group:boolean,signal:AbortSignal,visit:Parameters<typeof scanCsv>[2],check:()=>void) {
  try { return await scanCsv(file,signal,visit,check); }
  catch (error) {
    if (group && error instanceof CsvInputError) throw new CsvInputError(basename(file)+' · '+error.message);
    throw error;
  }
}

export async function previewCsvFiles(paths:string[],job:IoJob,check:()=>void) {
  requireCsv(Array.isArray(paths) && paths.length>0 && paths.length<=32,'一次可核对 1 至 32 份 CSV。');
  const files:CsvReviewFile[]=[], sample:Batch=[];
  const names=new Set<string>(),identities=new Set<string>();
  let fields:string[]=[],total=0,bytes=0n;
  const group=paths.length>1;
  const report=reporter(job,'preview');
  for (const file of paths) {
    check();
    const name=basename(file);
    requireCsv(extname(file).toLowerCase()==='.csv' && !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(name),'请核对 CSV 文件名。');
    const key=name.normalize('NFC').toLowerCase();
    const info=await csvFileIdentity(file);
    requireCsv(!names.has(key) && !identities.has(info.identity),'不能重复选择同一文件或添加同名 CSV。');
    names.add(key);
    identities.add(info.identity);
    bytes+=info.bytes;
    requireCsv(bytes<=1024n**3n,'CSV 核对文件合计不能超过 1 GiB。');
    const result=await scan(file,group,job.signal,async batch=>{
      if (group) locate(batch,name,total);
      if (sample.length<5) sample.push(...batch.slice(0,5-sample.length));
      total+=batch.length;
      requireCsv(total<=limit,'核对已有记录最多支持 100,000 行。');
      report(total);
    },check);
    requireCsv(result.total>0,'CSV 中没有数据行。');
    if (!fields.length) fields=result.fields;
    else requireCsv(sameFields(result.fields,fields),name+' 的列名与首份文件不一致。列顺序可以不同。');
    files.push({file,identity:info.identity,digest:result.digest,total:result.total});
  }
  await verifyCsvFiles(files,check);
  job.progress('preview',total,total);
  return {files,fields,total,sample};
}

export async function scanReviewFiles(files:CsvReviewFile[],fields:string[],total:number,signal:AbortSignal,
    visit:(batch:Batch)=>Promise<void>,check:()=>void) {
  await verifyCsvFiles(files,check);
  let offset=0;
  for (const item of files) {
    const result=await scan(item.file,files.length>1,signal,async (batch,names)=>{
      requireCsv(sameFields(names,fields) && offset+batch.length<=total,changed);
      if (files.length>1) locate(batch,basename(item.file),offset);
      await visit(batch);
      offset+=batch.length;
    },check);
    if (result.digest!==item.digest || result.total!==item.total || !sameFields(result.fields,fields))
      throw new CsvFailure(changed);
  }
  requireCsv(offset===total,changed);
  await verifyCsvFiles(files,check);
}
