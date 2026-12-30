import type {WebContents} from 'electron';
import type {SqlCatalogItem,SqlCatalogRequest,SqlCatalogResult} from '@host/sdk/adapter';
import type {CatalogRequest,CatalogResult,ReferenceRequest} from '@host/src/shared/types/catalog';
import {readReferences} from './viewReferences';
import {readRoutines} from '@host/src/main/plugins/routineInput';
import type {ConnectionRegistry} from '@host/src/main/drivers/registry';

type Registry=Pick<ConnectionRegistry,'getSession'|'getSqlAdapter'>;
type SearchContext={owner:WebContents;connectionId:string;epoch:number;cancel:()=>void;
  signal:AbortSignal;released:Promise<void>};
class Invalid extends Error {}
function verify(valid:unknown,message='在线查找参数无效。'):asserts valid {
  if (!valid) throw new Invalid(message);
}
function only(input:object,fields:string[]) {
  verify(input && typeof input==='object' && !Array.isArray(input) &&
    Object.keys(input).every(field=>fields.includes(field)));
}
// Catalog labels are displayed verbatim. Reject ambiguous control/direction characters,
// but preserve spaces, periods, wildcard characters and quotes in actual identifiers.
const label=(s:unknown):s is string=>typeof s==='string' && s.length>0 && s.length<=512 &&
  !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(s);

function validate(request:SqlCatalogRequest|ReferenceRequest,pg:boolean,fixed?:string) {
  if (request.action==='databases') return only(request,['action']);
  verify(label(request.database) && (!fixed || request.database===fixed),'请选择当前连接允许访问的数据库。');
  if (request.action==='schemas') return only(request,['action','database']);
  verify(request.schema===undefined || (pg && label(request.schema)));
  const base=['action','database','schema','type'];
  const kind=request.type==='table'||request.type==='view';
  if (request.action==='resolve' || request.action==='references') {
    if (request.action==='references') {
      verify(typeof request.includeSource==='boolean' && (!request.includeSource || request.type==='view'));
      base.push('includeSource');
    }
    only(request,[...base,'name']);
    verify(kind && label(request.name) && (!pg || label(request.schema)));
    return;
  }
  verify(request.action==='search');
  only(request,[...base,'field','query','offset','limit']);
  verify((kind || request.type==='any') && (request.field==='name' || request.field==='column') &&
    (request.query==='' || label(request.query)) && request.query.length<=128 &&
    (request.field==='name' || request.query.trim().length>0) &&
    Number.isSafeInteger(request.limit) && request.limit>=1 && request.limit<=100 &&
    Number.isSafeInteger(request.offset) && request.offset>=0 && request.offset<=1_000_000);
}

function checkedResult(req:SqlCatalogRequest,raw:SqlCatalogResult,pg:boolean,fixed?:string):SqlCatalogResult {
  const invalid='目录返回不完整或对象范围不一致，请重新查找。';
  if (req.action==='databases' || req.action==='schemas') {
    verify(raw.kind==='names' && Array.isArray(raw.names) && raw.names.length<=10_000 &&
      raw.names.every(label) && new Set(raw.names).size===raw.names.length &&
      (req.action==='schemas' ? pg || !raw.names.length : !fixed || raw.names.every(n=>n===fixed)),invalid);
    return {kind:'names',names:[...raw.names]};
  }
  const resolve=req.action==='resolve';
  const columns=!resolve && req.field==='column';
  verify(raw.kind==='objects' && Array.isArray(raw.items) && typeof raw.hasMore==='boolean',invalid);
  if (resolve) verify(raw.items.length===1 && !raw.hasMore,'对象已变化、不可见或名称有冲突，请重新查找。');
  else verify(raw.items.length<=req.limit && (!raw.hasMore || raw.items.length===req.limit),invalid);
  const unique=new Set<string>();
  const items:SqlCatalogItem[]=[];
  for (const row of raw.items) {
    verify(row && row.database===req.database && label(row.name) &&
      (pg?label(row.schema):row.schema===undefined) && (!req.schema || row.schema===req.schema) &&
      (row.type==='table'||row.type==='view') && (req.type==='any'||req.type===row.type) &&
      (columns?label(row.column):row.column===undefined) && (!resolve || row.name===req.name),invalid);
    const id=JSON.stringify([row.schema,row.name,row.column]);
    verify(!unique.has(id),invalid);
    unique.add(id);
    // Project only the catalog fields, never arbitrary connector diagnostics or row values.
    items.push({database:row.database,name:row.name,type:row.type,...(pg && {schema:row.schema}),
      ...(columns && {column:row.column})});
  }
  return {kind:'objects',items,hasMore:raw.hasMore};
}

export class CatalogSearch {
  private readonly requests=new Map<string,SearchContext>();
  constructor(private readonly registry:Registry) {}
  async run(owner:WebContents,input:CatalogRequest,epoch:number,guard:()=>void):Promise<CatalogResult> {
    try {
      guard();
      const {connectionId,requestId,...req}=structuredClone(input);
      verify(label(connectionId) && label(requestId) && requestId.length<=128 && !owner.isDestroyed());
      if (req.action==='cancel') {
        only(req,['action']);
        const job=this.requests.get(requestId);
        verify(job && job.owner===owner && job.connectionId===connectionId && job.epoch===epoch,'查找任务已结束。');
        job.cancel();
        await job.released;
        return {kind:'canceled'};
      }
      verify(!this.requests.has(requestId) && this.requests.size<8,'已有查找请求正在处理，请稍后重试。');
      const session=this.registry.getSession(connectionId);
      const {type,database}=session.config;
      const pg=type==='postgresql';
      const fixed=type==='sqlite'?undefined:database;
      if(req.action==='routines') {
        only(req,['action','database','query','limit','offset']);
        verify(label(req.database) && (!database || database===req.database) &&
          (req.query==='' || label(req.query)) && req.query.length<=128 &&
          Number.isSafeInteger(req.limit) && req.limit>=1 && req.limit<=100 &&
          Number.isSafeInteger(req.offset) && req.offset>=0 && req.offset<=1_000_000);
      } else validate(req,pg,fixed);
      const adapter=this.registry.getSqlAdapter(connectionId);
      verify(pg || type==='mysql' || type==='sqlite' ||
        ((req.action==='routines' || req.action==='databases') && typeof adapter.capabilities?.['sql.routines']==='function'),
        '此连接暂不支持在线查找。');
      const search=adapter.capabilities?.['sql.catalog-search'];
      verify(typeof search==='function','连接器缺少在线查找能力，请更新连接器后重连。');
      const controller=new AbortController();
      const cancel=()=>controller.abort();
      const {signal}=controller;
      // SQLite owns one exclusive handle. Never race a replacement lookup against
      // the canceled statement's finally block. A non-responsive driver remains bounded.
      const draining=[...this.requests.values()].filter(j=>j.connectionId===connectionId && j.signal.aborted);
      let released!:()=>void;
      const done=new Promise<void>(resolve=>{released=resolve;});
      let timedOut=false;
      let timeout!:()=>void;
      const ended=new Promise<never>((_,reject)=>{timeout=()=>reject(new Error('timeout'));});
      const timer=setTimeout(()=>{timedOut=true;cancel();timeout();},30_000);
      timer.unref();
      let grace:NodeJS.Timeout|undefined;
      signal.addEventListener('abort',()=>{grace=setTimeout(timeout,1000);},{once:true});
      this.requests.set(requestId,{owner,connectionId,epoch,cancel,signal,released:done});
      owner.once('destroyed',cancel);
      owner.once('did-navigate',cancel);
      owner.once('render-process-gone',cancel);
      try {
        if (draining.length) {
          await Promise.race([Promise.all(draining.map(j=>j.released)),ended]);
          signal.throwIfAborted();
          guard();
          verify(session===this.registry.getSession(connectionId),'连接已更换，请重新查找。');
        }
        if(req.action==='routines') {
          const result=await Promise.race([readRoutines(adapter,req,signal),ended]);
          signal.throwIfAborted();
          guard();
          verify(!owner.isDestroyed() && session===this.registry.getSession(connectionId) &&
            adapter===this.registry.getSqlAdapter(connectionId),'连接已更换，请重新查找。');
          return result;
        }
        const lookup:SqlCatalogRequest=req.action==='references'?
          {action:'resolve',database:req.database,schema:req.schema,name:req.name,type:req.type}:req;
        const result=await Promise.race([search(structuredClone(lookup),signal),ended]);
        signal.throwIfAborted();
        guard();
        verify(!owner.isDestroyed() && session===this.registry.getSession(connectionId),'连接已更换，请重新查找。');
        const checked=checkedResult(lookup,result,pg,fixed);
        if(req.action!=='references')return checked;
        verify(type==='postgresql' || type==='mysql' || type==='sqlite');
        const execute=adapter.capabilities?.['sql.bound-query'];
        verify(typeof execute==='function','连接器无法核对视图依赖，请更新后重连。');
        const current=()=>{
          signal.throwIfAborted();
          guard();
          verify(!owner.isDestroyed() && session===this.registry.getSession(connectionId) &&
            adapter===this.registry.getSqlAdapter(connectionId),'连接已更换，请重新查找。');
        };
        const links=await Promise.race([readReferences(type,req,(...args)=>{
          current();
          return execute(...args);
        },signal),ended]);
        current();
        return links;
      } catch(error) {
        if (timedOut) return {kind:'error',message:'在线查找超时，请缩小搜索范围后重试。'};
        if (signal.aborted) return {kind:'canceled'};
        // Connector errors may contain hostnames, identifiers or login details.
        throw error;
      } finally {
        clearTimeout(timer);
        clearTimeout(grace);
        owner.removeListener('destroyed',cancel);
        owner.removeListener('did-navigate',cancel);
        owner.removeListener('render-process-gone',cancel);
        this.requests.delete(requestId);
        released();
      }
    } catch(error) {
      return {kind:'error',message:error instanceof Invalid?error.message:
        '无法读取在线目录，请核对连接、数据库和当前账号权限后重试。'};
    }
  }
}
