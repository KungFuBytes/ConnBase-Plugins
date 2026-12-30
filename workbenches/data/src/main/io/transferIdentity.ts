import type { SqlAdapter } from '@host/sdk/adapter';
import type { TransferTable } from '@host/src/shared/types/transfer';
import type { ConnectionRegistry } from '@host/src/main/drivers/registry';
import { TransferConflict } from './transferReview';

// Keep PostgreSQL's ACCESS SHARE lock while consuming the stream. A successful
// SELECT alone cannot prove that a row security policy did not hide data.
export async function inspectRelation(adapter:SqlAdapter,table:TransferTable,schema:string|undefined,
  signal:AbortSignal,accept:(identity:string,revision:string)=>Promise<void>,failure:Error) {
  const inspect=adapter.capabilities?.['sql.schema-session'];
  if (typeof inspect!=='function') throw failure;
  let seen=false,complete=false;
  try {
    await inspect({database:table.database,schema,table:table.table,write:false},async session=>{
      const {identity,revision}=await session.inspect();
      if (seen || typeof identity!=='string' || !identity || typeof revision!=='string' || !revision) throw failure;
      seen=true;
      await accept(identity,revision);
      complete=true;
    },signal);
  } catch (error) {
    signal.throwIfAborted();
    if (seen && !complete) throw error;
    throw failure;
  }
  if (!complete) throw failure;
}

export type SameFile=(left:string,right:string)=>boolean;
export function checkBatchFiles(registry:ConnectionRegistry,source:TransferTable,target:TransferTable,same?:SameFile) {
  if (registry.getSession(source.connectionId).config.type!=='sqlite' ||
      registry.getSession(target.connectionId).config.type!=='sqlite') return;
  let overlap;
  try {overlap=same?.(source.connectionId,target.connectionId);}
  catch { /* Never expose file paths in an error. */ }
  if (overlap!==false) throw new TransferConflict(overlap===true?
    '来源与目标指向同一个 SQLite 文件，请改用独立文件。':'无法核实来源与目标是否为独立文件。');
}

export async function inspectBatchSource(registry:ConnectionRegistry,source:TransferTable,
  targets:TransferTable[],signal:AbortSignal,read:(identity:string,revision:string)=>Promise<void>) {
  const {type}=registry.getSession(source.connectionId).config;
  const schema=(t:TransferTable)=>t.schema??(type==='postgresql'?'public':undefined);
  const dst=targets[0].connectionId;
  // Source i can be destination j via two differently named connections.
  // Both network drivers require exact catalog spelling when inspecting a table.
  const match=registry.getSession(dst).config.type===type && targets.find(t=>
    t.database===source.database && schema(t)===schema(source) && t.table===source.table);
  await inspectRelation(registry.getSqlAdapter(source.connectionId),source,schema(source),signal,async(identity,revision)=>{
    if (match) {
      await inspectRelation(registry.getSqlAdapter(dst),match,schema(match),signal,async other=>{
        if (identity===other) throw new TransferConflict('整批来源与目标包含同一张表，请更换目标。');
      },new TransferConflict('无法核实来源与目标是否为同一张表。'));
    }
    signal.throwIfAborted();
    await read(identity,revision);
  },new TransferConflict('无法核实整批来源基表，请检查连接器、读取权限、行级安全策略或表结构。'));
}
