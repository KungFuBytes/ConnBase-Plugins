import type { DDLChangeRequest } from '@host/src/shared/types/database';
import type { ConnectionRegistry } from '@host/src/main/drivers/registry';
import type { WebContents } from 'electron';
import { isDeepStrictEqual as equal } from 'node:util';
import { createHash } from 'node:crypto';
import { buildDDLStatements } from '@host/src/shared/utils/sqlUtils';
import { isProduction } from '@host/src/shared/utils/production';
import type { WriteTarget } from '@host/src/main/ipc/production';
import { WindowTickets } from '@host/src/main/ipc/windowTickets';

type Registry = Pick<ConnectionRegistry, 'getSession' | 'getSqlAdapter'>;

/** Validate the entire change set. A partial preview is unsafe even when other clauses are valid. */
export async function prepareDdl(registry: Registry, req: DDLChangeRequest) {
  const adapter = registry.getSqlAdapter(req.connectionId);
  const type = registry.getSession(req.connectionId).config.type;
  if (!req.table.trim()) throw Error('请先填写表名。');
  const active = req.columns.filter(c => c.status !== 'deleted');
  if ((req.isNewTable && !active.length) || active.some(c => !c.name.trim() || !c.type.trim())) {
    throw Error('每列都需要有效的名称和类型。');
  }
  const names = new Set(active.map(c => c.name));
  if (names.size !== active.length) throw Error('列名重复。');
  for (const index of req.indexes ?? []) {
    if (index.status === 'added' && (!index.name.trim() || !index.columns.length ||
        index.columns.some(k => !names.has(k)))) throw Error('请填写索引名称，并选择有效的列。');
  }
  if (!req.isNewTable && type === 'sqlite' && req.columns.some(c => c.status === 'modified')) {
    const {columns} = await adapter.getTableStructure(req.database, req.table, req.schema);
    if (adapter !== registry.getSqlAdapter(req.connectionId)) throw Error('连接已更换，请重新加载表结构。');
    for (const c of req.columns.filter(c => c.status === 'modified')) {
      const old = columns.find(x => x.name === (c.originalName || c.name));
      if (!old || old.name === c.name || old.type !== c.type || old.primaryKey !== c.primaryKey ||
          old.defaultValue !== c.defaultValue || old.nullable !== c.nullable ||
          !!old.autoIncrement !== !!c.autoIncrement || (old.comment ?? '') !== (c.comment ?? '')) {
        throw Error('SQLite 修改现有列只支持重命名。其他定义变更需要重建表，尚未执行任何操作。');
      }
    }
  }
  const statements = adapter.previewDDL(req);
  if (!statements.length || statements.some(s => !s.trim())) throw Error('没有可执行的结构变更，请检查设计内容。');
  if ((type==='sqlite' || type==='postgresql') && !equal(statements,buildDDLStatements({...req,dialect:type}))) {
    throw Error('连接器返回的语句与目标范围不符，请更新连接器后重新预览。');
  }
  return {adapter, statements};
}

export async function applyVerifiedDdl(registry: Registry, req: DDLChangeRequest,
    approval?:{statements:string[];check:()=>void}) {
  if (registry.getSession(req.connectionId).config.readOnly) throw Error('只读连接不允许修改表结构。');
  const { adapter, statements } = await prepareDdl(registry, req);
  if (approval && !equal(approval.statements,statements)) throw Error('预览语句已变化，请重新预览。');
  approval?.check();
  if (adapter !== registry.getSqlAdapter(req.connectionId)) throw Error('连接已更换，请重新预览。');
  const result = await adapter.applyDDL(req);
  if (!result.success) return result;
  if (!result.statements.length) throw Error('连接器未返回实际执行的语句，请核实表结构。');
  // Never retry a DDL automatically. Several servers implicitly commit before ALTER.
  try {
    if (!equal(statements,result.statements)) throw Error('语句与预览不符');
    const structure = await adapter.getTableStructure(req.database,req.table,req.schema);
    const columns = new Map(structure.columns.map(c=>[c.name,c]));
    const expected = new Set(req.columns.filter(c=>c.status!=='deleted').map(c=>c.name));
    const sqlite = registry.getSession(req.connectionId).config.type==='sqlite';
    for (const col of req.columns) {
      const old = col.originalName || col.name;
      if ((col.status==='deleted' || col.status==='modified') && !expected.has(old) && columns.has(old)) {
        throw Error('原列仍存在');
      }
      if (col.status==='deleted') continue;
      const now = columns.get(col.name);
      if (!now) throw Error('缺少列');
      if (sqlite && (col.status==='modified' || col.status==='added') &&
          (now.type.trim().toUpperCase() !== col.type.trim().toUpperCase() || !!now.primaryKey !== !!col.primaryKey)) {
        throw Error('列定义不一致');
      }
    }
    for (const idx of req.indexes ?? []) {
      const found = structure.indexes.find(i=>i.name===idx.name);
      if ((idx.status==='added' && (!found || found.unique!==idx.unique || !equal(idx.columns,found.columns))) ||
          (idx.status==='deleted' && found && !req.indexes?.some(i=>i.name===idx.name && i.status==='added'))) {
        throw Error('索引定义不一致');
      }
    }
    if (adapter !== registry.getSqlAdapter(req.connectionId)) throw Error('连接已更换');
    return result;
  } catch {
    return {success:false,statements:result.statements,error:'已发送 DDL，回读未能确认预期结构。请刷新并核对实际结果，勿重复提交。'};
  }
}

type Draft={
  req:DDLChangeRequest;session:ReturnType<Registry['getSession']>;production:boolean;
  statements:string[];baseline:string;
};

async function fingerprint(registry:Registry,req:DDLChangeRequest) {
  // CREATE TABLE has no IF NOT EXISTS. A concurrent creator must cause a failure.
  if (req.isNewTable) return 'new';
  const current=await registry.getSqlAdapter(req.connectionId).getTableStructure(req.database,req.table,req.schema);
  if (current.database!==req.database || current.table!==req.table || !current.columns.length ||
      (req.schema!==undefined && req.schema!==current.schema)) throw Error('无法确认目标表，请重新加载。');
  return createHash('sha256').update(JSON.stringify(current)).digest('hex');
}

export class DesignerPreviews {
  private readonly tickets=new WindowTickets<Draft>();
  constructor(private readonly registry:Registry,private readonly review:(id:string,target:WriteTarget)=>Promise<boolean>) {}

  async preview(owner:WebContents,epoch:number,input:DDLChangeRequest,check:()=>void) {
    check();
    const req=structuredClone(input);
    const session=this.registry.getSession(req.connectionId);
    const production=isProduction(session.config,req.database);
    const baseline=await fingerprint(this.registry,req);
    const {statements}=await prepareDdl(this.registry,req);
    check();
    if (session!==this.registry.getSession(req.connectionId)) throw Error('连接已更换，请重新预览。');
    const {token}=this.tickets.issue(owner,epoch,{req,session,production,baseline,statements:[...statements]});
    return {token,statements};
  }

  async apply(owner:WebContents,epoch:number,token:string,guard:()=>void) {
    const {req,session,production,baseline,statements}=this.tickets.read(owner,epoch,token,true);
    const check=()=>{
      guard();
      if (session!==this.registry.getSession(req.connectionId) || session.config.readOnly ||
          production!==isProduction(session.config,req.database)) throw Error('连接或权限已变更，请重新预览。');
    };
    check();
    const approved=await this.review(req.connectionId,{database:req.database,
      table:[req.schema,req.table].filter(Boolean).join('.'),action:'修改表结构'});
    check();
    if (production && !approved) throw Error('生产环境操作未确认。');
    if (baseline!==await fingerprint(this.registry,req)) throw Error('目标结构已变化，请重新加载并预览。');
    check();
    return applyVerifiedDdl(this.registry,req,{statements,check});
  }
}
