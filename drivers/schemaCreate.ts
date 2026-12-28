import {qualifyTable,quoteIdent} from '../sdk/driver';
import {schemaName,schemaType,schemaRequest} from './schemaSession';

export type CreateDefault = {kind:'number'|'text'|'boolean';value:string};
export type CreateDefinition = {
  columns: {name:string;type:string;nullable:boolean;defaultValue:CreateDefault|null}[];
  primaryKey:string[];
  indexes:{name:string;columns:string[];unique:boolean}[];
  uniqueConstraints:{name:string|null;columns:string[]}[];
  mysql?:{charset:string;collation:string};
};
export type CreateRequest = {database:string;schema?:string;table:string} & (
  | {action:'source'}
  | {action:'probe';definition:CreateDefinition}
  | {action:'create';definition:CreateDefinition;expected:string;sql:string;indexSql:string[]}
);
export type CreateResult =
  | {kind:'source';identity:string;revision:string;definition:CreateDefinition}
  | {kind:'missing';identity:string;sql:string;indexSql:string[]}
  | {kind:'created';identity:string;definition:CreateDefinition;rows:0};
export type SqlSchemaCreate=(input:CreateRequest,signal:AbortSignal)=>Promise<CreateResult>;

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

// Never splice a driver's default expression into DDL. Only typed constants can
// cross the boundary. Keep exact decimal strings, including 64-bit integers.
function defaultClause(engine:Engine,column:CreateDefinition['columns'][number]) {
  const {defaultValue:literal}=column;
  if (literal===null) return '';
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

export function createStatements(engine:Engine,target:Target,definition:CreateDefinition) {
  const {database,schema,table}=target;
  const mysql=engine==='mysql', pg=engine==='postgresql';
  requireValid(schemaName(engine,table) && (engine==='sqlite' ? !/^sqlite_/i.test(table) : schemaName(engine,database)) &&
    (pg ? !!schema && schemaName(engine,schema) : schema===undefined));
  shape(definition,['columns','primaryKey','indexes','uniqueConstraints',...(mysql?['mysql']:[])]);
  const {columns,primaryKey,indexes,uniqueConstraints}=definition;
  array(columns,512);
  array(primaryKey,mysql?16:32);
  array(indexes,32);
  array(uniqueConstraints,mysql?0:32);
  requireValid(indexes.length+uniqueConstraints.length<=32);
  const quote=(name:string)=>quoteIdent(name,engine);
  const names=new Set<string>();
  const terms=columns.map(c=>{
    shape(c,['name','type','nullable','defaultValue']);
    requireValid(schemaName(engine,c.name) && typeof c.type==='string' && typeof c.nullable==='boolean' &&
      (schemaType(engine,c.type) || (pg && /^(?:numeric|character varying)$/i.test(c.type))));
    names.add(pg?c.name:c.name.toLowerCase());
    return quote(c.name)+' '+c.type+(c.nullable?'':' NOT NULL')+defaultClause(engine,c);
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

export function createRequest(engine:Engine,input:CreateRequest,readOnly:boolean):CreateRequest {
  const req=structuredClone(input);
  const {action,database,schema,table}=req;
  const keys=['action','database','table',...(Object.hasOwn(req,'schema')?['schema']:[])];
  requireValid(action==='source'||action==='probe'||action==='create');
  shape(req,action==='source'?keys:action==='probe'?[...keys,'definition']:[...keys,'definition','expected','sql','indexSql']);
  schemaRequest(engine,{database,schema,table,write:action!=='source'},readOnly);
  if (action!=='source') {
    const {sql,indexSql}=createStatements(engine,req,req.definition);
    if (action==='create') {
      array(req.indexSql,32);
      requireValid(typeof req.expected==='string' && /^[a-f0-9]{64}$/.test(req.expected) && req.sql===sql &&
        req.indexSql.length===indexSql.length && indexSql.every((s,i)=>req.indexSql[i]===s));
    }
  }
  return req;
}
