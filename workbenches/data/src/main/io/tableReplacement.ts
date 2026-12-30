import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { WebContents } from 'electron';
import type { SqlAdapter,SqlBatch } from '@host/sdk/adapter';
import { replacePageSize,type ReplaceRequest,type ReplaceResult,type TransferTable } from '@host/src/shared/types/transfer';
import type { ConnectionRegistry } from '@host/src/main/drivers/registry';
import { ProductionDeclined } from '@host/src/main/ipc/production';
import type { IoJob } from '@host/src/main/io/jobs';
import { checkTable } from './transfer';
import { transferProjection } from './transferProjection';
import { tableReader } from './tableReader';
import { TransferConflict, constraintHint } from './transferReview';
import { checkSqliteSource } from '@host/src/main/io/sqliteComparison';
import { inspectRelation } from './transferIdentity';

type Draft=Extract<ReplaceRequest,{action:'preview'}>;
type Binding={req:Draft;src:SqlAdapter;dst:SqlAdapter;epoch:number};
type Snapshot={identity:string;before:SqlBatch;after:SqlBatch;fields:string[];keys:string[];schema:string;
  conversions:Extract<ReplaceResult,{kind:'preview'}>['conversions']};
type Plan=Binding & Snapshot & {expires:number;owner:WebContents;release:()=>void};
class Rejected extends Error {}
const stale='预览、连接或权限已变化，请重新预览整表覆盖。';
const invalid='整表覆盖只接受两个不同连接的完整表和字段映射。';
const changed='表结构、原记录或拟写入内容已变化，未覆盖目标表。请重新预览。';
const limit='整表覆盖每端最多 10 万行、100 万个单元格、32 MiB。';
// Never forward native errors. Even constraint messages may contain data or account names.
const diagnostics=new Map([
  [limit,limit],
  ['仅支持 UTF-8 编码的 SQLite 数据库，请先核对主库编码。','仅支持 UTF-8 编码的 SQLite 数据库，请先核对主库编码。'],
  ['整表覆盖的目标记录过多。',limit],
  ['整表覆盖的目标值超过 32 MiB。',limit],
  ['无法核对目标表触发器和跨库外键。需确认 TRIGGER 和全局 SELECT 权限，并关闭 partial_revokes。',
    '当前 MySQL 权限或配置无法核实触发器和跨库外键，已停止覆盖。'],
  ['无法核对 InnoDB 表身份、隔离级别或跨库外键，请检查 PROCESS 权限及目标表是否分区。',
    '无法核实 MySQL 表身份、隔离级别或跨库外键，已停止覆盖。'],
  ...['整表覆盖不支持自增列、生成列、不可见列或自动更新列。','整表覆盖不支持入站或出站外键。',
    '整表覆盖不支持入站或出站外键、生成列、标识列或序列默认值。','不支持带触发器的目标表。',
    '不能覆盖有生成列或隐藏列的表。','不能覆盖带触发器或被外键引用的表。','覆盖前后行数或回读结果不一致。',
    '整表覆盖遇到无法无损核对的值。'].map((v):[string,string]=>[v,v]),
]);
const incomplete='表中存在无法无损核对的值或重复主键。';
const uncertain:ReplaceResult={kind:'error',unknown:true,message:'无法确认整表覆盖的提交结果，请先回查目标表，勿重复执行。'};
const only=(req:ReplaceRequest,...fields:string[])=>Object.keys(req).every(k=>['action','requestId',...fields].includes(k));

function collector(fields:string[],keys:string[]) {
  const rows:SqlBatch=[],seen=new Set<string>();
  let bytes=0;
  return {rows,add(batch:SqlBatch) {
    if (!Array.isArray(batch) || rows.length+batch.length>100_000 ||
        (rows.length+batch.length)*fields.length>1_000_000) throw new Rejected(limit);
    for (const row of batch) {
      if (!row || Object.keys(row).length!==fields.length || keys.some(k=>row[k]==null)) throw new Rejected(incomplete);
      const copy=Object.fromEntries(fields.map(f=>{
        const v=row[f];
        if (!Object.hasOwn(row,f) || !(v===null || typeof v==='boolean' ||
            (typeof v==='string' && !/[\0\ufffd\ud800-\udfff]/u.test(v)) ||
            (typeof v==='number' && Number.isFinite(v) && (!Number.isInteger(v)||Number.isSafeInteger(v)))))
          throw new Rejected(incomplete);
        return [f,v];
      }));
      bytes+=Buffer.byteLength(JSON.stringify(copy));
      if (bytes>32*1024*1024) throw new Rejected(limit);
      const key=JSON.stringify(keys.map(k=>String(copy[k])));
      if (seen.has(key)) throw new Rejected(incomplete);
      seen.add(key);
      rows.push(copy);
    }
  }};
}

/** A whole-table replacement has its own short-lived review. It never enters a retry queue. */
export class TableReplacements {
  private plans=new Map<string,Plan>();
  constructor(private registry:ConnectionRegistry,
    private approve:(target:TransferTable,before:number,after:number)=>Promise<void>,
    private sameFile?:(left:string,right:string)=>boolean) {}

  private remember(owner:WebContents,binding:Binding,snapshot:Snapshot):ReplaceResult {
    for (const plan of this.plans.values()) if (plan.owner===owner) plan.release();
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
    this.plans.set(token,{...binding,...snapshot,owner,expires:Date.now()+300_000,release});
    return {kind:'preview',token,before:snapshot.before.length,after:snapshot.after.length,
      fields:[...snapshot.fields],keys:[...snapshot.keys],...(snapshot.conversions && {conversions:snapshot.conversions})};
  }

  async run(owner:WebContents,input:ReplaceRequest,job:IoJob,check:()=>void,epoch:number):Promise<ReplaceResult> {
    let writing=false,committing=false;
    try {
      check();
      const fresh=input.action==='preview';
      const plan=fresh?undefined:this.plans.get(input.token);
      if (!fresh && (!plan || plan.epoch!==epoch || plan.owner!==owner || plan.expires<=Date.now()))
        throw new Rejected(stale);
      if (fresh && !only(input,'source','target','mapping')) throw new Rejected(invalid);
      const req=fresh?structuredClone(input):plan!.req;
      const {source,target,mapping}=req;
      checkTable(source);
      checkTable(target);
      if (source.connectionId===target.connectionId) throw new Rejected(invalid);
      const registry=this.registry;
      const src=registry.getSqlAdapter(source.connectionId),dst=registry.getSqlAdapter(target.connectionId);
      if (src===dst || (plan && (src!==plan.src || dst!==plan.dst))) throw new Rejected(stale);
      const guard=()=>{
        job.signal.throwIfAborted();
        check();
        if (owner.isDestroyed() || src!==registry.getSqlAdapter(source.connectionId) ||
            dst!==registry.getSqlAdapter(target.connectionId) || registry.getSession(target.connectionId).config.readOnly)
          throw new Rejected(stale);
      };
      guard();
      if (input.action==='page' && plan) {
        const {side,offset}=input;
        if (!only(input,'token','side','offset') || (side!=='before' && side!=='after') ||
            !Number.isSafeInteger(offset) || offset<0 || offset%replacePageSize!==0 ||
            (offset>0 && offset>=plan[side].length)) throw new Rejected(stale);
        return {kind:'page',side,offset,rows:structuredClone(plan[side].slice(offset,offset+replacePageSize))};
      }

      const left=registry.getSession(source.connectionId).config,right=registry.getSession(target.connectionId).config;
      const replace=dst.capabilities?.['sql.verified-replace'];
      if (![left,right].every(c=>['sqlite','mysql','postgresql'].includes(c.type)) ||
          (left.type==='sqlite' && src.capabilities?.['sql.committed-stream']!==true) || typeof replace!=='function')
        throw new Rejected('请升级支持整表覆盖的连接器，并确认目标可写。');
      if (left.type==='sqlite' && right.type==='sqlite' && this.sameFile?.(source.connectionId,target.connectionId))
        throw new Rejected('来源与目标指向同一个 SQLite 文件，请改用独立文件。');
      if (plan) {
        if (input.action!=='apply' || !only(input,'token','confirmTable','confirmRows') ||
            input.confirmTable!==target.table || input.confirmRows!==plan.before.length)
          throw new Rejected('请准确输入目标表名和预览中的目标原行数。');
        plan.release();
        await this.approve(target,plan.before.length,plan.after.length);
        guard();
      }
      for (const [adapter,table,config] of [[src,source,left],[dst,target,right]] as const) {
        if (config.type==='sqlite') await checkSqliteSource(adapter,table,job.signal);
        guard();
      }
      const [a,b]=await Promise.all([src.getTableStructure(source.database,source.table,source.schema),
        dst.getTableStructure(target.database,target.table,target.schema)]);
      guard();
      for (const [structure,table,config] of [[a,source,left],[b,target,right]] as const) {
        if (structure.database!==table.database || structure.table!==table.table ||
            structure.schema!==(table.schema??(config.type==='postgresql'?'public':undefined))) throw new Rejected(changed);
      }
      if (b.foreignKeys?.length) throw new Rejected('存在外键的目标表不支持整表覆盖。');
      let projection;
      try { projection=await transferProjection(mapping,'append',
        {adapter:src,table:source,type:left.type,structure:a},
        {adapter:dst,table:target,type:right.type,structure:b},job.signal); }
      catch (error) {throw new Rejected(error instanceof TransferConflict?error.message:'请核对完整主键和字段映射。');}
      guard();
      const conversions=projection.conversions.map(({source,target,from,to})=>({source,target,from,to}));
      const original=createHash('sha256');
      const {keys}=projection,fields=b.columns.map(c=>c.name);
      if (fields.length!==projection.fields.length) throw new Rejected('整表覆盖要求映射目标表的每一列。');
      const incoming=collector(fields,keys),existing=collector(fields,keys);
      const read=tableReader(registry,source,a.columns,undefined,'transfer');
      let schema='';
      const collect=async(identity?:string,revision?:string)=>{
        guard();
        schema=JSON.stringify([identity,revision,a.columns,b.columns,left.env,right.env,projection.types]);
        if (identity && left.type===right.type && source.database===target.database &&
            a.schema===b.schema && source.table===target.table) {
          await inspectRelation(dst,target,b.schema,job.signal,async other=>{
            if (identity===other) throw new Rejected('来源与目标指向同一张表，请更换目标。');
          },new Rejected('无法核实来源与目标是否为同一张表。'));
          guard();
        }
        await read(async batch=>{
          guard();
          if (conversions.length) for (const row of batch)
            original.update(JSON.stringify(conversions.map(c=>row[c.source]))+'\n');
          incoming.add(projection.map(batch,incoming.rows.length));
          job.progress('preview',incoming.rows.length,plan?.after.length);
        },job.signal);
      };
      if (left.type==='sqlite') await collect();
      else await inspectRelation(src,source,a.schema,job.signal,collect,
        new Rejected('无法核实来源基表。请检查连接器、读取权限、行级安全策略或表结构。'));
      guard();
      const after=incoming.rows,before=existing.rows;
      if (!after.length) throw new Rejected('来源表为空，不能清空目标表。');
      schema+=original.digest('hex');
      if (plan && (plan.schema!==schema || !isDeepStrictEqual(after,plan.after))) throw new Rejected(changed);

      let identity='',reviewed=false;
      await replace({database:target.database,schema:target.schema,table:target.table,keys:[...keys],fields:[...fields],
        preview:!plan},async state=>{
        guard();
        if (reviewed || typeof state?.identity!=='string' || !state.identity) throw new Rejected(stale);
        identity=state.identity;
        existing.add(state.rows);
        if (plan && (identity!==plan.identity || !isDeepStrictEqual(before,plan.before))) throw new Rejected(changed);
        reviewed=true;
        if (!plan) return;
        job.progress('write',0,after.length);
        writing=true;
        return after;
      },()=>{
        guard();
        if (!plan || !reviewed || committing) throw new Rejected(stale);
        job.progress('commit',after.length,after.length);
        committing=true;
      },job.signal);
      if (plan) return committing?{kind:'done',deleted:before.length,inserted:after.length}:uncertain;
      guard();
      if (!reviewed) throw new Rejected(stale);
      return this.remember(owner,{req,src,dst,epoch},{identity,fields,keys,schema,before,after,
        conversions:conversions.length?conversions:undefined});
    } catch (error) {
      const text=error && typeof error==='object' && 'message' in error && typeof error.message==='string'?error.message:'';
      if (committing || text.startsWith('提交结果未知')) return uncertain;
      if (job.signal.aborted) return {kind:'error',message:'已停止整表覆盖。'};
      if (error instanceof ProductionDeclined) return {kind:'error',message:'已取消生产环境写入，请重新预览。'};
      const code=error && typeof error==='object' && 'code' in error?error.code:undefined;
      const hint=writing?constraintHint(code,text):undefined;
      return {kind:'error',message:error instanceof Rejected || error instanceof TransferConflict?error.message:hint??diagnostics.get(text)??
        '无法完成整表覆盖。请检查连接、读取及写入权限、触发器、双向外键、生成列和字段类型。'};
    }
  }
}
