import type {WebContents} from 'electron';
import {isDeepStrictEqual} from 'node:util';
import type {CreateParent,SchemaSession} from '@host/sdk/adapter';
import type {ConnectionRegistry} from '@host/src/main/drivers/registry';
import {isProduction,reviewDatabase} from '@host/src/shared/utils/production';
import type {TransferItem,TransferTable} from '@host/src/shared/types/transfer';
import {captureCreated} from './deploymentTransfer';
import {deploymentGroups,deploymentSteps,schemaTableLimit, type DeploymentPlan, type DeploymentResult, type DeploymentStep, type SchemaDeploymentRequest,
  type SchemaDeploymentResponse, type SchemaPair} from '@host/src/shared/types/schemaDeployment';
import {inspectTable,planPair,unchanged,verified,type TablePlan} from '@host/src/main/ipc/schemaPlan';
import {CreateRefused,executeCreate,externalParents,planCreate,planReference,sameCreatePlan,validateParent,
  type CreatePlan,type ReferencePlan} from './schemaCreate';
import {ProductionDeclined,type WriteTarget} from '@host/src/main/ipc/production';
import {WindowTickets} from '@host/src/main/ipc/windowTickets';
import {cycleParents,executeCycle,prepareCycle,probeCycle} from './schemaCycle';

type Registry=Pick<ConnectionRegistry,'getSession'|'getSqlAdapter'>;
type Approve=(id:string,target:WriteTarget)=>Promise<boolean>;
type Apply=Extract<SchemaDeploymentRequest,{action:'apply'}>;
type Engine=DeploymentPlan['engine'];
type Guard=()=>void;
type Job={owner:WebContents;epoch:number;controller:AbortController;check:Guard;cancelled:boolean};
type WritePlan=TablePlan|CreatePlan;
type Plan=WritePlan|ReferencePlan;
type Batch={engine:Engine;production:boolean;tables:Plan[];mapping:ReadonlyMap<string,string>;current:Guard;connected:Guard};
type Receipt={json:string;transfer?:Awaited<ReturnType<typeof captureCreated>>};
type Selection={table:WritePlan;steps:DeploymentStep[]};
function clockPreview({definition:{columns}}:CreatePlan) {
  const onInsert=columns.filter(c=>c.defaultValue?.kind==='clock').map(c=>c.name);
  const onUpdate=columns.filter(c=>c.updateClock).map(c=>c.name);
  return onInsert.length||onUpdate.length ? {clockColumns:{onInsert,onUpdate}} : {};
}
function createReview(table:CreatePlan) {
  const {indexes,uniqueConstraints,columns,foreignKeys}=table.definition;
  const unique=indexes.filter(i=>i.unique).length;
  const defaults=columns.filter(c=>c.defaultValue!==null).length;
  const {clockColumns:clocks}=clockPreview(table);
  const parts=['新建空表'];
  if(table.cycle)parts.push('循环外键组 '+table.cycle.join('、')+(table.member?.alterSql?'，建表后补加外键':''));
  if(indexes.length>unique)parts.push((indexes.length-unique)+' 个普通索引');
  if(unique)parts.push(unique+' 个唯一索引');
  if(uniqueConstraints.length)parts.push(uniqueConstraints.length+' 个唯一约束');
  if(foreignKeys.length)parts.push(foreignKeys.length+' 个外键');
  if(defaults)parts.push(defaults+' 个默认值');
  if(clocks?.onInsert.length)parts.push('含 '+clocks.onInsert.length+' 个当前时间或日期默认值');
  if(clocks?.onUpdate.length)parts.push(clocks.onUpdate.length+' 列自动记录更新时间');
  if(table.existingParents.length)parts.push('引用已有父表 '+table.existingParents.join('、'));
  return '部署表结构（'+parts.join('，')+'）';
}
function references(table:Plan) {
  return table.mode==='create'&&table.existingParents.length ? {existingParents:[...table.existingParents]} : {};
}
function groupOf(table:CreatePlan,tables:Plan[]) {
  const members=tables.filter((p):p is CreatePlan=>p.mode==='create'&&p.cycle===table.cycle);
  insist(table.cycle && members.length===table.cycle.length && members.every((p,i)=>p.pair.target.table===table.cycle![i]),
    '循环外键表组必须一起选择。');
  return members;
}
class Refused extends Error {}
function insist(condition:unknown,message='结构部署参数无效，请重新预览。'):asserts condition {
  if (!condition) throw new Refused(message);
}
function exact(obj:object,keys:string[]) {
  insist(!!obj && typeof obj==='object' && !Array.isArray(obj) && Object.keys(obj).every(k=>keys.includes(k)));
}
const label=(s:string)=>typeof s==='string' && s.length>0 && s.length<=512 &&
  !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(s);
const name=(s:string)=>label(s) && /^[\p{L}\p{N}_$]{1,255}$/u.test(s);

function validate(pairs:SchemaPair[]) {
  insist(Array.isArray(pairs) && pairs.length>=1 && pairs.length<=schemaTableLimit);
  const sources=new Set<string>(),targets=new Set<string>();
  for (const pair of pairs) {
    exact(pair,['source','target','mode']);
    insist(pair.mode==='alter' || pair.mode==='create' || pair.mode==='reference','请明确选择目标表操作。');
    for (const side of ['source','target'] as const) {
      const t=pair[side], scope=pairs[0][side];
      exact(t,['connectionId','database','schema','table']);
      insist(label(t.connectionId) && label(t.database) && name(t.table) && (t.schema===undefined || name(t.schema)));
      insist(t.connectionId===scope.connectionId && t.database===scope.database && t.schema===scope.schema);
      (side==='source'?sources:targets).add(JSON.stringify([t.connectionId,t.database,t.schema,t.table]));
    }
  }
  insist(sources.size===pairs.length && targets.size===pairs.length && ![...targets].some(t=>sources.has(t)),
    '请排除重复表和同时作为源与目标的表。');
}

function orderTables(engine:Engine,plans:Plan[]) {
  const creates=new Map(plans.filter((p):p is CreatePlan=>p.mode==='create').map(t=>[t.pair.target.table,t]));
  const existing=new Map(plans.filter((p):p is ReferencePlan=>p.mode==='reference').map(t=>[t.pair.target.table,t]));
  const used=new Set<string>();
  for(const child of creates.values()){
    for(const [i,fk] of child.definition.foreignKeys.entries()){
      const parent=creates.get(fk.table)??existing.get(fk.table);
      insist(parent,'请添加被引用的父表。');
      try {
        validateParent(engine,child.source.definition,child.source.definition.foreignKeys[i],parent.source.definition);
        validateParent(engine,child.definition,fk,parent.mode==='create'?parent.definition:parent.target.definition);
      }
      catch {throw new Refused('请核对「'+child.pair.target.table+'」与父表「'+fk.table+'」的列类型、唯一键和键序。');}
    }
    for(const name of externalParents(child)){
      const parent=creates.get(name);
      if(parent)child.steps[0].dependsOn.push(parent.steps[0].id);
      else {child.existingParents.push(name);used.add(name);}
    }
  }
  insist(used.size===existing.size,'选择的已有父表未被任何新建表引用，请移除多余的表对。');
  const groups=deploymentGroups(plans);
  insist(groups,'无法核实新建表之间的外键依赖。');
  for(const group of groups)if(group.length>1){
    insist(group.every((p):p is CreatePlan=>p.mode==='create'));
    prepareCycle(engine,group);
  }
  return groups.flat();
}

function select(batch:Batch,req:Apply) {
  const {selected,confirmTables}=req;
  insist(Array.isArray(selected) && selected.length>0 && selected.length<=256 && Array.isArray(confirmTables));
  const ids=new Set(selected);
  const items=batch.tables.filter((t):t is WritePlan=>t.mode!=='reference')
    .map(table=>({table,steps:table.steps.filter(s=>ids.has(s.id))})).filter(x=>x.steps.length);
  const all=deploymentSteps(batch.tables).map(x=>x.step).filter(s=>ids.has(s.id));
  for(const {table,steps} of items)if(table.mode==='create' && table.cycle){
    insist(steps.length===table.steps.length,'请完整选择循环外键表组的建表和约束步骤。');
    groupOf(table,items.map(i=>i.table));
  }
  insist(all.length===selected.length && all.every((s,i)=>s.id===selected[i] && s.dependsOn.every(d=>ids.has(d))),
    '所选步骤缺少依赖或顺序不正确，请重新预览。');
  insist(items.length===confirmTables.length && items.every((x,i)=>x.table.pair.target.table===confirmTables[i]),
    '请逐表确认所选目标。');
  if(batch.engine==='mysql'){
    const names=new Set<string>();
    for(const {table} of items)if(table.mode==='create')for(const key of table.definition.foreignKeys){
      const name=key.name!.toLowerCase();
      insist(!names.has(name),'所选表的外键名称在目标库中重复，请重新核对。');
      names.add(name);
    }
  }else{
    // Tables and indexes share a namespace. PostgreSQL also creates a
    // composite type and an array type, separate from the index namespace.
    const names=new Set<string>(),pgTypes=new Set<string>();
    const reserve=(name:string)=>{
      const key=batch.engine==='sqlite'?name.toLowerCase():name;
      insist(!names.has(key),'所选建表或索引步骤的名称冲突，请重新核对。');
      names.add(key);
    };
    for(const {table,steps} of items) {
      for(const step of steps) if(step.kind==='table'||step.kind==='index')reserve(step.name);
      if (table.mode==='create') {
        for(const index of table.source.definition.indexes)reserve(index.name);
        if(batch.engine==='postgresql'){
          const target=table.pair.target.table;
          insist(!pgTypes.has(target),'目标表「'+target+'」与本批次先创建的 PostgreSQL 数组类型重名，请修改表名。');
          pgTypes.add(target);
          // Keep whole UTF-8 characters when clipping a 63-byte identifier.
          for(let n=1;n<=63;n++){
            let arrayName='_'.repeat(n);
            for(const c of target){
              if(Buffer.byteLength(arrayName+c)>63)break;
              arrayName+=c;
            }
            if(!pgTypes.has(arrayName)){pgTypes.add(arrayName);break;}
          }
          if(table.source.definition.primaryKey.length)reserve(target+'_pkey');
          for(const constraint of table.source.definition.uniqueConstraints)reserve(constraint.name!);
        }
      }
    }
  }
  return items;
}

export class SchemaDeployments {
  private readonly plans=new WindowTickets<Batch>();
  private readonly reports=new WindowTickets<Receipt>(900_000,12);
  private readonly jobs=new Map<string,Job>();
  private readonly writing=new Set<string>();
  constructor(private readonly registry:Registry,private readonly review:Approve,
    private readonly save?:(read:()=>string)=>Promise<boolean>) {}

  createdTransfer(owner:WebContents,epoch:()=>number,token:string,items:TransferItem[]) {
    const read=()=>this.reports.read(owner,epoch(),token);
    const receipt=read();
    if(!receipt.transfer)throw Error();
    return receipt.transfer(items,()=>{if(read()!==receipt)throw Error();});
  }

  async run(owner:WebContents,input:SchemaDeploymentRequest,epoch:number,check:Guard):Promise<SchemaDeploymentResponse> {
    try {
      check();
      const req=structuredClone(input);
      if (req.action==='export') {
        exact(req,['action','reportToken']);
        insist(this.save && label(req.reportToken));
        const read=()=>{check();return this.reports.read(owner,epoch,req.reportToken).json;};
        read();
        return {kind:'export',saved:await this.save(read)};
      }
      const id=req.requestId;
      insist(label(id) && id.length<=128);
      if (req.action==='cancel') {
        exact(req,['action','requestId']);
        const job=this.jobs.get(id);
        if (!job || job.owner!==owner || job.epoch!==epoch) return {kind:'cancel',accepted:false};
        job.cancelled=true;
        job.controller.abort();
        return {kind:'cancel',accepted:true};
      }
      insist(!this.jobs.has(id) && this.jobs.size<4,'已有结构任务在运行，请稍后重试。');
      const controller=new AbortController();
      const stop=()=>controller.abort();
      const job:Job={owner,epoch,controller,cancelled:false,check:()=>{
        check();
        insist(!owner.isDestroyed() && !controller.signal.aborted && !job.cancelled,'已停止结构任务。');
      }};
      owner.once('destroyed',stop);
      owner.once('did-navigate',stop);
      this.jobs.set(id,job);
      try {
        if (req.action==='preview') {
          exact(req,['action','requestId','pairs']);
          return await this.preview(job,req.pairs);
        }
        insist(req.action==='apply');
        exact(req,['action','requestId','token','selected','confirmTables']);
        let batch:Batch;
        try { batch=this.plans.read(owner,epoch,req.token,true); }
        catch { throw new Refused('预览已失效或已使用，请重新预览。'); }
        const selected=select(batch,req);
        const key=batch.tables[0].pair.target.connectionId;
        insist(!this.writing.has(key),'目标连接已有部署任务，请稍后重新预览。');
        this.writing.add(key);
        try { return await this.apply(job,batch,selected); }
        finally { this.writing.delete(key); }
      } finally {
        this.jobs.delete(id);
        owner.removeListener('destroyed',stop);
        owner.removeListener('did-navigate',stop);
        stop();
      }
    } catch (error) {
      const message=error instanceof Refused || error instanceof CreateRefused ? error.message : error instanceof ProductionDeclined ?
        '已取消生产环境写入。' : '无法核验结构任务。请检查连接、权限、表定义或重新预览。';
      return {kind:'error',message};
    }
  }

  private async borrow<T>(job:Job,table:TransferTable,write:boolean,work:(session:SchemaSession)=>Promise<T>) {
    job.check();
    const fn=this.registry.getSqlAdapter(table.connectionId).capabilities?.['sql.schema-session'];
    insist(typeof fn==='function','连接器缺少结构部署能力，请更新连接器。');
    let called=false,done=false,closed=false,result!:T;
    const {database,schema,table:name}=table;
    try {
      await fn({database,schema,table:name,write},async session=>{
        insist(!called && !closed);
        called=true;
        job.check();
        result=await work(session);
        done=true;
      },job.controller.signal);
      insist(done);
      return result;
    } finally { closed=true; }
  }

  private read(job:Job,t:TransferTable) {
    return this.borrow(job,t,false,session=>inspectTable(session,t));
  }

  private creator(t:TransferTable) {
    const fn=this.registry.getSqlAdapter(t.connectionId).capabilities?.['sql.schema-create'];
    insist(typeof fn==='function','连接器缺少空表创建能力，请先更新两端连接器。');
    return fn;
  }

  private cycle(t:TransferTable) {
    return this.registry.getSqlAdapter(t.connectionId).capabilities?.['sql.schema-cycle'];
  }

  private missing(job:Job,engine:Engine,pair:SchemaPair,mapping:ReadonlyMap<string,string>,check:Guard) {
    check();
    return planCreate(engine,pair,mapping,this.creator(pair.source),this.creator(pair.target),job.controller.signal,check);
  }

  private reference(job:Job,engine:Engine,pair:SchemaPair,check:Guard) {
    check();
    return planReference(engine,pair,this.creator(pair.source),this.creator(pair.target),job.controller.signal,check);
  }

  private async preview(job:Job,pairs:SchemaPair[]):Promise<SchemaDeploymentResponse> {
    validate(pairs);
    const {source,target}=pairs[0];
    const from=this.registry.getSession(source.connectionId),to=this.registry.getSession(target.connectionId);
    const engine=to.config.type;
    insist(from.config.type===engine && (engine==='mysql'||engine==='postgresql'||engine==='sqlite'),
      '仅支持同类型的 MySQL、PostgreSQL 或 SQLite 表。');
    for (const t of [source,target]) {
      insist((engine==='postgresql'?!!t.schema:t.schema===undefined) && (engine==='sqlite'||name(t.database)));
    }
    const production=isProduction(to.config,target.database);
    const adapters=[source,target].map(t=>this.registry.getSqlAdapter(t.connectionId));
    const targets=new Set<string>();
    for (const {target:t} of pairs) {
      const key=engine==='postgresql'?t.table:t.table.toLowerCase();
      insist(!targets.has(key),'目标表名重复，请重新核对。');
      targets.add(key);
    }
    let expiresAt=Infinity;
    const connected=()=>{
      insist(from===this.registry.getSession(source.connectionId) && to===this.registry.getSession(target.connectionId) &&
        adapters[0]===this.registry.getSqlAdapter(source.connectionId) && adapters[1]===this.registry.getSqlAdapter(target.connectionId) &&
        from.config.type===engine && to.config.type===engine && production===isProduction(to.config,target.database),
        '连接或环境已变化，请重新预览。');
      insist(!to.config.readOnly,'只读连接不能作为部署目标。');
    };
    const current=()=>{
      insist(Date.now()<expiresAt,'结构预览已过期，请重新核对。');
      connected();
    };
    const plans:Plan[]=[];
    const mapping=new Map(pairs.filter(p=>p.mode!=='alter').map(p=>[p.source.table,p.target.table]));
    current();
    for (const pair of pairs) {
      if (pair.mode==='reference') {
        plans.push(await this.reference(job,engine,pair,()=>{job.check();current();}));
        continue;
      }
      if (pair.mode==='create') {
        plans.push(await this.missing(job,engine,pair,mapping,()=>{job.check();current();}));
        continue;
      }
      const left=await this.read(job,pair.source);
      const plan=await this.borrow(job,pair.target,false,async session=>{
        const right=await inspectTable(session,pair.target);
        insist(left.identity!==right.identity,'源表和目标表指向相同的数据库对象。');
        return planPair(engine,pair,left,right,session);
      });
      job.check();
      current();
      plans.push(plan);
    }
    const tables=orderTables(engine,plans);
    for(const t of tables)if(t.mode==='create' && t.cycle?.[0]===t.pair.target.table) {
      job.check();current();
      await probeCycle(groupOf(t,tables),this.cycle(t.pair.target),job.controller.signal);
      job.check();current();
    }
    insist(tables.reduce((n,t)=>n+t.steps.length+(t.mode==='create'?
      t.definition.indexes.length+t.definition.uniqueConstraints.length+t.definition.foreignKeys.length:0),0)<=256 &&
      JSON.stringify(tables).length<=4_000_000,
      '结构计划过大，请缩小表范围。');
    const identities=new Set(tables.flatMap(t=>[t.source.identity,t.target.identity]));
    insist(identities.size===2*tables.length,'多个连接指向同一个表，请移除重复项。');
    const token=this.plans.issue(job.owner,job.epoch,{tables,engine,production,current,connected,mapping});
    expiresAt=token.expiresAt;
    return {kind:'preview',plan:{...token,engine,production,tables:tables.map(t=>({
      mode:t.mode,sourceTable:t.pair.source.table,targetTable:t.pair.target.table,blocked:t.blocked,...references(t),
      ...(t.mode==='create' && clockPreview(t)),
      ...(t.mode==='create' && t.cycle && {cycle:[...t.cycle]}),
      steps:t.steps.map(({id,kind,name,sql,dependsOn})=>({id,kind,name,sql,dependsOn:[...dependsOn]})),
    }))}};
  }

  private async apply(job:Job,batch:Batch,selected:Selection[]):Promise<SchemaDeploymentResponse> {
    const check=()=>{job.check();batch.current();};
    const stale='源表或目标表已变化，请刷新并重新预览。';
    const existing=new Map(batch.tables.filter((t):t is ReferencePlan=>t.mode==='reference').map(t=>[t.pair.target.table,t]));
    const recheck=async (name:string):Promise<CreateParent>=>{
      const plan=existing.get(name);
      insist(plan,stale);
      const fresh=await this.reference(job,batch.engine,plan.pair,check);
      insist(isDeepStrictEqual(plan,fresh),'引用的父表已变化，请刷新并重新预览。');
      const {identity,definition,revision}=plan.target;
      return {kind:'existing',table:name,identity,definition,revision};
    };
    for (const {table,steps} of selected) {
      const {target}=table.pair;
      check();
      const approved=await this.review(target.connectionId,{
        database:reviewDatabase(this.registry.getSession(target.connectionId).config,target.database),
        table:[target.schema,target.table].filter(Boolean).join('.'),action:table.mode==='create'
          ? createReview(table)
          : '部署表结构（'+steps.length+' 步）'});
      insist(!batch.production || approved===true,'生产环境操作未获确认。');
    }
    // Preflight every selected pair after all prompts. A stale last pair must not leave the first half deployed.
    const required=new Set(selected.flatMap(({table})=>table.mode==='create'?table.existingParents:[]));
    for(const name of required)await recheck(name);
    for (const {table} of selected) {
      check();
      if (table.mode==='create') {
        insist(sameCreatePlan(table,await this.missing(job,batch.engine,table.pair,batch.mapping,check)),stale);
        continue;
      }
      insist(unchanged(table.source,await this.read(job,table.pair.source)),stale);
      insist(unchanged(table.target,await this.read(job,table.pair.target)),stale);
    }
    const plans=selected.map(s=>s.table);
    for(const t of plans)if(t.mode==='create' && t.cycle?.[0]===t.pair.target.table){
      check();
      await probeCycle(groupOf(t,plans),this.cycle(t.pair.target),job.controller.signal);
    }
    check();
    const results=new Map<DeploymentStep,DeploymentResult>();
    const included=new Set(selected.flatMap(s=>s.steps));
    for (const {table,step} of deploymentSteps(plans)) if(included.has(step))results.set(step,{
      targetTable:table.pair.target.table,kind:step.kind,name:step.name,status:'not-run',...references(table),
    });
    const atomic=batch.engine!=='mysql';
    const created=new Map<string,CreateParent>();
    for (const {table,steps} of selected) {
      const {source,target}=table.pair;
      const provisional:DeploymentResult[]=[];
      let current:DeploymentResult|undefined,submitted=false,readyToCommit=false;
      try {
        check();
        if (table.mode==='create') {
          if(table.cycle){
            if(table.cycle[0]!==target.table)continue;
            const group=groupOf(table,plans);
            for(const member of group) {
              const updated=await this.missing(job,batch.engine,member.pair,batch.mapping,check);
              insist(sameCreatePlan(member,updated),stale);
            }
            const parents:CreateParent[]=[];
            for(const name of cycleParents(group)){
              const proof=existing.has(name)?await recheck(name):created.get(name);
              insist(proof,stale);
              parents.push(proof);
            }
            const rows=deploymentSteps(group).map(({step})=>results.get(step)!);
            check();
            if(!await executeCycle(batch.engine,group,this.cycle(target),job.controller.signal,parents,rows,created))break;
            continue;
          }
          insist(sameCreatePlan(table,await this.missing(job,batch.engine,table.pair,batch.mapping,check)),stale);
          check();
          const parents:CreateParent[]=[];
          for(const name of externalParents(table)){
            const proof=existing.has(name)?await recheck(name):created.get(name);
            insist(proof,stale);
            parents.push(proof);
          }
          check();
          const row=results.get(steps[0])!;
          row.status='unknown';
          const proof=await executeCreate(table,this.creator(target),job.controller.signal,parents);
          insist(![...created.values()].some(p=>p.identity===proof.identity),stale);
          created.set(proof.table,proof);
          row.status='applied';
          continue;
        }
        insist(unchanged(table.source,await this.read(job,source)),stale);
        await this.borrow(job,target,true,async session=>{
          let previous=table.target;
          for (const step of table.steps.filter(op=>steps.includes(op))) {
            check();
            const before=await inspectTable(session,target);
            insist(unchanged(previous,before),stale);
            insist(session.statement(structuredClone(step.operation))===step.sql);
            check();
            current=results.get(step)!;
            submitted=true;
            await session.execute(structuredClone(step.operation));
            const after=await inspectTable(session,target);
            insist(verified(before,after,step.operation));
            if (atomic) provisional.push(current);
            else current.status='applied';
            previous=after;
            current=undefined;
            submitted=false;
            check();
          }
          readyToCommit=true;
        });
        for (const r of provisional) r.status='applied';
      } catch {
        // A driver error after work returned may mean acknowledgement of COMMIT / file rename was lost.
        for (const r of provisional) r.status=readyToCommit?'unknown':'rolled-back';
        if (current) current.status=!atomic && submitted?'unknown':'failed';
        break;
      }
    }
    const steps=[...results.values()];
    const message=steps.some(r=>r.status==='unknown') ? '有步骤结果未知，请先核对目标表，勿重复执行。' :
      steps.every(r=>r.status==='applied') ? '所选步骤已执行并逐项回读。' :
      job.cancelled ? '任务已停止。请核对已提交的步骤。' : '部署未完成，已停止后续步骤。请核对目标结构后重新预览。';
    const completedAt=new Date().toISOString();
    const json=JSON.stringify({engine:batch.engine,completedAt,steps,message},null,2);
    const receipt:Receipt={json};
    const {source,target}=plans[0].pair;
    if(source.connectionId!==target.connectionId && steps.every(s=>s.status==='applied') &&
        plans.every((p):p is CreatePlan=>p.mode==='create')){
      try {
        receipt.transfer=await captureCreated(batch.engine,plans,created,t=>this.creator(t),batch.connected,
          job.controller.signal,()=>{job.check();batch.connected();});
      } catch {
        // A post-commit read failure cannot undo or obscure the DDL receipt.
        // Do not issue a handoff when the new objects cannot be re-identified.
      }
    }
    const {token:reportToken}=this.reports.issue(job.owner,job.epoch,receipt);
    return {kind:'report',report:{completedAt,reportToken,steps,message,transferReady:!!receipt.transfer}};
  }
}
