import { assertReadOnlySql } from '@host/sdk/readOnlySql';
import type { DmlPreview, DmlPreviewRequest } from '@host/src/shared/types/dmlPreview';
import type { HistoryEntry } from '@host/src/shared/types/workspace';
import { qualifyTable, quoteIdent } from '@host/src/shared/utils/sqlUtils';
import type { ConnectionRegistry } from '@host/src/main/drivers/registry';
import { parseDml } from '@host/src/main/ipc/dmlStatement';
import { calculateColumn } from '@host/src/main/ipc/dmlCalculation';
import { sqliteDmlTarget, verifySqliteDmlTable } from './sqliteDmlTarget';
import { bindParameters, type ParameterType } from '@host/src/shared/utils/sqlParameters';
import { isProduction } from '@host/src/shared/utils/production';

interface Guard {
  check:()=>void;
  approve:(target:string,kind:DmlPreview['kind'])=>Promise<boolean>;
  audit:(event:Omit<HistoryEntry,'id'|'executedAt'>)=>void;
}

const cancelled='已取消影响预览。';
const failed='只读影响查询失败，请核对列类型、权限和窗口函数支持。';

function trimValue(value:unknown):string|null {
  if (value===null) return null;
  if (typeof value!=='string') throw Error(failed);
  const chars=Array.from(value);
  return chars.length>512 ? chars.slice(0,512).join('')+'…' : value;
}

function inputCell({type,display}:{type:ParameterType;display:string|null}) {
  if (display===null) return {type,value:null,truncated:false};
  const chars=Array.from(display);
  return {type,value:chars.slice(0,512).join(''),truncated:chars.length>512};
}

/** Only metadata and generated reads reach the adapter. INSERT values never leave the host for evaluation. */
export async function previewDml(registry:ConnectionRegistry, req:DmlPreviewRequest, guard:Guard, signal?:AbortSignal):Promise<DmlPreview> {
  if (!req || typeof req.connectionId!=='string' || typeof req.requestId!=='string' || !req.requestId ||
      Object.keys(req).some(k=>!['connectionId','requestId','database','sql','params'].includes(k))) throw Error('预览参数不完整。');
  const {connectionId}=req;
  const {config}=registry.getSession(connectionId);
  const dialect=config.type;
  if (dialect!=='mysql' && dialect!=='postgresql' && dialect!=='sqlite') throw Error('当前连接器不支持单表影响预览。');
  const adapter=registry.getSqlAdapter(connectionId);
  const parsed=parseDml(req,dialect,'preview');
  const {kind,table,schema}=parsed;
  const abort=signal??new AbortController().signal;
  const start=Date.now();
  const validate=()=>{
    guard.check();
    if (abort.aborted || registry.getSqlAdapter(connectionId)!==adapter) throw Error(cancelled);
  };
  validate();
  const database=dialect==='sqlite' ? await sqliteDmlTarget(adapter,req.database,abort) : req.database;
  validate();
  const production=isProduction(config,database) || (dialect==='sqlite' && isProduction(config,'main'));
  const target=dialect==='sqlite' ? database+' / main.'+table : [database,schema,table].filter(Boolean).join('.');
  if (production && !await guard.approve(config.name+' / '+target,kind)) throw Error(cancelled);
  validate();
  const verifyTarget=async()=>{
    validate();
    if (dialect==='sqlite') await verifySqliteDmlTable(adapter,database,table,abort);
    validate();
  };
  let status:HistoryEntry['status']='error';
  let matched:number|undefined;
  try {
    await verifyTarget();
    const structure=await adapter.getTableStructure(database,table,schema)
      .catch(()=>{throw Error('无法读取目标表结构。');});
    validate();
    const meta=new Map(structure.columns.map(c=>[c.name,c]));
    if (structure.database!==database || structure.table!==table || structure.schema!==schema ||
        !meta.size || meta.size!==structure.columns.length) throw Error('无法核对目标表结构。');
    if (parsed.kind==='INSERT') {
      const columns=parsed.names.map(name=>{
        const column=meta.get(name);
        if (!column) throw Error('请核对表名、列名和大小写。');
        return {name,primaryKey:column.primaryKey};
      });
      await verifyTarget();
      const rows=parsed.rows.slice(0,20).map(row=>row.map(inputCell));
      status='success';
      return {kind:'INSERT',target,production,readOnly:!!config.readOnly,columns,rows,
        proposedRows:parsed.rows.length,omittedColumns:meta.size-columns.length};
    }
    const {conditions,assignments}=parsed;
    const pk=structure.columns.filter(c=>c.primaryKey).map(c=>c.name);
    const names=[...new Set([...pk,...assignments.keys(),...conditions.map(c=>c.name)])];
    if (names.some(n=>!meta.has(n))) throw Error('请核对表名、列名和大小写。');
    if (names.length>24) throw Error('预览最多同时核对 24 列。');
    if (kind==='DELETE') {
      for (const col of structure.columns) {
        if (names.length>=24) break;
        if (!names.includes(col.name)) names.push(col.name);
      }
    }
    const q=(n:string)=>quoteIdent(n,dialect);
    const evaluators=names.map(name=>{
      const assignment=assignments.get(name);
      if(!assignment)return undefined;
      return 'calculation' in assignment
        ? {computed:true,evaluate:calculateColumn(dialect,meta.get(name)!.type,assignment.calculation)}
        : {computed:false,evaluate:()=>trimValue(assignment.display)};
    });
    const columns:DmlPreview['columns']=names.map((name,i)=>({
      name,primaryKey:pk.includes(name),...(evaluators[i] && {proposed:[],computed:evaluators[i]!.computed}),
    }));
    const projections=columns.map(({name},idx)=>{
      const type=meta.get(name)!.type;
      const col=q(name);
      const plain='SUBSTR(CAST('+col+' AS '+(dialect==='mysql'?'CHAR':'TEXT')+'), 1, 513)';
      const projected=dialect==='sqlite' && evaluators[idx]?.computed ?
        "CASE WHEN typeof("+col+") NOT IN ('integer','null') THEN '[unsupported]' ELSE "+plain+' END'
        : dialect==='sqlite' ? "CASE WHEN typeof("+col+") = 'blob' THEN '[binary]' ELSE "+plain+' END'
        : /\b(?:blob|longblob|mediumblob|tinyblob|binary|varbinary|bytea)\b/i.test(type)
          ? "CASE WHEN "+col+" IS NULL THEN NULL ELSE '[binary]' END" : plain;
      return projected+' AS cb_'+idx;
    });
    const where=conditions.map(c=>q(c.name)+' '+c.operator+' '+c.literal).join(' AND ');
    const query='SELECT COUNT(*) OVER() AS cb_total, '+ projections.join(', ') +
      ' FROM '+(dialect==='sqlite'?'main.'+q(table):qualifyTable(table,dialect,database,schema)) +
      (where ? ' WHERE '+where : '') +
      (pk.length ? ' ORDER BY '+pk.map(q).join(', ') : '')+' LIMIT 20';
    const predicates=req.params.filter(p=>conditions.some(c=>c.literal===':'+p.name));
    const bound=predicates.length?bindParameters(query,dialect,predicates):undefined;
    const execute=adapter.capabilities?.['sql.bound-query'];
    if(bound && typeof execute!=='function') throw Error('请安装支持原生参数绑定的连接器后再预览。');
    assertReadOnlySql(bound?.sql??query,dialect);
    validate();
    const response=await (bound?execute!(bound.sql,bound.values,database,signal):adapter.executeQuery(query,database,signal))
      .catch(()=>{throw Error(signal?.aborted ? cancelled : failed);});
    await verifyTarget();
    const result=response.results[0];
    if (response.hasError || response.results.length!==1 || result.error || result.cancelled ||
        result.rows.length>20 || result.columns.length!==columns.length+1) throw Error(failed);
    const total=result.rows.length ? Number(result.rows[0].cb_total) : 0;
    if (!Number.isSafeInteger(total) || total<0 || result.rows.length!==Math.min(total,20)) throw Error(failed);
    const rows=result.rows.map(r=>{
      if (Number(r.cb_total)!==total) throw Error(failed);
      return names.map((_,i)=>{
        const old=trimValue(r['cb_'+i]);
        if(evaluators[i])columns[i].proposed!.push(evaluators[i]!.evaluate(old));
        return old;
      });
    });
    status='success';
    matched=total;
    return {kind:parsed.kind,target,production,readOnly:!!config.readOnly,unfiltered:!where,matched,rows,columns,
      omittedColumns:structure.columns.length-columns.length};
  } finally {
    guard.check();
    guard.audit({
      connectionId,connectionName:config.name,dbType:dialect,database,
      statement:'-- 只读影响预览 · '+(production?'生产环境 · ':'')+kind+' · '+target+
        (parsed.kind==='INSERT'?' · 拟新增 '+parsed.rows.length+' 行':''),
      ...(matched!==undefined && {rowCount:matched}),durationMs:Date.now()-start,status:abort.aborted?'cancelled':status,
    });
  }
}
