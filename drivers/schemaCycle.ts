import {isDeepStrictEqual} from 'node:util';
import {qualifyTable,quoteIdent} from '../sdk/driver';
import {createRequest,createStatements,validateParent,type CreateDefinition,type CreateParent} from './schemaCreate';

export type CycleMember={table:string;definition:CreateDefinition;expected:string;sql:string;indexSql:string[];alterSql:string|null};
export type CycleRequest={database:string;schema?:string;members:CycleMember[]} &
  ({action:'probe'}|{action:'create';parents:CreateParent[]});
export type CycleResult={kind:'ready'}|
  {kind:'created';tables:{table:string;identity:string;definition:CreateDefinition;rows:0}[]}|
  {kind:'partial';statuses:('applied'|'unknown'|'not-run'|'failed'|'rolled-back')[]};
export type SqlSchemaCycle=(input:CycleRequest,signal:AbortSignal)=>Promise<CycleResult>;

export function rolledBackCycle(steps:number,complete:number):CycleResult {
  return {kind:'partial',statuses:Array.from({length:steps},(_,i)=>
    i<complete?'rolled-back':i===complete?'failed':'not-run')};
}

type Engine='mysql'|'postgresql'|'sqlite';
type Target={database:string;schema?:string;table:string};
function valid(ok:unknown):asserts ok {
  if(!ok)throw Error('请核对循环外键表组、建表步骤和依赖。');
}
function shape(obj:object,keys:string[]) {
  valid(obj && typeof obj==='object' && !Array.isArray(obj) && Object.keys(obj).length===keys.length &&
    keys.every(k=>Object.hasOwn(obj,k)));
}
function array(list:unknown[],size:number) {
  valid(Array.isArray(list) && list.length===size && Object.keys(list).length===size &&
    Array.from(list).every((_,i)=>Object.hasOwn(list,i)));
}
const digest=(s:unknown)=>typeof s==='string' && /^[a-f0-9]{64}$/.test(s);

export function cycleStatements(engine:Engine,target:Target,definition:CreateDefinition,group:ReadonlySet<string>) {
  // Validate every clause in the complete definition before separating internal edges.
  const full=createStatements(engine,target,definition);
  if(engine==='sqlite')return {...full,alterSql:null};
  const deferred=(fk:CreateDefinition['foreignKeys'][number])=>fk.table!==target.table && group.has(fk.table);
  const base=createStatements(engine,target,{...definition,foreignKeys:definition.foreignKeys.filter(fk=>!deferred(fk))});
  const qualify=(table:string)=>qualifyTable(table,engine,target.database,target.schema);
  const columns=(names:string[])=>' ('+names.map(n=>quoteIdent(n,engine)).join(', ')+')';
  const additions=definition.foreignKeys.filter(deferred).map(fk=>
    'ADD CONSTRAINT '+quoteIdent(fk.name!,engine)+' FOREIGN KEY'+columns(fk.columns)+' REFERENCES '+
    qualify(fk.table)+columns(fk.references)+' ON DELETE '+fk.onDelete+' ON UPDATE '+fk.onUpdate);
  if(!additions.length)throw Error('缺少组内外键。');
  return {...base,alterSql:'ALTER TABLE '+qualify(target.table)+' '+additions.join(', ')};
}

export function cycleRequest(engine:Engine,input:CycleRequest,readOnly:boolean):CycleRequest {
  const req=structuredClone(input);
  const {database,schema,members,action}=req;
  valid(!readOnly && (action==='probe'||action==='create'));
  shape(req,['database','action','members',...(Object.hasOwn(req,'schema')?['schema']:[]),...(action==='create'?['parents']:[])]);
  valid(members.length>=2 && members.length<=8);
  array(members,members.length);
  const names=new Set(members.map(t=>t.table)),fold=(name:string)=>engine==='postgresql'?name:name.toLowerCase();
  const reserved=new Set<string>();
  const reserve=(name:string)=>{valid(!reserved.has(fold(name)));reserved.add(fold(name));};
  const external=new Set<string>();
  const proofs=new Set<string>();
  valid(new Set([...names].map(fold)).size===members.length);
  for(const member of members) {
    shape(member,['table','definition','expected','sql','indexSql','alterSql']);
    const {table,definition,expected}=member;
    valid(digest(expected) && !proofs.has(expected));
    proofs.add(expected);
    const target={database,schema,table};
    createRequest(engine,{action:'probe',...target,definition},readOnly);
    const actual=cycleStatements(engine,target,definition,names);
    valid(member.sql===actual.sql && isDeepStrictEqual(member.indexSql,actual.indexSql) && member.alterSql===actual.alterSql);
    if(engine==='mysql'){
      for(const fk of definition.foreignKeys)reserve(fk.name!);
    } else {
      reserve(table);
      for(const ix of definition.indexes)reserve(ix.name);
      if(engine==='postgresql'){
        if(definition.primaryKey.length)reserve(table+'_pkey');
        for(const u of definition.uniqueConstraints)reserve(u.name!);
      }
    }
    for(const fk of definition.foreignKeys) {
      const parent=members.find(t=>t.table===fk.table);
      if(parent)validateParent(engine,definition,fk,parent.definition);
      else external.add(fk.table);
    }
  }
  valid(names.size+external.size<=8 && new Set([...names,...external].map(fold)).size===names.size+external.size);
  for(const start of members) {
    const seen=new Set([start.table]);
    for(const name of seen)for(const fk of members.find(t=>t.table===name)!.definition.foreignKeys)
      if(names.has(fk.table))seen.add(fk.table);
    valid(seen.size===members.length);
  }
  if(req.action==='create') {
    array(req.parents,external.size);
    for(const [index,table] of [...external].entries()){
      const p=req.parents[index];
      valid(p && p.table===table && (p.kind==='existing'||p.kind==='created') && digest(p.identity));
      shape(p,['table','definition','identity','kind',...(p.kind==='existing'?['revision']:[])]);
      if(p.kind==='existing')valid(digest(p.revision));
      createStatements(engine,{database,schema,table},p.definition);
      for(const m of members)for(const fk of m.definition.foreignKeys)
        if(fk.table===table)validateParent(engine,m.definition,fk,p.definition);
    }
  }
  return req;
}
