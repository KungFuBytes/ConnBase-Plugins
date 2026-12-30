import type { WebContents } from 'electron';
import type { SqlVerifiedBatch } from '@host/sdk/adapter';
import type { TransferCheck,TransferTable,TransferReport } from '@host/src/shared/types/transfer';
import type { ConnectionRegistry } from '@host/src/main/drivers/registry';
import type { CreatedGuard } from '../ipc/deploymentTransfer';
import { ProductionDeclined } from '@host/src/main/ipc/production';
import { AtomicRows } from './atomicOrder';
import { checkBatchFiles,type SameFile } from './transferIdentity';
import type { IoJob } from '@host/src/main/io/jobs';
import { recheckTransfers,type ApproveTransfer,type TransferProof } from './transfer';
import { constraintHint,TransferConflict,TransferReview } from './transferReview';

export type AtomicBinding={batch:SqlVerifiedBatch;digest:string;catalog:string;epoch:number;environment:string;sameFile?:SameFile};
export function atomicTarget(registry:ConnectionRegistry,table:TransferTable) {
  const batch=registry.getSqlAdapter(table.connectionId).capabilities?.['sql.verified-batch'];
  const {config}=registry.getSession(table.connectionId);
  if (typeof batch!=='function'||config.readOnly)
    throw new TransferConflict('请升级支持整批事务的目标连接器，并确认目标可写。');
  return {batch,environment:JSON.stringify([config.type,config.env,config.productionDatabases])};
}

type Outcome={status:Exclude<TransferCheck['status'],'not-run'>;failure?:TransferReport['failure']}|
  {kind:'error';message:string;beforeWrite:true};
const stale='预检后连接、权限或行依赖已变化，请重新预检。';
const replaced='目标表身份或结构已变化，请重新预检。';
export async function inspectBatch(batch:SqlVerifiedBatch,tables:Parameters<SqlVerifiedBatch>[0],signal:AbortSignal) {
  try {
    const digest=await batch(tables,{action:'inspect'},signal);
    if (typeof digest!=='string' || !/^[0-9a-f]{64}$/.test(digest)) throw Error();
    return digest;
  } catch {
    signal.throwIfAborted();
    throw new TransferConflict('无法核实整批目标的身份和结构，请检查连接器版本、权限及表定义。');
  }
}
export const batchTables=(proofs:TransferProof[])=>proofs.map(({req:{mode,target:{database,table,schema}},fields,keys})=>
  ({database,table,schema,mode,fields:[...fields],keys:[...keys]}));
export async function runAtomic(registry:ConnectionRegistry,owner:WebContents,job:IoJob,
  check:()=>void,epoch:()=>number,approve:ApproveTransfer|undefined,created:CreatedGuard|undefined,
  proofs:TransferProof[],dependencies:string,binding:AtomicBinding):Promise<Outcome> {
  const {signal}=job;
  const {source,target}=proofs[0].req;
  const guard=()=>{
    check();
    signal.throwIfAborted();
    const current=atomicTarget(registry,target);
    if (epoch()!==binding.epoch || owner.isDestroyed() || binding.batch!==current.batch ||
        binding.environment!==current.environment || registry.getSqlAdapter(source.connectionId)!==proofs[0].source ||
        registry.getSqlAdapter(target.connectionId)!==proofs[0].target) throw new TransferConflict(stale);
  };
  let opened=false,working=false,complete=false,committing=false;
  let pending:number|undefined;
  try {
    guard();
    checkBatchFiles(registry,source,target,binding.sameFile);
    if (await inspectBatch(binding.batch,batchTables(proofs),signal)!==binding.catalog)
      throw new TransferConflict(replaced);
    guard();
    // No production prompt or source read while a target transaction holds locks.
    if (approve) for (const p of proofs) {
      await approve(p.req.target,p.req.mode,p.counts,true);
      guard();
    }
    const buffer=new AtomicRows(proofs.map(p=>p.req.target),true);
    await recheckTransfers(registry,owner,proofs,job,guard,{kind:'batch',dependencies,atomic:buffer});
    const {order,segments,digest}=buffer.schedule();
    if (digest!==binding.digest || proofs.some((p,i)=>order[i].length!==p.total))
      throw new TransferConflict(stale);
    if (created) await created.verify(proofs.map(p=>p.req.target.table),signal,guard);
    guard();
    checkBatchFiles(registry,source,target,binding.sameFile);
    const reviews=proofs.map((p,i)=>new TransferReview(p.req.mode,p.keys,p.fields,p.targetDigests,undefined,
      {order:order[i],before:buffer.input[i].before}));
    const total=proofs.reduce((n,p)=>n+p.total,0);
    const result=await binding.batch(batchTables(proofs),{action:'apply',digest:binding.catalog,
      sourceRows:proofs.map(p=>p.total),work:async push=>{
      guard();
      if (working || typeof push!=='function') throw new TransferConflict(stale);
      created?.claim();
      opened=true;
      working=true;
      let batches=0;
      for (const {table,start,rows} of segments) {
        const review=reviews[table],data=buffer.input[table].rows;
        for (let offset=start;offset<start+rows;offset+=128) {
          guard();
          const end=Math.min(offset+128,start+rows);
          const batch=order[table].slice(offset,end).map(i=>data[i]);
          pending=table;
          await review.batch(batch,values=>push(table,values,async entries=>{
            guard();
            if (proofs[table].req.mode==='append') throw new TransferConflict(stale);
            await review.observe(entries);
          }));
          pending=undefined;
          guard();
          job.progress('write',end,proofs[table].total,table);
          // Long runs of alternating single-row dependencies must remain cancellable.
          if (++batches%16===0) await new Promise<void>(resolve=>setImmediate(resolve));
        }
      }
      for (const [i,review] of reviews.entries()) {
        review.finish(proofs[i].total);
        if (JSON.stringify(review.counts)!==JSON.stringify(proofs[i].counts)) throw new TransferConflict(stale);
      }
      guard();
      complete=true;
    },verified:()=>{
      guard();
      if (!complete || committing) throw new TransferConflict(stale);
      job.progress('commit',total,total);
      committing=true;
    }},signal);
    return {status:committing && result===binding.catalog?'committed':'unknown'};
  } catch (error) {
    const message=error && typeof error==='object' && 'message' in error && typeof error.message==='string'?error.message:'';
    if (!opened) {
      const hint=error instanceof ProductionDeclined?'已取消生产环境写入。':
        signal.aborted?'已停止整批预检。':error instanceof TransferConflict?error.message:message===replaced?replaced:stale;
      return {kind:'error',message:hint+'未写入任何表。',beforeWrite:true};
    }
    if (committing || message.startsWith('提交结果未知')) return {status:'unknown'};
    if (signal.aborted) return {status:'stopped'};
    const code=error && typeof error==='object' && 'code' in error?error.code:undefined;
    const hint=constraintHint(code,message);
    return {status:'failed',...(pending!==undefined && hint && {failure:{index:pending,message:hint}})};
  }
}
