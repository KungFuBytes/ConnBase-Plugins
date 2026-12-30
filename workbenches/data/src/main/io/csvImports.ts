import {randomUUID} from 'node:crypto';
import {basename} from 'node:path';
import type {WebContents} from 'electron';
import type {SqlPush} from '@host/sdk/adapter';
import type {CsvStreamRequest,ImportResult} from '@host/src/shared/types/workspace';
import {checkCsvMapping,mapCsvRow} from '../../shared/utils/importMapping';
import type {ConnectionRegistry} from '@host/src/main/drivers/registry';
import {ProductionDeclined} from '@host/src/main/ipc/production';
import {CsvInputError,scanCsv} from './csvStream';
import type {IoJob} from '@host/src/main/io/jobs';
import {CsvReviews,type CsvTaskStore} from './csvReviews';
import {type ApproveCsv,CsvFailure,expired,unknownCommit,requireCsv,targetOf,readSample,readTarget,
  validateMapping,reporter} from './csvSource';

type Plan={
  owner:WebContents; epoch:number; session:object; adapter:object; route:string; signature:string;
  file:string; digest:string; total:number; fields:string[]; expires:number; release:()=>void;
};
class MappingFailure extends CsvFailure {}

export class CsvImports {
  private readonly plans=new Map<string,Plan>();
  private readonly reviews:CsvReviews;
  private revision=0;
  constructor(private registry:ConnectionRegistry,private pick:(multiple:boolean)=>Promise<string[]|undefined>,private approve:ApproveCsv,
      saveReport?:()=>Promise<string|undefined>,tasks?:CsvTaskStore) {
    this.reviews=new CsvReviews(registry,pick,approve,saveReport,tasks);
  }

  clear() {
    this.revision++;
    for(const plan of this.plans.values()) plan.release();
    this.reviews.clear();
  }

  private remember(plan:Omit<Plan,'release'>,token:string=randomUUID()) {
    requireCsv(this.plans.size<8,'未完成的预览过多，请先关闭其他导入窗口。');
    const {owner}=plan;
    const release=()=>{
      this.plans.delete(token);
      clearTimeout(timer);
      owner.removeListener('destroyed',release);
      owner.removeListener('did-navigate',release);
      owner.removeListener('render-process-gone',release);
    };
    requireCsv(plan.expires>Date.now());
    const timer=setTimeout(release,plan.expires-Date.now());
    timer.unref();
    this.plans.set(token,{...plan,release});
    owner.once('destroyed',release);
    owner.once('did-navigate',release);
    owner.once('render-process-gone',release);
    return token;
  }

  async run(owner:WebContents,input:CsvStreamRequest,job:IoJob,epoch:number,guard:()=>void):Promise<ImportResult> {
    const {signal,progress}=job;
    let reserved:Plan|undefined;
    let committing=false;
    try {
      const req=structuredClone(input);
      const target=targetOf(req);
      const revision=this.revision;
      const active=()=>{guard();requireCsv(revision===this.revision);};
      if(req.action!=='preview' && req.action!=='apply' && req.action!=='discard')
        return await this.reviews.run(owner,req,target,job,epoch,active);
      const {connectionId:id,database,table,schema}=target;
      const route=JSON.stringify([req.dbType,target]);
      const plan=req.action==='preview'?undefined:this.plans.get(req.token);
      if(req.action!=='preview') {
        requireCsv(plan && plan.owner===owner && plan.epoch===epoch && plan.route===route);
        plan.release();
        if(req.action==='discard') return {success:true};
        requireCsv(plan.expires>Date.now());
        reserved=plan;
      }
      const session=this.registry.getSession(id);
      const adapter=this.registry.getSqlAdapter(id);
      const append=adapter.capabilities?.['sql.verified-append'];
      const check=()=>{
        signal.throwIfAborted();
        active();
        requireCsv(!owner.isDestroyed() && this.registry.getSession(id)===session &&
          this.registry.getSqlAdapter(id)===adapter && session.config.type===req.dbType && !session.config.readOnly &&
          (!plan || (plan.session===session && plan.adapter===adapter)));
      };
      check();
      requireCsv(typeof append==='function','请安装支持事务追加和逐批回读的连接器。');
      const inspect=async()=>{
        check();
        const result=await readTarget(this.registry,req,target,signal,check);
        requireCsv(!plan || result.signature===plan.signature);
        return result;
      };
      const {signature,columns}=await inspect();
      if(req.action==='preview'){
        const paths=await this.pick(false);
        check();
        if(!paths) return {success:false,canceled:true};
        requireCsv(Array.isArray(paths) && paths.length===1,'严格追加每次只允许选择一份 CSV。');
        const [file]=paths;
        const {digest,fields,total,sample}=await readSample(file,job,check);
        const token=this.remember({file,digest,total,fields,signature,owner,epoch,route,session,adapter,
          expires:Date.now()+10*60_000});
        return {success:true,filePath:basename(file),preview:{token,total,sample,columns,
          mapping:fields.map(source=>({source,conversion:'preserve',target:columns.some(c=>c.name===source)?source:''}))}};
      }
      requireCsv(plan && req.action==='apply');
      const {mapping}=req;
      validateMapping(mapping,plan.fields);
      let shape:ReturnType<typeof checkCsvMapping>;
      try { shape=checkCsvMapping(mapping,plan.fields,columns); }
      catch(error){throw new MappingFailure((error as Error).message);}
      const {keys,fields}=shape;
      const verify=async(push?:SqlPush)=>{
        let count=0;
        const report=reporter(job,push?'write':'preview');
        const data=await scanCsv(plan.file,signal,async(batch,header)=>{
          check();
          requireCsv(header.length===plan.fields.length && header.every((h,i)=>h===plan.fields[i]));
          let values;
          try { values=batch.map(row=>mapCsvRow(row,mapping,columns,keys)); }
          catch(error) {
            if(push) throw new CsvFailure(expired);
            throw new MappingFailure((error as Error).message);
          }
          if(push) {
            try {await push(values);}
            catch {
              signal.throwIfAborted();
              throw new CsvFailure('第 '+batch[0].position+' 至 '+batch[batch.length-1].position+
                ' 行所在批次未通过写入或回读校验，请检查键冲突、字段类型和约束。');
            }
          }
          check();
          count+=batch.length;
          report(count,plan.total);
        },check);
        check();
        requireCsv(data.digest===plan.digest && data.total===plan.total && count===plan.total);
      };
      // Preflight has no writes. Only a correctable mapping failure can reuse the file grant.
      await verify();
      check();
      await this.approve(target,plan.total);
      await inspect();
      check();
      let producing=false;
      await append({database,schema,table,keys,fields},async push=>{
        requireCsv(!producing && typeof push==='function');
        producing=true;
        await verify(push);
        check();
        progress('commit',plan.total,plan.total);
        committing=true;
      },signal);
      requireCsv(committing,unknownCommit);
      return {success:true,importedCount:plan.total};
    } catch(error) {
      if(committing) return {success:false,error:unknownCommit};
      if(signal.aborted || error instanceof ProductionDeclined) return {success:false,canceled:true};
      if(error instanceof MappingFailure && reserved && !owner.isDestroyed()) {
        // Restore the same token without letting overlapping apply calls use it.
        try {
          guard();
          if(this.registry.getSession(input.connectionId)===reserved.session &&
              this.plans.size<8 && input.action==='apply') {
            this.remember(reserved,input.token);
            return {success:false,canRemap:true,error:error.message};
          }
        } catch { /* The authorized workspace is no longer available. */ }
        return {success:false,error:expired};
      }
      return {success:false,error:error instanceof CsvFailure || error instanceof CsvInputError ? error.message :
        '无法完成严格追加，请核对连接、目标表、权限、触发器及事务状态。'};
    }
  }
}
