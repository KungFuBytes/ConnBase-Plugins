import { createHash, randomUUID } from 'node:crypto';
import type { WebContents } from 'electron';
import type { SqlBatch, SqlPush } from '@host/sdk/adapter';
import type { TransferCounts, TransferDecision, TransferConversion, TransferMode, TransferRequest, TransferResult, TransferTable } from '@host/src/shared/types/transfer';
import { transferProjection } from './transferProjection';
import type { ConnectionRegistry } from '@host/src/main/drivers/registry';
import type { IoJob } from '@host/src/main/io/jobs';
import { tableReader } from './tableReader';
import type { AtomicRows } from './atomicOrder';
import { inspectBatchSource } from './transferIdentity';
import { checkSqliteSource } from '@host/src/main/io/sqliteComparison';
import { dependencySignature, targetRelations, type TargetRelations } from './transferOrder';
import { inspectParents } from './transferParents';
import { decisionDigest, TransferConflict, TransferReview, transferMode, written,
  type ObserveTransfer, type TransferRowPlan } from './transferReview';

type Preview = Extract<TransferRequest,{action:'preview'}>;
export type TransferProof = {
  req: Preview; source: object; target: object; signature: string; relations:TargetRelations;
  digest: string; total: number; counts: TransferCounts; targetDigests: string[];
  fields:string[]; keys:string[];
};
type Plan = TransferProof & { owner: WebContents; release: () => void };
export type ApproveTransfer = (target:TransferTable,mode:TransferMode,counts:TransferCounts,atomic?:true)=>Promise<void>;
const changed = '连接、结构或源数据已变化，请重新预览。';
const safeFailures = new Set([
  changed,
  'SQLite 文件已更改或不可用，请重新连接。',
  '传输前请先提交或回滚当前 SQLite 事务。',
  'SQLite 存在未保存的更改，请核对源文件后重新连接。',
  'SQLite 主键或文本含 NUL、U+FFFD 或无效 UTF-8，无法核对原值。',
  '无法核对目标表触发器，请确认当前账号或已启用角色具有 TRIGGER 权限。',
  '不支持带触发器的目标表。',
  '目标主键存在排序规则、类型转换或唯一性冲突，请核对原值。',
  '匹配行数已变化或结果不完整，请刷新表格后重试。',
]);

// A signed connector can still propagate a native error containing a key value or connection string.
function safeTransferFailure(error:unknown,signal:AbortSignal):never {
  signal.throwIfAborted();
  if (error instanceof TransferConflict) throw error;
  const message=error && typeof error==='object' && 'message' in error ? error.message : undefined;
  if (typeof message==='string' && safeFailures.has(message)) throw new TransferConflict(message);
  throw Error('传输未完成。请检查目标表主键或唯一键冲突、触发器、字段类型、权限和连接状态后重新预览。');
}

export function checkTable(table: TransferTable) {
  if (!table || Object.keys(table).some(k=>!['connectionId','database','schema','table'].includes(k)) ||
    [table.connectionId,table.database,table.table,...(table.schema===undefined?[]:[table.schema])]
      .some(name=>typeof name!=='string'||!name||name.length>512||name.includes('\0'))) throw Error('请指定有效的连接、库和表。');
}

export class TableTransfers {
  private plans = new Map<string,Plan>();
  constructor(private registry: ConnectionRegistry,
    private record?: (owner:WebContents,proof:TransferProof)=>string,
    private approve?:ApproveTransfer) {}

  async run(owner: WebContents, input: TransferRequest, job: IoJob): Promise<TransferResult> {
    const {registry} = this;
    let plan: Plan | undefined;
    let req: Preview;
    if (input.action==='apply') {
      plan=this.plans.get(input.token);
      if (!plan || plan.owner!==owner) throw Error('预览已失效，请重新预览。');
      if (input.confirmTable!==plan.req.target.table ||
          Object.keys(input).some(k=>!['action','token','requestId','confirmTable'].includes(k))) {
        throw Error('请确认目标表名再传输。');
      }
      plan.release();
      req=plan.req;
      if (this.approve) await this.approve(req.target,req.mode,plan.counts);
    } else if (input.action==='preview' && Object.keys(input).every(k=>
      ['requestId','action','source','target','mapping','filter','mode'].includes(k))) req=structuredClone(input);
    else throw Error('传输操作无效。');
    let ordered:TransferRowPlan|undefined;
    if (plan?.relations.parents.length) {
      try {
        ordered=await recheckTransfers(registry,owner,[plan],job,()=>{
          job.signal.throwIfAborted();
          if (owner.isDestroyed()) throw Error(changed);
        },{kind:'single'});
      } catch (error) { safeTransferFailure(error,job.signal); }
    }
    const {proof,sample,decisions,verifiedReferences,conversions}=await processTransfer(registry,owner,req,job,{plan,ordered,single:true});
    if (plan) return {success:true,rowCount:written(proof.counts),reportToken:this.record?.(owner,proof)};
    if (this.plans.size>=8) this.plans.values().next().value?.release();
    const token=randomUUID();
    const release=()=>{
      clearTimeout(timer);
      owner.removeListener('destroyed',release);
      owner.removeListener('did-navigate',release);
      owner.removeListener('render-process-gone',release);
      this.plans.delete(token);
    };
    const timer=setTimeout(release,300_000);
    timer.unref();
    owner.once('destroyed',release);
    owner.once('did-navigate',release);
    owner.once('render-process-gone',release);
    this.plans.set(token,{...proof,owner,release});
    return {success:true,preview:{token,total:proof.total,sample,decisions,counts:{...proof.counts},mode:req.mode,
      selfReference:proof.relations.selfReference,verifiedReferences,...(conversions && {conversions})}};
  }
}

// Check all participating tables before the first write, but retain only the
// current table's permutation and original row digests until its transaction.
export async function recheckTransfers(registry:ConnectionRegistry,owner:WebContents,proofs:TransferProof[],
  job:IoJob,check:()=>void,scope:{kind:'single'|'later'}|{kind:'batch';dependencies:string;atomic?:AtomicRows}):Promise<TransferRowPlan|undefined> {
  const atomic=scope.kind==='batch'?scope.atomic:undefined;
  const targets=proofs.map(p=>p.req.target);
  const refs=await inspectParents(registry,targets,job.signal,check,proofs,atomic);
  const before:string[]=[];
  for (const [i,old] of proofs.entries()) {
    const observe=refs.observer(i);
    if (!observe) continue;
    const collect=!atomic && !i && old.relations.selfReference && old.req.mode!=='append';
    const {proof}=await processTransfer(registry,owner,old.req,{signal:job.signal,progress(_phase,rows){
      check();
      if (atomic) job.progress('preview',rows,old.total,i);
    }},{
      atomicTargets:atomic?targets:undefined,preflightKeys:scope.kind!=='single',observeRow(row,entry){
        observe(row,entry);
        if (collect) before.push(decisionDigest(row,entry));
      },
    });
    refs.verify(i,proof);
    if (old.source!==proof.source || old.signature!==proof.signature || old.digest!==proof.digest ||
        old.total!==proof.total || JSON.stringify(old.targetDigests)!==JSON.stringify(proof.targetDigests))
      throw new TransferConflict('父键核对涉及的连接、映射或数据已变化，请重新预检。');
  }
  const {order,orders}=await refs.finish();
  if (scope.kind==='batch' && (order.some((t,i)=>t.index!==i) || dependencySignature(order)!==scope.dependencies))
    throw new TransferConflict('批次父键依赖或执行顺序已变化，请重新预检。');
  return orders[0]?{order:orders[0],before}:undefined;
}

// Both workflows recheck the captured adapter identities, column definitions and mapped stream.
export async function processTransfer(registry:ConnectionRegistry, owner:WebContents, req:Preview, job:IoJob,
  {plan,preflightKeys,observeRow,single,ordered,atomicTargets}:{
    atomicTargets?:TransferTable[];
    plan?:TransferProof;preflightKeys?:boolean;observeRow?:ObserveTransfer;single?:boolean;ordered?:TransferRowPlan;
  }): Promise<{proof:TransferProof;sample:SqlBatch;decisions:TransferDecision[];verifiedReferences:number;conversions?:TransferConversion[]}> {
    const {signal,progress}=job;
    const {source,target,filter,mapping,mode}=req;
    transferMode(mode);
    if (filter!==undefined && (!filter || Object.keys(filter).some(k=>
      !['whereClause','sortColumn','sortDirection','totalRows'].includes(k)))) throw Error('筛选范围无效。');
    checkTable(source);
    checkTable(target);
    if (source.connectionId===target.connectionId) throw Error('请选择其他连接作为目标。');
    const src=registry.getSqlAdapter(source.connectionId);
    const dst=registry.getSqlAdapter(target.connectionId);
    const origin=registry.getSession(source.connectionId);
    const dest=registry.getSession(target.connectionId);
    const append=dst.capabilities?.['sql.verified-append'];
    const merge=dst.capabilities?.['sql.verified-merge'];
    if (dest.config.readOnly) throw Error('目标连接为只读。');
    if (![origin,dest].every(s=>['mysql','postgresql','sqlite'].includes(s.config.type)) ||
        typeof src.capabilities?.['sql.stream-rows']!=='function' || (mode==='append' && typeof append!=='function')) {
      throw Error('请使用支持流式读取和事务追加的 MySQL、PostgreSQL 或 SQLite 连接器。');
    }
    if (mode!=='append' && typeof merge!=='function')
      throw new TransferConflict('请升级目标连接器以支持按主键跳过或更新。');
    if (origin.config.type==='sqlite' && src.capabilities?.['sql.committed-stream']!==true)
      throw new TransferConflict('请升级 SQLite 来源连接器，以核对文件和未提交的事务。');
    const check = () => {
      signal.throwIfAborted();
      if (owner.isDestroyed() || src!==registry.getSqlAdapter(source.connectionId) ||
          dst!==registry.getSqlAdapter(target.connectionId) || registry.getSession(target.connectionId).config.readOnly ||
          (plan && (src!==plan.source || dst!==plan.target))) throw Error(changed);
    };
    check();
    // PRAGMA table_info can otherwise resolve a TEMP table over the main table.
    try {
      if (origin.config.type==='sqlite') await checkSqliteSource(src,source,signal);
      if (dest.config.type==='sqlite') await checkSqliteSource(dst,target,signal);
    } catch {
      signal.throwIfAborted();
      throw new TransferConflict('无法确认 SQLite 主库表，请核对连接与同名临时对象。');
    }
    check();
    const [a,b]=await Promise.all([
      src.getTableStructure(source.database,source.table,source.schema),
      dst.getTableStructure(target.database,target.table,target.schema),
    ]).catch(()=>{ throw new TransferConflict('无法读取表结构，请核对两端连接和权限。'); });
    check();
    const matches=(t:TransferTable,actual:typeof a,type:string)=>actual.database===t.database && actual.table===t.table &&
      actual.schema===(t.schema ?? (type==='postgresql'?'public':undefined));
    if (!matches(source,a,origin.config.type) || !matches(target,b,dest.config.type)) throw Error(changed);
    const relations=targetRelations(dest.config.type,b);
    const {keys,fields,map,conversions,types}=await transferProjection(mapping,mode,
      {adapter:src,table:source,type:origin.config.type,structure:a},
      {adapter:dst,table:target,type:dest.config.type,structure:b},signal);
    check();
    const signature=JSON.stringify([a.columns,relations.signature,origin.config.env,dest.config.env,types]);
    if (plan && signature!==plan.signature) throw Error(changed);
    if (plan && relations.selfReference!==!!ordered) throw new TransferConflict(changed);
    let refs:Awaited<ReturnType<typeof inspectParents>>|undefined;
    if (single && !plan && relations.parents.length) {
      try {
        refs=await inspectParents(registry,[target],signal,check,[{target:dst,relations}]);
        observeRow=refs.observer(0);
      } catch (error) { safeTransferFailure(error,signal); }
    }
    const keySet=preflightKeys || mode!=='append' || (!plan && relations.selfReference) ? new Set<string>() : undefined;
    const keyOf=(row:Record<string,unknown>)=>createHash('sha256').update(JSON.stringify(keys.map(k=>row[k]))).digest('base64');
    const read=tableReader(registry,source,a.columns,filter,'transfer');
    const review=new TransferReview(mode,keys,fields,plan?.targetDigests,observeRow,ordered);
    const {sample,decisions}=review;
    const hash=createHash('sha256');
    // Only the currently executing self-referencing table needs buffered
    // rows. Bound both payload and object overhead, also during preview.
    const buffer:SqlBatch=[];
    let bytes=0;
    let count=0;
    let produced=false;
    let verified=false;
    const produce=async (push?:SqlPush)=>{
      if (produced || ((plan || mode!=='append') && typeof push!=='function')) throw Error('连接器未按约定接收写入批次。');
      produced=true;
      const collect=()=>read(async batch=>{
        check();
        const rows=map(batch,count);
        for (const [index,row] of rows.entries()) {
          // Bind the originals even if conversion normalizes their wire format.
          if (conversions.length) hash.update(JSON.stringify(conversions.map(c=>batch[index][c.source]))+'\n');
          const serialized=JSON.stringify(row)+'\n';
          hash.update(serialized);
          if (relations.selfReference) {
            bytes+=Buffer.byteLength(serialized);
            if (bytes>32*1024*1024 || (count+rows.length)*fields.length>1_000_000 || count+rows.length>100_000)
              throw new TransferConflict('自引用表最多 10 万行、100 万个字段值和 32 MiB 数据，请缩小范围。');
          }
          if (keySet) {
            if (keySet.size>=100_000) throw new TransferConflict('单表超过 10 万行，请缩小范围或使用单表严格追加。');
            const key=keyOf(row);
            if (keySet.has(key)) throw new TransferConflict('源表映射后的主键重复。');
            keySet.add(key);
          }
        }
        if (ordered) buffer.push(...rows);
        else await review.batch(rows,push);
        check();
        count+=rows.length;
        progress(plan && !ordered?'write':'preview',count,plan?.total??filter?.totalRows);
      },signal);
      if (atomicTargets && origin.config.type!=='sqlite') {
        await inspectBatchSource(registry,source,atomicTargets,signal,async(identity,revision)=>{
          check();
          hash.update(JSON.stringify([identity,revision])+'\n');
          await collect();
        });
      } else await collect();
      check();
      // Only a complete table in an atomic group can be an explicit zero.
      if (!count && (!atomicTargets || filter)) throw new TransferConflict('传输范围没有数据。');
      if (plan && (count!==plan.total || hash.digest('hex')!==plan.digest)) throw Error(changed);
      if (ordered) {
        if (ordered.order.length!==count) throw Error(changed);
        for (let offset=0;offset<count;offset+=128) {
          check();
          const rows=ordered.order.slice(offset,offset+128).map(index=>buffer[index]);
          await review.batch(rows,push);
          check();
          progress('write',offset+rows.length,count);
          if (offset+rows.length<count) await new Promise<void>(resolve=>setImmediate(resolve));
        }
      }
      review.finish(count);
      if (plan) {
        progress('commit',count,count);
        verified=true;
      }
    };
    if (plan || mode!=='append') {
      try {
        const params={database:target.database,schema:target.schema,table:target.table,fields,keys};
        if (mode==='append') await append!(params,produce,signal);
        else await merge!({...params,mode,preview:!plan},produce,review.observe,signal);
        if (plan && !verified) throw Error('提交结果未知，请回查目标表。');
        if (!produced) throw new TransferConflict('目标连接器未执行预检。');
      } catch(error) {
        if (plan && error instanceof Error && error.message.startsWith('提交结果未知'))
          throw Error('提交结果未知，请先核对目标表。');
        safeTransferFailure(error,signal);
      }
      if (plan) return {proof:plan,sample,decisions,verifiedReferences:0};
      check();
    } else await produce().catch(error=>safeTransferFailure(error,signal));
    if (keySet && mode==='append') {
      // Compare exact mapped keys only. Collation, conversion and unique constraints still belong to the target transaction.
      await tableReader(registry,target,b.columns,undefined,'keys')(async batch=>{
        check();
        if (batch.some(row=>keySet.has(keyOf(row)))) throw new TransferConflict('目标表已有相同主键。');
      },signal).catch(error=>safeTransferFailure(error,signal));
      check();
    }
    let verifiedReferences=0;
    if (refs) {
      try { verifiedReferences=(await refs.finish()).counts[0]; }
      catch (error) { safeTransferFailure(error,signal); }
    }
    if (conversions.length && Buffer.byteLength(JSON.stringify([sample,decisions,conversions]))>4*1024*1024)
      throw new TransferConflict('预览样本超过 4 MiB，请缩小范围。');
    return {proof:{req,source:src,target:dst,signature,relations,fields,keys,digest:hash.digest('hex'),total:count,
      counts:review.counts,targetDigests:review.digests},sample,decisions,verifiedReferences,
      ...(conversions.length && {conversions})};
}
