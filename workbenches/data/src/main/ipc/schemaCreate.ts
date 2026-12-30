import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import type {CreateClock,CreateDefinition,CreateParent,CreateResult,SqlSchemaCreate} from '@host/sdk/adapter';
import type {DeploymentStep,SchemaPair} from '@host/src/shared/types/schemaDeployment';
import type {TransferTable} from '@host/src/shared/types/transfer';
import {qualifyTable,quoteIdent} from '@host/src/shared/utils/sqlUtils';
import {schemaTypes} from '@host/src/shared/utils/schemaTypes';

const schemaName=(engine:Engine,name:string)=>typeof name==='string' && /^[\p{L}\p{N}_$]+$/u.test(name) &&
  (engine==='postgresql'?Buffer.byteLength(name)<=63:engine==='mysql'?name.length<=64 && !/[\ud800-\udfff]/.test(name):name.length<=255);
function schemaType(engine:Engine,type:string) {
  if (typeof type!=='string' || !schemaTypes[engine].test(type)) return false;
  const size=/\((\d+)(?:,(\d+))?\)$/.exec(type);
  if (!size) return true;
  const n=Number(size[1]);
  if (size[2]!==undefined) return n<=(engine==='mysql'?65:1000) &&
    Number(size[2])<=Math.min(n,engine==='mysql'?30:1000);
  return n<=(engine==='postgresql'?10485760:/^char/i.test(type)?255:65535);
}

type Engine='mysql'|'postgresql'|'sqlite';
type Target={database:string;schema?:string;table:string};
function requireValid(value:unknown):asserts value {
  if (!value) throw Error('无法安全创建表，请核对列定义、主键、数据库与目标名称。');
}
function shape(value:object,keys:string[]) {
  requireValid(value && typeof value==='object' && !Array.isArray(value) &&
    Object.keys(value).length===keys.length && keys.every(k=>Object.hasOwn(value,k)));
}
function array(list:unknown[],limit:number) {
  requireValid(Array.isArray(list) && list.length<=limit && Object.keys(list).length===list.length &&
    Array.from(list).every((_,i)=>Object.hasOwn(list,i)));
}

// Only empty-table creation can reproduce these types. Never widen ALTER with
// a volatile default on existing rows.
function temporalType(engine:Engine,type:string) {
  if(engine==='mysql')return /^(?:datetime|timestamp)(?:\([1-6]\))?$/i.test(type);
  if(engine==='postgresql')return /^time(?:stamp)?(?:\([0-6]\))? (?:with|without) time zone$/i.test(type);
  return /^(?:date|time|datetime|timestamp)$/i.test(type);
}

function mysqlClock(type:string) {
  const match=/^(?:datetime|timestamp)(?:\(([1-6])\))?$/i.exec(type);
  requireValid(match);
  return {precision:match[1]?Number(match[1]):null,sql:'CURRENT_TIMESTAMP'+(match[1]?'('+match[1]+')':'')};
}

// No catalog expression crosses this boundary. Accept only enumerated clock
// functions and exact numeric precision. Emit the dialect's own SQL tokens.
function clockSql(engine:Engine,type:string,clock:CreateClock) {
  shape(clock,['kind','value','precision']);
  const {value,precision}=clock;
  requireValid(precision===null || (Number.isInteger(precision) && precision>=0 && precision<=6 && !Object.is(precision,-0)));
  if(engine==='mysql') {
    const expected=mysqlClock(type);
    requireValid(value==='CURRENT_TIMESTAMP' && precision===expected.precision);
    return expected.sql;
  }
  if(engine==='sqlite'){
    requireValid(precision===null && (type==='text'||temporalType(engine,type)) &&
      (value==='CURRENT_TIMESTAMP'||value==='CURRENT_TIME'||value==='CURRENT_DATE'));
    return value;
  }
  if(type==='date'){
    requireValid(value==='CURRENT_DATE' && precision===null);
    return 'CURRENT_DATE';
  }
  requireValid(temporalType(engine,type));
  if(type.startsWith('timestamp')) {
    if(value==='now'||value==='transaction_timestamp'){
      requireValid(precision===null);
      return value==='now'?'pg_catalog.now()':'pg_catalog.transaction_timestamp()';
    }
    requireValid(value==='CURRENT_TIMESTAMP' || value==='LOCALTIMESTAMP');
  } else requireValid(value==='CURRENT_TIME' || value==='LOCALTIME');
  return value+(precision===null?'':'('+precision+')');
}

function defaultClause(engine:Engine,column:CreateDefinition['columns'][number]) {
  const {defaultValue:literal}=column;
  if (literal===null) return '';
  if (literal?.kind==='clock') return ' DEFAULT '+clockSql(engine,column.type.toLowerCase(),literal);
  shape(literal,['kind','value']);
  const {kind,value}=literal;
  const type=column.type.toLowerCase();
  requireValid(typeof value==='string' && value.length<=4096 && !/[\p{Cc}\p{Cs}\p{Bidi_Control}\u2028\u2029]/u.test(value));
  if (kind==='text') {
    const size=/^(?:var)?char\((\d+)\)$|^character varying\((\d+)\)$/.exec(type);
    requireValid((engine!=='mysql' && type==='text') || (engine==='postgresql' && type==='character varying') ||
      (size && Array.from(value).length<=Number(size[1]??size[2])));
    requireValid(engine!=='mysql' || (!value.includes('\\') && !(type.startsWith('char(') && value.endsWith(' '))));
    return " DEFAULT '"+value.replaceAll("'","''")+"'";
  }
  if (kind==='boolean') {
    requireValid(engine==='postgresql' && type==='boolean' && (value==='true'||value==='false'));
    return ' DEFAULT '+value.toUpperCase();
  }
  requireValid(kind==='number' && /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value));
  const integer=/^(tinyint|smallint|mediumint|int|integer|bigint)( unsigned)?$/.exec(type);
  if (integer) {
    requireValid(!value.includes('.') && value.length<=21);
    const width=engine==='sqlite'?64:({tinyint:8,smallint:16,mediumint:24,int:32,integer:32,bigint:64} as Record<string,number>)[integer[1]];
    const bound=1n<<BigInt(integer[2]?width:width-1);
    const n=BigInt(value);
    requireValid(n>=(integer[2]?0n:-bound) && n<bound);
  } else {
    const fixed=/^(?:numeric|decimal)\((\d+),(\d+)\)$/.exec(type);
    if (fixed) {
      const [whole,fraction='']=value.replace(/^-/,'').split('.');
      requireValid((whole==='0'?0:whole.length)<=Number(fixed[1])-Number(fixed[2]) && fraction.length<=Number(fixed[2]));
      if(engine==='mysql') requireValid(fraction.length===Number(fixed[2]));
    } else {
      requireValid((engine==='postgresql' && type==='numeric') ||
        (engine==='sqlite' && (type==='numeric'||type==='real') && Number.isFinite(Number(value))));
    }
  }
  return ' DEFAULT '+value;
}

export function validateParent(engine:Engine,child:CreateDefinition,fk:CreateDefinition['foreignKeys'][number],
    parent:CreateDefinition) {
  const match=(key:string[])=>key.length===fk.references.length && key.every((k,i)=>k===fk.references[i]);
  requireValid(match(parent.primaryKey) || parent.uniqueConstraints.some(k=>match(k.columns)) ||
    (!(engine==='postgresql' && child===parent) && parent.indexes.some(k=>k.unique && match(k.columns))));
  requireValid(fk.columns.every((column,i)=>{
    const local=child.columns.find(c=>c.name===column);
    const remote=parent.columns.find(c=>c.name===fk.references[i]);
    return !!local && !!remote && local.type.toLowerCase()===remote.type.toLowerCase();
  }));
  if(engine==='mysql') requireValid(child.mysql?.charset===parent.mysql?.charset &&
    child.mysql?.collation===parent.mysql?.collation);
}

function createStatements(engine:Engine,target:Target,definition:CreateDefinition) {
  const {database,schema,table}=target;
  const mysql=engine==='mysql', pg=engine==='postgresql';
  requireValid(schemaName(engine,table) && (engine==='sqlite' ? !/^sqlite_/i.test(table) : schemaName(engine,database)) &&
    (pg ? !!schema && schemaName(engine,schema) : schema===undefined));
  shape(definition,['columns','primaryKey','indexes','uniqueConstraints','foreignKeys',...(mysql?['mysql']:[])]);
  const {columns,primaryKey,indexes,uniqueConstraints,foreignKeys}=definition;
  array(foreignKeys,32);
  array(columns,512);
  array(primaryKey,mysql?16:32);
  array(indexes,32);
  array(uniqueConstraints,mysql?0:32);
  requireValid(indexes.length+uniqueConstraints.length<=32);
  const quote=(name:string)=>quoteIdent(name,engine);
  const names=new Set<string>();
  const terms=columns.map(c=>{
    const updates=Object.hasOwn(c,'updateClock');
    shape(c,['name','type','nullable','defaultValue',...(updates?['updateClock']:[])]);
    if(updates)requireValid(mysql && c.updateClock===true);
    requireValid(schemaName(engine,c.name) && typeof c.type==='string' && typeof c.nullable==='boolean' &&
      (schemaType(engine,c.type) || temporalType(engine,c.type) || (pg && /^(?:numeric|character varying)$/i.test(c.type))));
    names.add(pg?c.name:c.name.toLowerCase());
    const nullability=c.nullable ? (mysql && /^timestamp/i.test(c.type)?' NULL':'') : ' NOT NULL';
    return quote(c.name)+' '+c.type+nullability+defaultClause(engine,c)+
      (updates?' ON UPDATE '+mysqlClock(c.type).sql:'');
  });
  requireValid(columns.length>0 && names.size===columns.length && new Set(primaryKey).size===primaryKey.length &&
    primaryKey.every(k=>columns.some(c=>c.name===k && (engine==='sqlite'||!c.nullable))));
  if (primaryKey.length) terms.push('PRIMARY KEY ('+primaryKey.map(quote).join(', ')+')');
  const qualified=engine==='sqlite'?'main.'+quote(table):qualifyTable(table,engine,database,schema);
  const indexSql:string[]=[];
  const normalized=(value:string)=>pg?value:value.toLowerCase();
  const reserved=new Set(mysql?['primary']:[normalized(table)]);
  if (pg && primaryKey.length) reserved.add(table+'_pkey');
  function keyColumns(fields:string[]) {
    array(fields,mysql?16:32);
    requireValid(fields.length>0 && new Set(fields).size===fields.length &&
      fields.every(field=>columns.some(c=>c.name===field)));
    return ' ('+fields.map(quote).join(', ')+')';
  }
  // PostgreSQL constraint indexes occupy the schema namespace. SQLite creates
  // its own internal index names, separately from the declared constraint names.
  const constraintNames=pg?reserved:new Set<string>();
  const constraintKeys=new Set([JSON.stringify(primaryKey)]);
  for(const [i,constraint] of uniqueConstraints.entries()) {
    shape(constraint,['name','columns']);
    const {name,columns:fields}=constraint;
    const keys=keyColumns(fields);
    requireValid(!constraintKeys.has(JSON.stringify(fields)));
    constraintKeys.add(JSON.stringify(fields));
    if(name!==null) {
      requireValid(schemaName(engine,name) && !constraintNames.has(normalized(name)) &&
        (!pg || i===0 || uniqueConstraints[i-1].name!<name));
      constraintNames.add(normalized(name));
    } else requireValid(engine==='sqlite');
    terms.push((name===null?'':'CONSTRAINT '+quote(name)+' ')+'UNIQUE'+keys);
  }
  for(const index of indexes) {
    shape(index,['name','columns','unique']);
    const {name,columns:fields,unique}=index;
    requireValid(schemaName(engine,name) && !reserved.has(normalized(name)) && typeof unique==='boolean' &&
      !(engine==='sqlite' && /^sqlite_/i.test(name)));
    reserved.add(normalized(name));
    const keys=keyColumns(fields);
    const prefix=unique?'UNIQUE ':'';
    if(mysql) terms.push(prefix+'KEY '+quote(name)+keys);
    else indexSql.push('CREATE '+prefix+'INDEX '+(pg?'':'main.')+quote(name)+' ON '+(pg?qualified:quote(table))+keys);
  }
  // Reordering unique keys can change which row a multi-conflict UPSERT updates.
  // MySQL lists them before ordinary keys. SQLite preserves the positions of
  // ordinary indexes in name order, with unique slots filled in creation order.
  const sorted=[...indexes].sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);
  const uniqueKeys=indexes.filter(i=>i.unique);
  let next=0;
  const ordered=mysql ? [...uniqueKeys,...sorted.filter(i=>!i.unique)] :
    pg ? sorted : sorted.map(i=>i.unique?uniqueKeys[next++]:i);
  requireValid(ordered.every((key,i)=>indexes[i]===key));
  const actions=['NO ACTION','CASCADE','RESTRICT','SET NULL',...(!mysql?['SET DEFAULT']:[])];
  const foreignNames=new Set(uniqueConstraints.flatMap(c=>c.name===null?[]:[normalized(c.name)]));
  if(pg && primaryKey.length)foreignNames.add(table+'_pkey');
  for(const [i,fk] of foreignKeys.entries()) {
    shape(fk,['name','columns','table','references','onDelete','onUpdate']);
    const {name,columns:fields,table:parent,references,onUpdate,onDelete}=fk;
    const local=keyColumns(fields);
    array(references,mysql?16:32);
    requireValid(schemaName(engine,parent) && !(engine==='sqlite' && /^sqlite_/i.test(parent)) &&
      actions.includes(onUpdate) && actions.includes(onDelete) && fields.length===references.length &&
      references.every(c=>schemaName(engine,c)) && new Set(references.map(normalized)).size===references.length);
    if(name===null)requireValid(engine==='sqlite');
    else {
      requireValid(schemaName(engine,name) && !foreignNames.has(normalized(name)) &&
        (engine==='sqlite' || i===0 || foreignKeys[i-1].name!<name));
      foreignNames.add(normalized(name));
    }
    if(mysql) {
      requireValid([primaryKey,...indexes.map(k=>k.columns)].some(k=>fields.every((f,j)=>k[j]===f)));
      if(onDelete==='SET NULL'||onUpdate==='SET NULL')requireValid(fields.every(f=>columns.some(c=>c.name===f&&c.nullable)));
    }
    if(parent===table)validateParent(engine,definition,fk,definition);
    const full=engine==='sqlite'?quote(parent):qualifyTable(parent,engine,database,schema);
    terms.push((name===null?'':'CONSTRAINT '+quote(name)+' ')+'FOREIGN KEY'+local+' REFERENCES '+full+
      ' ('+references.map(quote).join(', ')+') ON DELETE '+onDelete+' ON UPDATE '+onUpdate);
  }
  let sql='CREATE TABLE '+qualified+' ('+terms.join(', ')+')';
  if (mysql) {
    const options=definition.mysql!;
    shape(options,['charset','collation']);
    const {charset,collation}=options;
    requireValid([charset,collation].every(s=>typeof s==='string' && /^[A-Za-z0-9_]{1,64}$/.test(s)) &&
      collation.startsWith(charset+'_'));
    sql+=' ENGINE=InnoDB DEFAULT CHARSET='+charset+' COLLATE='+collation;
  }
  return {sql,indexSql};
}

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

export interface CreatePlan {
  mode:'create';
  pair:SchemaPair;
  existingParents:string[];
  source:Extract<CreateResult,{kind:'source'}>;
  definition:CreateDefinition;
  target:Extract<CreateResult,{kind:'missing'}>;
  steps:[DeploymentStep]|[DeploymentStep,DeploymentStep];
  cycle?:string[];
  member?:import('@host/sdk/adapter').CycleMember;
  blocked:string[];
}

const digest=(s:unknown)=>typeof s==='string' && /^[0-9a-f]{64}$/.test(s);
function scope({database,schema,table}:TransferTable) { return {database,schema,table}; }
export class CreateRefused extends Error {}

export interface ReferencePlan {
  mode:'reference';
  pair:SchemaPair;
  source:CreatePlan['source'];
  target:Extract<CreateResult,{kind:'reference'}>;
  steps:[];
  blocked:[];
}

export async function readDefinition<K extends 'source'|'reference'>(engine:Engine,table:TransferTable,
    action:K,read:SqlSchemaCreate,signal:AbortSignal) {
  const result=structuredClone(await read({...scope(table),action},signal));
  shape(result,['kind','identity','revision','definition']);
  requireValid(result.kind===action && digest(result.identity) && digest(result.revision));
  createStatements(engine,table,result.definition);
  return result as Extract<CreateResult,{kind:K}>;
}

// A referenced table is never a write step. Bind both full snapshots, even
// when the parent has additional fields that the child does not reference.
export async function planReference(engine:Engine,pair:SchemaPair,from:SqlSchemaCreate,to:SqlSchemaCreate,
    signal:AbortSignal,check:()=>void):Promise<ReferencePlan>{
  try {
    const source=await readDefinition(engine,pair.source,'source',from,signal);
    check();
    const target=await readDefinition(engine,pair.target,'reference',to,signal);
    check();
    return {mode:'reference',pair,source,target,steps:[],blocked:[]};
  } catch {
    check();
    throw new CreateRefused('无法核对父表「'+pair.source.table+'」与已有表「'+pair.target.table+'」。请检查两侧表结构、读取权限及目标外键引用权限。');
  }
}

// Only a signed, affirmative probe proves absence. Never treat a failed lookup
// as a missing object, and never use a connector's SQL without reconstructing it.
export async function planCreate(engine:Engine,pair:SchemaPair,mapping:ReadonlyMap<string,string>,from:SqlSchemaCreate,to:SqlSchemaCreate,
    signal:AbortSignal,check:()=>void):Promise<CreatePlan> {
  let source:CreatePlan['source'];
  let definition:CreateDefinition;
  let sql:string,indexSql:string[];
  try {
    source=await readDefinition(engine,pair.source,'source',from,signal);
    // Only explicit pairs can redirect a foreign key. Never fall back to a
    // same-named table in the destination, even if it already happens to exist.
    definition={...source.definition,foreignKeys:source.definition.foreignKeys.map(fk=>{
      const table=mapping.get(fk.table);
      if(!table)throw new CreateRefused('「'+pair.source.table+'」引用父表「'+fk.table+'」。请添加表对，选择「创建缺表」或「引用已有父表」。');
      return {...fk,table};
    })};
    ({sql,indexSql}=createStatements(engine,pair.target,definition));
  } catch (error) {
    check();
    if(error instanceof CreateRefused)throw error;
    throw new CreateRefused('无法完整复制来源表「'+pair.source.table+'」。请检查权限、列类型、默认表达式及精度、复杂约束、特殊索引及触发器。');
  }
  check();
  let target:CreatePlan['target'];
  try {
    const value=structuredClone(await to({...scope(pair.target),action:'probe',definition:structuredClone(definition)},signal));
    shape(value,['kind','identity','sql','indexSql']);
    requireValid(value.kind==='missing' && digest(value.identity) && value.sql===sql && isDeepStrictEqual(value.indexSql,indexSql));
    target=value;
  } catch {
    check();
    const hint=engine==='mysql'?' 请同时核对目标会话的 SQL 和 InnoDB 严格模式、外键检查、外键重名与引用权限。':'';
    throw new CreateRefused('无法确认目标「'+pair.target.table+'」可新建。请检查表名和索引名冲突、库和 Schema、查看及创建权限。'+hint);
  }
  check();
  return {mode:'create',pair,source,definition,target,existingParents:[],blocked:[],steps:[{
    // Display only. Execution uses separately verified statements.
    kind:'table',id:randomUUID(),name:pair.target.table,sql:[sql,...indexSql].join(';\n'),dependsOn:[],
  }]};
}

export function sameCreatePlan(before:CreatePlan,current:CreatePlan) {
  return isDeepStrictEqual(before.source,current.source) && isDeepStrictEqual(before.definition,current.definition) &&
    isDeepStrictEqual(before.target,current.target);
}

export function externalParents(plan:CreatePlan) {
  return [...new Set(plan.definition.foreignKeys.map(k=>k.table).filter(t=>t!==plan.pair.target.table))];
}

export async function executeCreate(plan:CreatePlan,to:SqlSchemaCreate,signal:AbortSignal,
    parents:CreateParent[]):Promise<CreateParent> {
  const {source,target,pair,definition}=plan;
  const result=structuredClone(await to({...scope(pair.target),action:'create',expected:target.identity,
    definition:structuredClone(definition),parents:structuredClone(parents),sql:target.sql,indexSql:[...target.indexSql]},signal));
  // By the time the response reaches the host the table may have committed.
  // Missing or malformed evidence is never a failed transaction we can retry.
  shape(result,['kind','identity','definition','rows']);
  requireValid(result.kind==='created' && digest(result.identity) && result.identity!==source.identity &&
    result.identity!==target.identity && result.rows===0 && isDeepStrictEqual(result.definition,definition));
  return {kind:'created',table:pair.target.table,identity:result.identity,definition};
}
