import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import type {CreateParent,CycleResult,SqlSchemaCycle} from '@host/sdk/adapter';
import type {DeploymentPlan,DeploymentResult} from '@host/src/shared/types/schemaDeployment';
import {CreateRefused,cycleStatements,externalParents,type CreatePlan} from './schemaCreate';

type Engine=DeploymentPlan['engine'];
const missing='目标连接器不支持成组创建循环外键，请更新目标连接器。';
const invalid='循环外键建表结果不完整，请核对全部目标。';
function requireProof(value:unknown):asserts value {
  if(!value)throw Error(invalid);
}

export function prepareCycle(engine:Engine,group:CreatePlan[]) {
  const names=group.map(t=>t.pair.target.table);
  const groupNames=new Set(names);
  const dependsOn=group.map(t=>t.steps[0].id);
  for(const t of group){
    const {table}=t.pair.target;
    const {sql,indexSql,alterSql}=cycleStatements(engine,t.pair.target,t.definition,groupNames);
    t.cycle=names;
    t.member={table,definition:t.definition,expected:t.target.identity,sql,indexSql,alterSql};
    t.steps[0].sql=[sql,...indexSql].join(';\n');
    if(alterSql)t.steps=[t.steps[0],{kind:'foreign-keys',id:randomUUID(),name:table,sql:alterSql,dependsOn}];
  }
}

function scope(group:CreatePlan[]) {
  const {database,schema}=group[0].pair.target;
  return {database,schema,members:group.map(t=>structuredClone(t.member!))};
}
export async function probeCycle(group:CreatePlan[],fn:SqlSchemaCycle|undefined,signal:AbortSignal) {
  if(typeof fn!=='function')throw new CreateRefused(missing);
  try {
    const result=await fn({...scope(group),action:'probe'},signal);
    requireProof(isDeepStrictEqual(result,{kind:'ready'}));
  } catch {
    signal.throwIfAborted();
    throw new CreateRefused('无法确认循环外键表组可创建。请核实目标缺表、约束和索引重名、建表与补加外键的权限。');
  }
}

export function cycleParents(group:CreatePlan[]) {
  const names=new Set(group.map(t=>t.pair.target.table));
  return [...new Set(group.flatMap(externalParents).filter(name=>!names.has(name)))];
}

// A plugin must never be able to attest only an ALTER, swap table receipts or
// label unexecuted operations as committed. Validate the full vector first.
function partial(engine:Engine,statuses:Extract<CycleResult,{kind:'partial'}>['statuses'],size:number) {
  requireProof(Array.isArray(statuses) && statuses.length===size && Object.keys(statuses).length===size);
  const completed=engine==='mysql'?'applied':'rolled-back';
  let index=0;
  while(statuses[index]===completed)index++;
  if(index===size)requireProof(engine!=='mysql');
  else {
    requireProof(statuses[index]==='failed'||(engine==='mysql'&&statuses[index]==='unknown'));
    for(index++;index<size;index++)requireProof(statuses[index]==='not-run');
  }
}

export async function executeCycle(engine:Engine,group:CreatePlan[],fn:SqlSchemaCycle|undefined,signal:AbortSignal,
    parents:CreateParent[],results:DeploymentResult[],created:Map<string,CreateParent>) {
  if(typeof fn!=='function')throw new CreateRefused(missing);
  const request={...scope(group),action:'create' as const,parents:structuredClone(parents)};
  signal.throwIfAborted();
  // A thrown error, lost response or malformed receipt may follow a real commit.
  for(const row of results)row.status='unknown';
  const response=structuredClone(await fn(request,signal));
  requireProof(response && Object.keys(response).length===2);
  if(response.kind==='partial'){
    partial(engine,response.statuses,results.length);
    for(const [i,row] of results.entries())row.status=response.statuses[i];
    return false;
  }
  requireProof(response.kind==='created' && Array.isArray(response.tables) && response.tables.length===group.length);
  const used=new Set([...group.flatMap(p=>[p.source.identity,p.target.identity]),
    ...parents.map(p=>p.identity),...[...created.values()].map(p=>p.identity)]);
  for(const [i,t] of group.entries()){
    const proof=response.tables[i];
    requireProof(proof && Object.keys(proof).length===4 && typeof proof.identity==='string' &&
      /^[a-f0-9]{64}$/.test(proof.identity) && !used.has(proof.identity) && proof.rows===0 &&
      proof.table===t.pair.target.table && isDeepStrictEqual(proof.definition,t.definition));
    used.add(proof.identity);
  }
  for(const {table,identity,definition} of response.tables)created.set(table,{kind:'created',table,identity,definition});
  for(const row of results)row.status='applied';
  return true;
}
