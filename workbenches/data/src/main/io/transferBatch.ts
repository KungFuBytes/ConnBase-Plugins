import { randomUUID } from 'node:crypto';
import type { WebContents } from 'electron';
import {
  transferBatchLimit, type TransferBatchPreview, type TransferBatchRequest, type TransferBatchResult,
  type TransferCheck, type TransferItem, type TransferReport, type TransferTable, type TransferRecoveryRef,
} from '@host/src/shared/types/transfer';
import type { ConnectionRegistry } from '@host/src/main/drivers/registry';
import type { IoJob } from '@host/src/main/io/jobs';
import { processTransfer, recheckTransfers, type ApproveTransfer, type TransferProof } from './transfer';
import { TransferConflict, transferMode, written } from './transferReview';
import { inspectParents } from './transferParents';
import { dependencySignature } from './transferOrder';
import { AtomicRows } from './atomicOrder';
import { checkBatchFiles,type SameFile } from './transferIdentity';
import { atomicTarget,batchTables,inspectBatch,runAtomic,type AtomicBinding } from './atomicTransfer';
import { ProductionDeclined } from '@host/src/main/ipc/production';
import type { CreatedGuard } from '../ipc/deploymentTransfer';
import { RecoveryError, type TransferRecoveries } from './transferRecovery';

type Saved = {owner:WebContents; release:()=>void; expires:number; created?:CreatedGuard} & (
  | {kind:'preview'; proofs:TransferProof[]; dependencies:string; recovery?:TransferRecoveryRef; mayPersist:boolean; atomic?:AtomicBinding}
  | {kind:'report'; report:TransferReport; pending:TransferProof[]; retrying?:boolean}
);
const invalid = '请重新选择传输范围和目标表。';
const expired = '预览或记录已失效，请重新核对。';
const changed = '无法核实新表、映射或部署记录，未写入任何表。请回查结构和连接后重新选择。';
const fields = (item:object, allowed:string[])=>Object.keys(item).every(key=>allowed.includes(key));
const address = (t:TransferTable)=>JSON.stringify([t.connectionId,t.database,t.schema]);

function validate(items:TransferItem[],minimum=2) {
  if (!Array.isArray(items) || items.length<minimum || items.length>transferBatchLimit) throw Error(invalid);
  for (const [index,item] of items.entries()) {
    if (!item || !fields(item,['source','target','mapping','filter','mode']) || !Array.isArray(item.mapping) ||
        (item.filter!==undefined && (index!==0 || !item.filter ||
          !fields(item.filter,['whereClause','sortColumn','sortDirection','totalRows'])))) throw Error(invalid);
    transferMode(item.mode);
    for (const side of ['source','target'] as const) {
      const table=item[side];
      if (!table || !fields(table,['connectionId','database','schema','table']) ||
          [table.connectionId,table.database,table.table,...(table.schema===undefined?[]:[table.schema])]
            .some(name=>typeof name!=='string'||!name||name.length>512||name.includes('\0')) ||
          address(table)!==address(items[0][side])) throw Error(invalid);
    }
  }
  for (const side of ['source','target'] as const) {
    if (new Set(items.map(item=>item[side].table.toLowerCase())).size!==items.length)
      throw Error('同一批次不能重复选择源表或目标表。');
  }
}

function record(proof:TransferProof):TransferCheck {
  return {sourceTable:proof.req.source.table,targetTable:proof.req.target.table,
    scope:proof.req.filter?'matching':'table',mode:proof.req.mode,counts:{...proof.counts},
    expectedRows:written(proof.counts),verifiedRows:null,status:'not-run'};
}

/** Only main-owned plans are executable. The renderer cannot turn a report into a new list of writes. */
export class TransferBatches {
  private saved = new Map<string,Saved>();
  constructor(private registry:ConnectionRegistry,private approve?:ApproveTransfer,
    private fromDeployment?:(owner:WebContents,token:string,items:TransferItem[])=>CreatedGuard,
    private recoveries?:TransferRecoveries,private epoch:()=>number=()=>0,private sameFile?:SameFile) {}

  private remember(owner:WebContents, data:Pick<Extract<Saved,{kind:'preview'}>,'kind'|'proofs'|'dependencies'|'recovery'|'mayPersist'|'atomic'> |
    Pick<Extract<Saved,{kind:'report'}>,'kind'|'report'|'pending'>,created?:CreatedGuard) {
    const token = data.kind==='report' ? data.report.reportToken : randomUUID();
    if (owner.isDestroyed()) return token;
    if (this.saved.size>=6) this.saved.values().next().value?.release();
    const release=()=>{
      clearTimeout(timer);
      owner.removeListener('destroyed',release);
      owner.removeListener('did-navigate',release);
      owner.removeListener('render-process-gone',release);
      this.saved.delete(token);
    };
    const duration=data.kind==='preview'?300_000:900_000;
    const timer=setTimeout(release,duration);
    timer.unref();
    owner.once('destroyed',release);
    owner.once('did-navigate',release);
    owner.once('render-process-gone',release);
    this.saved.set(token,{...data,owner,release,expires:Date.now()+duration,created});
    return token;
  }

  private find(owner:WebContents, token:string) {
    const entry=this.saved.get(token);
    if (!entry || entry.owner!==owner || owner.isDestroyed() || Date.now()>=entry.expires) throw Error(expired);
    return entry;
  }

  private report(owner:WebContents,checks:TransferCheck[],pending:TransferProof[],created?:CreatedGuard,
    recovery?:TransferRecoveryRef,atomic?:true) {
    const report={checks,completedAt:new Date().toISOString(),reportToken:randomUUID(),...(recovery && {recovery}),...(atomic && {atomic})};
    this.remember(owner,{kind:'report',report:structuredClone(report),pending},pending.length?created:undefined);
    return report;
  }

  recordSingle(owner:WebContents,proof:TransferProof) {
    return this.report(owner,[{...record(proof),status:'committed',verifiedRows:written(proof.counts)}],[]).reportToken;
  }

  exportJson(owner:WebContents,token:string) {
    const entry=this.find(owner,token);
    if (entry.kind!=='report') throw Error(expired);
    const {completedAt,checks,atomic}=entry.report;
    // Never serialize a request, connector error, sample, account, filter, digest or authorization token.
    return JSON.stringify({format:'connbase-transfer-checks',version:2,...(atomic && {atomic}),completedAt,checks},null,2)+'\n';
  }

  async run(owner:WebContents,input:TransferBatchRequest,job:IoJob,check:()=>void):Promise<TransferBatchResult> {
    check();
    if (Object.hasOwn(input,'atomic') && (!('atomic' in input) || input.atomic!==true)) throw Error(invalid);
    if (input.action==='preview' && fields(input,['action','requestId','items','atomic'])) {
      validate(input.items);
      return this.preview(owner,input.requestId,structuredClone(input.items),job,check,undefined,undefined,undefined,input.atomic);
    }
    if (input.action==='preview-created' && fields(input,['action','requestId','reportToken','items','atomic'])) {
      validate(input.items,input.atomic?2:1);
      const items=structuredClone(input.items);
      let guard:CreatedGuard;
      try {
        if (!this.fromDeployment) throw Error();
        guard=this.fromDeployment(owner,input.reportToken,items);
        if(guard.needsAtomic && !input.atomic)throw Error();
      } catch {return {kind:'error',message:changed};}
      return this.preview(owner,input.requestId,items,job,check,undefined,guard,undefined,input.atomic);
    }
    if (input.action==='resume' && fields(input,['action','requestId','id','revision'])) {
      const ref={id:input.id,revision:input.revision};
      if (!this.recoveries) throw Error(expired);
      let items;
      try { items=this.recoveries.items(ref); }
      catch (error) {return {kind:'error',message:error instanceof RecoveryError?error.message:expired};}
      validate(items,1);
      return this.preview(owner,input.requestId,items,job,check,undefined,undefined,ref);
    }
    if (input.action==='retry' && fields(input,['action','requestId','reportToken'])) {
      const entry=this.find(owner,input.reportToken);
      if (entry.kind!=='report' || !entry.pending.length || entry.retrying) throw Error(expired);
      entry.retrying=true;
      try {
        const ref=entry.report.recovery;
        if (ref) this.recoveries!.verify(ref,entry.pending);
        const next=await this.preview(owner,input.requestId,entry.pending.map(p=>p.req),job,check,entry.pending,entry.created,ref);
        if (next.kind==='preview') entry.pending=[];
        return next;
      } finally { entry.retrying=false; }
    }
    if (input.action!=='apply' || !fields(input,['action','requestId','token','confirmTables','persist','atomic']) ||
        (input.atomic && input.persist) ||
        (Object.hasOwn(input,'persist') && input.persist!==true)) throw Error(invalid);
    const entry=this.find(owner,input.token);
    if (entry.kind!=='preview') throw Error(expired);
    if (!!entry.atomic!==!!input.atomic) throw Error(invalid);
    const {proofs}=entry;
    if (!Array.isArray(input.confirmTables) || input.confirmTables.length!==proofs.length ||
        proofs.some((p,i)=>p.req.target.table!==input.confirmTables[i])) throw Error('请按顺序确认每张目标表。');
    entry.release();
    if (entry.atomic) {
      const result=await runAtomic(this.registry,owner,job,check,this.epoch,this.approve,entry.created,
        proofs,entry.dependencies,entry.atomic);
      if ('kind' in result) return result;
      const checks=proofs.map(p=>({...record(p),status:result.status,
        verifiedRows:result.status==='committed'?written(p.counts):null}));
      const report=this.report(owner,checks,[],undefined,undefined,true);
      return {kind:'report',report:result.failure?{...report,failure:result.failure}:report};
    }
    if (input.persist && !entry.mayPersist)
      return {kind:'error',beforeWrite:true,message:'只能为已有表的整表传输保存新记录。'};
    let journal:ReturnType<TransferRecoveries['start']>|undefined;
    if (input.persist || entry.recovery) {
      try {
        if (!this.recoveries) throw Error();
        journal=this.recoveries.start(proofs,entry.recovery);
      } catch (error) {
        return {kind:'error',beforeWrite:true,message:error instanceof RecoveryError?error.message:'无法打开传输记录。'};
      }
    }
    try {
      const result=await this.execute(owner,entry,input.confirmTables,job,check,journal);
      if (journal && result.kind==='error' && result.beforeWrite) {
        try {journal.discardNew();}
        catch {return {...result,message:result.message+'请在执行历史中核对本机续做记录。'};}
      }
      return result;
    }
    finally {journal?.release();}
  }

  private async execute(owner:WebContents,entry:Extract<Saved,{kind:'preview'}>,confirmTables:string[],
    job:IoJob,check:()=>void,journal?:ReturnType<TransferRecoveries['start']>):Promise<TransferBatchResult> {
    const {proofs}=entry;
    const checks=proofs.map(record);
    for (const [i,proof] of proofs.entries()) {
      if (i) job.nextTable?.();
      if (job.signal.aborted) break;
      let committing=false;
      try {
        check();
        if (this.approve) await this.approve(proof.req.target,proof.req.mode,proof.counts);
        job.signal.throwIfAborted();
        check();
        // Before the first write include every related table. Later approvals
        // can outlive an earlier commit, so check that child's parents on disk.
        let ordered;
        if (!i || proof.relations.parents.length) {
          try {
            ordered=await recheckTransfers(this.registry,owner,i?[proof]:proofs,job,check,
              i ? {kind:'later'} : {kind:'batch',dependencies:entry.dependencies});
          } catch (error) {
            if (i || job.signal.aborted) throw error;
            const detail=error instanceof TransferConflict?error.message:'无法核实目标结构或父键，请重新预检。';
            return {kind:'error',beforeWrite:true,message:detail+'未写入任何表。'};
          }
        }
        if (entry.created) {
          try {
            await entry.created.verify(i?[proof.req.target.table]:confirmTables,job.signal,check);
            if (!i) entry.created.claim();
          } catch (error) {
            if (!i && !job.signal.aborted) return {kind:'error',message:changed,beforeWrite:true};
            throw error;
          }
        }
        // Persist uncertainty before handing any rows to the driver. An interrupted
        // transaction may have committed even if the host never saw its result.
        check();
        job.signal.throwIfAborted();
        journal?.mark(proof,'unknown');
        await processTransfer(this.registry,owner,proof.req,{signal:job.signal,progress(phase,rows,total){
          check();
          job.progress(phase,rows,total,i);
          if (phase==='commit') committing=true;
        }},{plan:proof,ordered});
        checks[i].status='committed';
        checks[i].verifiedRows=written(proof.counts);
      } catch (error) {
        if (error instanceof RecoveryError)
          return {kind:'error',message:error.message,...(!i && {beforeWrite:true as const})};
        if (error instanceof ProductionDeclined) break;
        checks[i].status=committing || (error instanceof Error && error.message.startsWith('提交结果未知'))
          ? 'unknown' : job.signal.aborted ? 'stopped' : 'failed';
      }
      try {journal?.mark(proof,checks[i].status);}
      catch {return {kind:'error',message:'传输进度保存失败，请回查目标表。请勿重复提交。'};}
      if (checks[i].status!=='committed') break;
    }
    return {kind:'report',report:this.report(owner,checks,proofs.filter((_,i)=>checks[i].status==='not-run'),
      entry.created,journal?.ref())};
  }

  private async preview(owner:WebContents,requestId:string,items:TransferItem[],job:IoJob,check:()=>void,
    previous?:TransferProof[],created?:CreatedGuard,recovery?:TransferRecoveryRef,atomic?:true):Promise<TransferBatchResult> {
    if (created) {
      try {await created.verify(items.map(item=>item.target.table),job.signal,check);}
      catch {job.signal.throwIfAborted();return {kind:'error',message:changed};}
    }
    const proofs:TransferProof[]=[];
    const drafts:Omit<TransferBatchPreview['tables'][number],'dependsOn'|'satisfiedParents'|'externalParents'|'verifiedReferences'>[]=[];
    let refs:Awaited<ReturnType<typeof inspectParents>>;
    const targets=items.map(t=>t.target);
    const planner=atomic?new AtomicRows(targets,false):undefined;
    let binding:AtomicBinding|undefined;
    try {
      if (atomic) {
        checkBatchFiles(this.registry,items[0].source,targets[0],this.sameFile);
        binding={...atomicTarget(this.registry,targets[0]),epoch:this.epoch(),digest:'',catalog:'',sameFile:this.sameFile};
      }
      refs=await inspectParents(this.registry,targets,job.signal,check,undefined,planner);
      if (binding) {
        const requests=items.map(({mode,target:{database,table,schema},mapping},i)=>({
          database,table,schema,mode,fields:mapping.flatMap(m=>m.target===null?[]:[m.target]),keys:refs.primary[i],
        }));
        binding.catalog=await inspectBatch(binding.batch,requests,job.signal);
        check();
      }
    } catch (error) {
      job.signal.throwIfAborted();
      const detail=error instanceof TransferConflict?error.message:'无法核实目标表外键和父键，请检查读取权限。';
      return {kind:'error',message:detail+'未写入任何表。'};
    }
    let sampleBytes=0;
    for (const [i,item] of items.entries()) {
      check();
      try {
        const old=previous?.[i];
        if (old && (this.registry.getSqlAdapter(item.source.connectionId)!==old.source ||
          this.registry.getSqlAdapter(item.target.connectionId)!==old.target)) throw Error(expired);
        const {proof,sample,decisions,conversions}=await processTransfer(this.registry,owner,{...item,action:'preview',requestId},
          {signal:job.signal,progress(phase,rows,total){ check(); job.progress(phase,rows,total,i); }},
          {preflightKeys:true,observeRow:refs.observer(i),atomicTargets:atomic?targets:undefined});
        refs.verify(i,proof);
        if ((old && (proof.signature!==old.signature || proof.source!==old.source || proof.target!==old.target)) ||
            (i && (proof.source!==proofs[0].source || proof.target!==proofs[0].target))) throw Error(expired);
        sampleBytes+=Buffer.byteLength(JSON.stringify([sample,decisions,conversions]),'utf8');
        if (sampleBytes>4*1024*1024) throw new TransferConflict('预览样本超过 4 MiB，请缩小范围或使用单表传输。');
        proofs.push(proof);
        drafts.push({sourceTable:item.source.table,targetTable:item.target.table,total:proof.total,sample,
          decisions,mode:proof.req.mode,counts:{...proof.counts},selfReference:proof.relations.selfReference,
          ...(conversions && {conversions})});
      } catch (error) {
        job.signal.throwIfAborted();
        const detail=error instanceof TransferConflict ? error.message : '请核对连接、主键、映射、非空数据范围和读取权限。';
        return {kind:'error',message:'第 '+(i+1)+' 张表预检失败，未写入任何表。'+detail};
      }
    }
    check();
    job.signal.throwIfAborted();
    try {
      if (atomic && proofs.every(proof=>proof.total===0))
        throw new TransferConflict('来源表全部为空，无需传输。');
      const {counts,order}=await refs.finish();
      const schedule=planner?.schedule();
      if (binding && schedule) {
        if (binding.catalog!==await inspectBatch(binding.batch,batchTables(proofs),job.signal))
          throw new TransferConflict('预检期间目标表身份或结构已变化，请重新预检。');
        check();
        binding.digest=schedule.digest;
      }
      if (recovery) this.recoveries!.verify(recovery,proofs);
      const tables=order.map(({index,dependsOn,satisfiedParents,externalParents})=>({
        ...drafts[index],dependsOn,satisfiedParents,externalParents,verifiedReferences:counts[index],
      }));
      const token=this.remember(owner,{kind:'preview',proofs:order.map(t=>proofs[t.index]),
        dependencies:dependencySignature(order),recovery,atomic:binding,
        mayPersist:!atomic && !previous && !created && !recovery && proofs.every(p=>p.req.filter===undefined)},created);
      return {kind:'preview',preview:{token,tables,...(schedule && {atomic:schedule.preview})}};
    } catch (error) {
      job.signal.throwIfAborted();
      const detail=error instanceof TransferConflict || error instanceof RecoveryError?error.message:'无法核实父键，请检查连接和读取权限。';
      return {kind:'error',message:detail+'未写入任何表。'};
    }
  }
}
