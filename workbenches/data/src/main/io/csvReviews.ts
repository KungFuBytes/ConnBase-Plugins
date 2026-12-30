import { createHash, randomUUID } from 'node:crypto';
import { basename, extname } from 'node:path';
import type { WebContents } from 'electron';
import type { CsvStreamRequest, CsvTaskInfo, ImportMapping, ImportMatch, ImportResult } from '@host/src/shared/types/workspace';
import type { AppStore } from '@host/src/main/storage/appStore';
import { csvTaskInfo, type StoredCsvTask } from '@host/src/main/storage/csvTasks';
import type { TransferTable } from '@host/src/shared/types/transfer';
import { checkMapping, checkUpdateFields } from '../../shared/utils/importMapping';
import type { ConnectionRegistry } from '@host/src/main/drivers/registry';
import { ProductionDeclined } from '@host/src/main/ipc/production';
import { updateBusiness, type BusinessScope } from './businessImport';
import { tableGeneration } from './comparisonMapping';
import { CsvReviewError, CsvReviewStore } from './csvReviewStore';
import { type ApproveCsv, CsvFailure, expired, readTarget, reporter, requireCsv,
  unknownCommit, validateMapping } from './csvSource';
import { CsvInputError } from './csvStream';
import { type CsvReviewFile, previewCsvFiles, scanReviewFiles, verifyCsvFiles } from './csvReviewFiles';
import { publishFile } from './importExport';
import { tableUniqueKeys } from './importKeys';
import { verifyUpdates } from './importReview';
import type { IoJob } from '@host/src/main/io/jobs';

type Request = Exclude<CsvStreamRequest, { action:'apply'|'preview'|'discard' }>;
export type CsvTaskStore=Pick<AppStore,'connectionRevision'|'csvTask'|'changeCsvTask'>;
type Reviewed = { match:ImportMatch; mapping:ImportMapping[]; keys:string[]; primary:string[]; store:CsvReviewStore; restriction?:string };
type Source = {
  files:CsvReviewFile[]; total:number; fields:string[]; signature:string;
  session:object; adapter:object; config:string; owner:WebContents; epoch:number; route:string; expires:number;
  reviewed?:Reviewed; saved?:CsvTaskInfo; binding?:string;
};
type Lease = Source & { detach:()=>void; release:()=>void };
const changed = '目标表、唯一键或价格等原值已变化，请重新核对。';
const denied = '无法核实目标表身份或写入权限，仅可核对。';
const message = '无法完成 CSV 核对，请检查目标表、连接器和读取权限。';
const lifetime = 10 * 60_000;
const staleTask='续做任务不存在或已变化，请重新查看。';
const changedTask='连接、驱动或目标列与原任务不符，请新建核对。';
const fileSet=(files:CsvReviewFile[])=>files.map(f=>f.digest).sort();

// The renderer receives file positions and review cells only. Neither a path nor
// a proposed value supplied by the renderer may be used to construct an update.
export class CsvReviews {
  private readonly plans=new Map<string,Lease>();
  constructor(private registry:ConnectionRegistry,private pick:(multiple:boolean)=>Promise<string[]|undefined>,
    private approve:ApproveCsv,private saveReport?:()=>Promise<string|undefined>,private tasks?:CsvTaskStore) {}

  clear() {
    for(const plan of this.plans.values()) plan.release();
  }

  private keep(source:Source,token:string) {
    requireCsv(this.plans.size<8,'请先关闭不再使用的 CSV 核对窗口。');
    requireCsv(!source.owner.isDestroyed() && source.expires>Date.now());
    const {owner}=source;
    const detach=()=>{
      if(this.plans.get(token)?.detach!==detach) return;
      this.plans.delete(token);
      clearTimeout(timer);
      owner.removeListener('destroyed',drop);
      owner.removeListener('did-navigate',drop);
      owner.removeListener('render-process-gone',drop);
    };
    const drop=()=>{
      detach();
      void source.reviewed?.store.close().catch(()=>{});
    };
    const timer=setTimeout(drop,source.expires-Date.now());
    timer.unref();
    const plan={...source,detach,release:drop};
    this.plans.set(token,plan);
    owner.once('destroyed',drop);
    owner.once('did-navigate',drop);
    owner.once('render-process-gone',drop);
  }

  async run(owner:WebContents,req:Request,target:TransferTable,job:IoJob,epoch:number,
      guard:()=>void):Promise<ImportResult> {
    const {signal}=job;
    let reserved:Source|undefined;
    let dispose:CsvReviewStore|undefined;
    try {
      const {connectionId:id}=target;
      const route=JSON.stringify([req.dbType,target]);
      // Reserve synchronously. No other call may submit a page token being checked.
      if('token' in req) {
        const plan=this.plans.get(req.token);
        requireCsv(plan && plan.owner===owner && plan.epoch===epoch && plan.route===route);
        const {detach,release,...source}=plan;
        detach();
        reserved=source;
        dispose=plan.reviewed?.store;
        if(req.action==='discard-review') return {success:true};
        requireCsv((req.action==='compare')===!plan.reviewed);
      }
      const session=this.registry.getSession(id),adapter=this.registry.getSqlAdapter(id);
      const config=()=>JSON.stringify([session.config.readOnly,session.config.env,session.config.productionDatabases]);
      const policy=config();
      const live=()=>{
        guard();
        requireCsv(!owner.isDestroyed() && this.registry.getSession(id)===session &&
          this.registry.getSqlAdapter(id)===adapter && session.config.type===req.dbType && config()===policy);
        if(reserved) requireCsv(reserved.expires>Date.now() && reserved.session===session &&
          reserved.adapter===adapter && reserved.config===policy);
      };
      const check=()=>{signal.throwIfAborted();live();};
      if(req.action==='review-task' || req.action==='forget-review') {
        check();
        const saved=this.tasks?.csvTask(target);
        requireCsv(this.tasks && saved,staleTask);
        if(req.action==='review-task') return {success:true,csvTask:csvTaskInfo(saved)};
        requireCsv(req.revision===saved.revision,staleTask);
        this.tasks.changeCsvTask(target,saved.revision);
        return {success:true};
      }
      if(req.action==='save-review') {
        requireCsv(reserved?.reviewed && reserved.binding && this.tasks);
        check();
        const task:StoredCsvTask={target,binding:reserved.binding,total:reserved.total,digests:fileSet(reserved.files),
          revision:randomUUID(),updatedAt:new Date().toISOString(),match:reserved.reviewed.match,mapping:reserved.reviewed.mapping};
        let result:ImportResult;
        try {
          this.tasks.changeCsvTask(target,reserved.saved?.revision,task);
          reserved.saved=csvTaskInfo(task);
          result={success:true,csvTask:reserved.saved};
        } catch {
          result={success:false,error:'保存失败。请检查任务是否已变化、存储空间和数量上限（20 份）。'};
        }
        this.keep(reserved,req.token);
        dispose=undefined;
        return result;
      }
      if(req.action==='export-review') {
        requireCsv(reserved?.reviewed && this.saveReport);
        const {store,restriction}=reserved.reviewed;
        let result:ImportResult;
        try {
          check();
          requireCsv(Array.isArray(req.selection) && (!restriction || req.selection.length===0));
          const path=await this.saveReport();
          check();
          if(!path) result={success:false,canceled:true};
          else {
            requireCsv(extname(path).toLowerCase()==='.xlsx','请将核对结果保存为 .xlsx 文件。');
            let exportedCount=0;
            await publishFile(path,async handle=>{
              const report=await store.workbook(req.filter,req.selection,check,reporter(job,'export'));
              check();
              exportedCount=report.total;
              await handle.writeFile(report.bytes);
              check();
            },signal);
            result={success:true,exportedCount};
          }
        } catch(error) {
          result=signal.aborted?{success:false,canceled:true}:{success:false,error:
            error instanceof CsvFailure || error instanceof CsvReviewError ? error.message :
              '导出失败，请检查保存位置、文件占用和磁盘空间。'};
        }
        // Canceling a save dialog or a long export does not consume the selection.
        live();
        this.keep(reserved,req.token);
        dispose=undefined;
        return result;
      }
      check();
      if(req.action==='page') {
        requireCsv(reserved?.reviewed);
        const {store,restriction}=reserved.reviewed;
        const csvReview=await store.page(req.token,req.page,req.filter,check);
        check();
        if(restriction) csvReview.writeRestriction=restriction;
        this.keep(reserved,req.token);
        dispose=undefined;
        return {success:true,csvReview};
      }
      const inspect=async()=>{
        const {columns,signature}=await readTarget(this.registry,req,target,signal,check);
        const normalized=req.dbType==='postgresql'?{...target,schema:target.schema??'public'}:target;
        const keys=await tableUniqueKeys(normalized,this.registry,columns,signal);
        check();
        requireCsv(keys.stamp,'请使用可核实主键和唯一索引的连接器。');
        const generation=await tableGeneration({type:req.dbType,table:normalized,adapter},signal);
        check();
        const proof=JSON.stringify([signature,keys.stamp,generation]);
        if(reserved) requireCsv(proof===reserved.signature,changed);
        // A saved mapping is a starting point only. Rebuild the live proof,
        // including the current table generation, for every new comparison.
        const binding=this.tasks && createHash('sha256').update(JSON.stringify([
          this.tasks.connectionRevision(id),session.driver,session.jump,req.dbType,signature,keys.options,
        ])).digest('hex');
        if(reserved) requireCsv(binding===reserved.binding,changedTask);
        return {columns,options:keys.options,generation,proof,binding};
      };
      if(req.action==='review-preview' || req.action==='resume-review') {
        const saved=this.tasks?.csvTask(target);
        const restore=req.action==='resume-review';
        if(restore) requireCsv(saved && saved.revision===req.revision,staleTask);
        const paths=await this.pick(true);
        check();
        if(!paths) return {success:false,canceled:true};
        const {sample,files,fields,total}=await previewCsvFiles(paths,job,check);
        const {columns,options,proof,binding}=await inspect();
        if(restore) {
          requireCsv(saved && saved.revision===this.tasks?.csvTask(target)?.revision,staleTask);
          requireCsv(saved.binding===binding,changedTask);
          requireCsv(saved.total===total && JSON.stringify(fileSet(files))===JSON.stringify(saved.digests),
            'CSV 文件数量或内容与已保存任务不符，请重新选择原文件。');
          requireCsv(fields.length===saved.mapping.length && fields.every(f=>saved.mapping.some(m=>m.source===f)),changedTask);
        }
        check();
        const token=randomUUID();
        this.keep({files,fields,total,signature:proof,session,adapter,config:policy,binding,saved:saved && csvTaskInfo(saved),
          owner,epoch,route,expires:Date.now()+lifetime},token);
        const csvFiles=files.map(({file,total})=>({name:basename(file),total}));
        const filePath=files.length===1?csvFiles[0].name:files.length+' 份 CSV';
        return {success:true,filePath,...(restore && saved && {resumeMatch:saved.match}),
          preview:{token,total,columns,uniqueKeys:options,sample,
          ...(files.length>1 && {csvFiles}),
          mapping:restore && saved ? fields.map(source=>saved.mapping.find(m=>m.source===source)!) :
            fields.map(source=>({source,conversion:'preserve',target:columns.some(c=>c.name===source)?source:''}))}};
      }
      requireCsv(reserved);
      const plan=reserved;
      await verifyCsvFiles(plan.files,check);
      const {columns,options,generation}=await inspect();
      if(req.action==='compare') {
        const {mapping,match}=req;
        validateMapping(mapping,plan.fields);
        requireCsv(match && typeof match==='object' && !Array.isArray(match) &&
          (match.kind==='primary' && Object.keys(match).length===1 ||
          match.kind==='unique' && Object.keys(match).length===2 && typeof match.index==='string'));
        const primary=columns.filter(c=>c.primaryKey).map(c=>c.name);
        const keys=match.kind==='primary'?primary:options.find(k=>k.index===match.index)?.fields;
        requireCsv(keys?.length,changed);
        try {
          checkMapping(mapping,plan.fields,columns);
          checkUpdateFields(mapping,columns,keys);
        } catch(error) {
          check();
          this.keep(plan,req.token);
          return {success:false,canRemap:true,error:error instanceof Error?error.message:'请核对字段映射。'};
        }
        const store=await CsvReviewStore.create({files:plan.files,total:plan.total,req,
          registry:this.registry,columns,sources:plan.fields,mapping,match,keys,primary,job,check});
        dispose=store;
        await verifyCsvFiles(plan.files,check);
        await inspect();
        const token=randomUUID();
        const csvReview=await store.page(token,1,'all',check);
        check();
        const restriction=csvReview.writeRestriction || (!generation?denied:undefined);
        if(restriction) csvReview.writeRestriction=restriction;
        if(plan.saved) csvReview.savedTask=plan.saved;
        this.keep({...plan,reviewed:{match,mapping,keys,primary,store,restriction},expires:Date.now()+lifetime},token);
        dispose=undefined;
        return {success:true,csvReview};
      }
      requireCsv(req.action==='update' && plan.reviewed);
      const {store,match,keys,primary,restriction}=plan.reviewed;
      requireCsv(!restriction && generation && !session.config.readOnly &&
        typeof adapter.capabilities?.['sql.verified-merge']==='function',restriction||denied);
      const {rows,identities}=await store.selected(req.selection,check);
      const scope:BusinessScope={keys,primary,identities,signal};
      const verify=async()=>{
        check();
        const report=reporter(job,'preview');
        let count=0;
        await scanReviewFiles(plan.files,plan.fields,plan.total,signal,async batch=>{
          count+=batch.length;
          requireCsv(count<=plan.total);
          report(count,plan.total);
        },check);
        await inspect();
        const result=await verifyUpdates(req,this.registry,{token:req.token,rows,match},req.selection,check,scope);
        check();
        requireCsv(!result.conflicts && result.business.length===rows.length,changed);
        requireCsv(Buffer.byteLength(JSON.stringify(result.business))<=8*1024*1024,'选中记录的写入和回读值超过 8 MiB，请减少选择。');
        return result.business;
      };
      await verify();
      await this.approve(target,rows.length,'update');
      const updates=await verify();
      await inspect();
      await verifyCsvFiles(plan.files,check);
      check();
      const importedCount=await updateBusiness(req,this.registry,scope,updates,check,job);
      return {success:true,importedCount};
    } catch(error) {
      if(req.action==='export-review' || req.action==='save-review') return {success:false,reviewExpired:true,error:expired};
      if(error instanceof Error && error.message===unknownCommit) return {success:false,error:unknownCommit};
      if(signal.aborted || error instanceof ProductionDeclined) return {success:false,canceled:true};
      return {success:false,error:error instanceof CsvFailure || error instanceof CsvReviewError ||
        error instanceof CsvInputError ? error.message : req.action==='update'?
          '更新未完成，请重新核对文件、记录原值、目标权限和表约束。':message};
    } finally {
      await dispose?.close().catch(()=>{});
    }
  }
}
