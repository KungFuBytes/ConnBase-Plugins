import {qualifyTable,quoteIdent} from '../sdk/driver';
import {schemaName,schemaType,schemaRequest} from './schemaSession';

export type CreateDefinition = {
  columns: {name:string;type:string;nullable:boolean}[];
  primaryKey:string[];
  mysql?:{charset:string;collation:string};
};
export type CreateRequest = {database:string;schema?:string;table:string} & (
  | {action:'source'}
  | {action:'probe';definition:CreateDefinition}
  | {action:'create';definition:CreateDefinition;expected:string;sql:string}
);
export type CreateResult =
  | {kind:'source';identity:string;revision:string;definition:CreateDefinition}
  | {kind:'missing';identity:string;sql:string}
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

export function createStatement(engine:Engine,target:Target,definition:CreateDefinition) {
  const {database,schema,table}=target;
  const mysql=engine==='mysql', pg=engine==='postgresql';
  requireValid(schemaName(engine,table) && (engine==='sqlite' ? !/^sqlite_/i.test(table) : schemaName(engine,database)) &&
    (pg ? !!schema && schemaName(engine,schema) : schema===undefined));
  shape(definition,mysql ? ['columns','primaryKey','mysql'] : ['columns','primaryKey']);
  const {columns,primaryKey}=definition;
  array(columns,512);
  array(primaryKey,mysql?16:32);
  const quote=(name:string)=>quoteIdent(name,engine);
  const names=new Set<string>();
  const terms=columns.map(c=>{
    shape(c,['name','type','nullable']);
    requireValid(schemaName(engine,c.name) && schemaType(engine,c.type) && typeof c.nullable==='boolean');
    names.add(pg?c.name:c.name.toLowerCase());
    return quote(c.name)+' '+c.type+(c.nullable?'':' NOT NULL');
  });
  requireValid(columns.length>0 && names.size===columns.length && new Set(primaryKey).size===primaryKey.length &&
    primaryKey.every(k=>columns.some(c=>c.name===k && (engine==='sqlite'||!c.nullable))));
  if (primaryKey.length) terms.push('PRIMARY KEY ('+primaryKey.map(quote).join(', ')+')');
  const qualified=engine==='sqlite'?'main.'+quote(table):qualifyTable(table,engine,database,schema);
  let sql='CREATE TABLE '+qualified+' ('+terms.join(', ')+')';
  if (mysql) {
    const options=definition.mysql!;
    shape(options,['charset','collation']);
    const {charset,collation}=options;
    requireValid([charset,collation].every(s=>typeof s==='string' && /^[A-Za-z0-9_]{1,64}$/.test(s)) &&
      collation.startsWith(charset+'_'));
    sql+=' ENGINE=InnoDB DEFAULT CHARSET='+charset+' COLLATE='+collation;
  }
  return sql;
}

export function createRequest(engine:Engine,input:CreateRequest,readOnly:boolean):CreateRequest {
  const req=structuredClone(input);
  const {action,database,schema,table}=req;
  const keys=['action','database','table',...(Object.hasOwn(req,'schema')?['schema']:[])];
  requireValid(action==='source'||action==='probe'||action==='create');
  shape(req,action==='source'?keys:action==='probe'?[...keys,'definition']:[...keys,'definition','expected','sql']);
  schemaRequest(engine,{database,schema,table,write:action!=='source'},readOnly);
  if (action!=='source') {
    const sql=createStatement(engine,req,req.definition);
    if (action==='create') requireValid(typeof req.expected==='string' && /^[a-f0-9]{64}$/.test(req.expected) && req.sql===sql);
  }
  return req;
}
