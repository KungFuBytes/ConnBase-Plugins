import { createHash } from 'node:crypto';
import { verifiedBatches, type SqlAppendRequest, type SqlBatch, type SqlMergeMode, type SqlMergeObservation } from './tableStream';
import { mergeBatches, mergeRequest } from './verifiedMerge';
import { schemaDigest } from './schemaSession';

export type BatchTable = SqlAppendRequest & { mode: 'append' | SqlMergeMode };
type Engine = 'mysql' | 'postgresql' | 'sqlite';
type Observe = (entries:SqlMergeObservation[]) => Promise<void>;
export type BatchPush = (index:number, rows:SqlBatch, observe:Observe) => Promise<void>;
type Work = (push:BatchPush)=>Promise<void>;
export type BatchOperation = {action:'inspect'} | {action:'apply';digest:string;sourceRows:number[];work:Work;verified:()=>void};
export type SqlVerifiedBatch = (
  tables:BatchTable[], operation:BatchOperation, signal:AbortSignal
)=>Promise<string>;

type Access = Parameters<typeof mergeBatches>[5];
const invalid = '同一事务需要同库同 Schema 的 2 至 8 张不同目标表和完整主键。';
const stopped = '同一事务的批次未全部成功完成，请按顺序逐批写入。';

export function batchOperation(input:BatchOperation, size:number):BatchOperation {
  if (input && typeof input==='object') {
    const names = Object.keys(input);
    if (input.action==='inspect' && names.length===1 && names[0]==='action') return {action:'inspect'};
    if (input.action==='apply' && names.length===5 && names.every(k=>['action','digest','sourceRows','work','verified'].includes(k)) &&
        Array.isArray(input.sourceRows) && input.sourceRows.length===size && Object.keys(input.sourceRows).length===size &&
        typeof input.digest==='string' && /^[a-f0-9]{64}$/.test(input.digest) &&
        typeof input.work==='function' && typeof input.verified==='function') {
      // Snapshot approved counts before opening the transaction. A zero-row
      // table is still locked and verified, but must never receive a push.
      const sourceRows=Array.from({length:size},(_,i)=>Object.hasOwn(input.sourceRows,i)?input.sourceRows[i]:NaN);
      if (sourceRows.every(n=>Number.isSafeInteger(n)&&n>=0)) {
        const total=sourceRows.reduce((n,count)=>n+count,0);
        if (total>0 && total<=100000)
          return {action:'apply',digest:input.digest,sourceRows,work:input.work,verified:input.verified};
      }
    }
  }
  throw Error('整批事务需要有效的预检或写入请求。');
}

export function batchDigest(tables:BatchTable[], revisions:string[], operation:BatchOperation) {
  if (tables.length!==revisions.length || revisions.some(value=>!/^[a-f0-9]{64}$/.test(value))) throw Error(invalid);
  const digest = schemaDigest('verified-batch',tables,revisions);
  if (operation.action==='apply' && digest!==operation.digest) throw Error('目标表身份或结构已变化，请重新预检。');
  return digest;
}

export function batchRequest(input:BatchTable[], engine:Engine):BatchTable[] {
  if (!Array.isArray(input) || input.length<2 || input.length>8) throw Error(invalid);
  const names = new Set<string>();
  return Array.from(input, table => {
    if (!table || Object.keys(table).some(k => !['mode','table','schema','database','fields','keys'].includes(k)) ||
        table.database!==input[0].database || table.schema!==input[0].schema || typeof table.table!=='string' ||
        names.has(table.table.toLowerCase()) || !Array.isArray(table.fields) || !Array.isArray(table.keys)) throw Error(invalid);
    names.add(table.table.toLowerCase());
    const { mode, ...target } = table;
    // Append shares skip's identifier rules, including tables with no non-key fields.
    const checked = mergeRequest({...target,fields:Array.from(table.fields),keys:Array.from(table.keys),
      mode:mode==='append'?'skip':mode,preview:false},engine);
    // PostgreSQL truncates identifiers to NAMEDATALEN-1 bytes. A truncated
    // target could bind to a different, existing table or column.
    if (engine==='postgresql' && [checked.database,checked.schema??'public',checked.table,...checked.fields]
      .some(name=>Buffer.byteLength(name)>63)) throw Error(invalid);
    return {database:checked.database,schema:checked.schema,table:checked.table,fields:checked.fields,keys:checked.keys,mode};
  });
}

// The adapter pins all target tables and owns the one transaction. Work may
// alternate tables, never overlap writes or recover from a rejected push.
export async function writeBatch(engine:Engine, tables:BatchTable[], {sourceRows,work}:Extract<BatchOperation,{action:'apply'}>,
  signal:AbortSignal, access:(table:BatchTable)=>Access) {
  let busy = false, closed = false, failed = false;
  const seen = tables.map(()=>new Set<string>());
  const check = () => {
    signal.throwIfAborted();
    if (closed || failed) throw Error(stopped);
  };
  try {
    check();
    await work(async (index, rows, observe) => {
      check();
      if (busy || !Number.isInteger(index) || index<0 || index>=tables.length || !Array.isArray(rows) ||
          !rows.length || rows.length>128 || seen[index].size+rows.length>sourceRows[index] || typeof observe!=='function') {
        failed = true;
        throw Error(stopped);
      }
      busy = true;
      try {
        const table = tables[index], {fields,keys,mode} = table;
        const input = Array.from(rows, row => {
          if (!row || Object.keys(row).length!==fields.length || fields.some(k=>!Object.hasOwn(row,k)) ||
              keys.some(k=>row[k]==null)) throw Error('批次字段或主键不完整。');
          const key = createHash('sha256').update(JSON.stringify(keys.map(k=>String(row[k])))).digest('base64');
          if (seen[index].has(key)) throw Error('批次源主键重复。');
          if (seen[index].size>=sourceRows[index]) throw Error(stopped);
          seen[index].add(key);
          return Object.fromEntries(fields.map(k=>[k,row[k]]));
        });
        const db = access(table);
        const guarded:Access = {
          async select(sql,args) { check(); const rows=await db.select(sql,args); check(); return rows; },
          async write(sql,args) { check(); const n=await db.write(sql,args); check(); return n; },
        };
        if (mode==='append') await verifiedBatches(engine,table,guarded.write,guarded.select,signal)(input);
        else await mergeBatches(engine,{...table,mode,preview:false},push=>push(input),
          async entries=>{ check(); await observe(entries); check(); },signal,guarded);
        check();
      } catch (error) { failed=true; throw error; }
      finally { busy=false; }
    });
    check();
    if (busy || seen.some((keys,index)=>keys.size!==sourceRows[index])) throw Error(stopped);
  } finally { closed=true; }
}
