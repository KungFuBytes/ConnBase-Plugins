import {isDeepStrictEqual} from 'node:util';
import mysql,{type Connection,type ConnectionOptions,type ResultSetHeader,type RowDataPacket} from 'mysql2/promise';
import {qualifyTable,quoteIdent} from '../../sdk/driver';
import {schemaDigest} from '../schemaSession';
import {createStatements,type CreateDefinition,type CreateRequest,type CreateResult} from '../schemaCreate';

const unavailable='无法核实 MySQL 对象、权限或完整建表定义。';
const unknown='提交结果未知，请先核对目标表，勿重复创建。';
function requireValid(value:unknown):asserts value { if (!value) throw Error(unavailable); }
const read=async(db:Connection,sql:string,args:string[]) =>
  (await db.execute<RowDataPacket[]>({sql,timeout:15000},args))[0];

// An empty catalog is only evidence of absence if the account sees the entire database.
async function namespace(db:Connection,req:CreateRequest) {
  const {database,table}=req;
  const scope=await read(db,'SELECT @@server_uuid AS server_id,SCHEMA_NAME AS db_name,@@lower_case_table_names AS fold,'+
    '@@GLOBAL.partial_revokes AS partial,@@SESSION.sql_generate_invisible_primary_key AS automatic_pk,'+
    '@@SESSION.sql_mode AS sql_modes,@@SESSION.innodb_strict_mode AS innodb_strict,'+
    '@@SESSION.sql_require_primary_key AS require_pk,'+
    '@@SESSION.show_gipk_in_create_table_and_information_schema AS visible_pk '+
    'FROM information_schema.SCHEMATA WHERE SCHEMA_NAME=?',[database]);
  const info=scope[0];
  requireValid(scope.length===1 && info.server_id && info.db_name===database && [0,1,2].includes(Number(info.fold)));
  // Partial revokes invalidate a positive-grants-only proof. Hidden or generated
  // keys can make a successful CREATE silently differ from the reviewed definition.
  requireValid(String(info.partial)==='0' && String(info.visible_pk)==='1');
  if (req.action!=='source') {
    // A warning about a shortened index can arrive after the implicit commit.
    // Recheck the actual CREATE session even when the preview was strict.
    const modes=typeof info.sql_modes==='string'?info.sql_modes.split(','):[];
    requireValid((modes.includes('STRICT_ALL_TABLES') || modes.includes('STRICT_TRANS_TABLES')) &&
      String(info.innodb_strict)==='1');
    if (!req.definition.primaryKey.length) {
      requireValid(String(info.automatic_pk)==='0' && String(info.require_pk)==='0');
    }
  }
  if (Number(info.fold)===1) requireValid(table.toLowerCase()===table);
  const rights=await read(db,
    "WITH principals(grantee) AS (SELECT CONCAT(QUOTE(LEFT(CURRENT_USER(),CHAR_LENGTH(CURRENT_USER())-" +
    "CHAR_LENGTH(SUBSTRING_INDEX(CURRENT_USER(),'@',-1))-1)), '@', QUOTE(SUBSTRING_INDEX(CURRENT_USER(),'@',-1))) " +
    "UNION ALL SELECT CONCAT(QUOTE(ROLE_NAME),'@',QUOTE(ROLE_HOST)) FROM information_schema.ENABLED_ROLES), " +
    'rights_list AS (SELECT GRANTEE,PRIVILEGE_TYPE FROM information_schema.USER_PRIVILEGES ' +
    'UNION ALL SELECT GRANTEE,PRIVILEGE_TYPE FROM information_schema.SCHEMA_PRIVILEGES WHERE TABLE_SCHEMA=?) '+
    'SELECT r.PRIVILEGE_TYPE AS privilege FROM rights_list r JOIN principals p ON BINARY r.GRANTEE=BINARY p.grantee',
    [database]);
  requireValid(['SELECT','TRIGGER',...(req.action==='source'?[]:['CREATE'])].every(p=>rights.some(r=>r.privilege===p)));
  return info;
}

// Duplicate secondary keys can produce a warning after an implicit commit. A
// prefix or expression needed to index these types cannot be reproduced either.
function inlineKeys(req:CreateRequest,definition:CreateDefinition) {
  const statements=createStatements('mysql',req,definition);
  const {indexes,primaryKey,columns}=definition;
  const keys=new Set([...primaryKey,...indexes.flatMap(i=>i.columns)]);
  requireValid(statements.indexSql.length===0 &&
    new Set(indexes.map(i=>JSON.stringify(i.columns))).size===indexes.length &&
    !columns.some(c=>keys.has(c.name) && /^(?:text|blob|json)$/i.test(c.type)));
  return statements;
}

async function missing(db:Connection,req:Exclude<CreateRequest,{action:'source'}>) {
  const ns=await namespace(db,req);
  const {database,table,definition}=req;
  requireValid(!(await read(db,'SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_NAME=?',
    [database,table])).length);
  requireValid(!(await read(db,'SELECT 1 FROM information_schema.REFERENTIAL_CONSTRAINTS '+
    'WHERE UNIQUE_CONSTRAINT_SCHEMA=? AND REFERENCED_TABLE_NAME=? LIMIT 1',[database,table])).length);
  const {sql,indexSql}=inlineKeys(req,definition);
  return {kind:'missing' as const,identity:schemaDigest('missing','mysql',ns,database,table,sql,indexSql),sql,indexSql};
}

async function inspect(db:Connection,req:CreateRequest,empty:boolean) {
  const {database,table}=req;
  const qualified=qualifyTable(table,'mysql',database);
  const q=(name:string)=>quoteIdent(name,'mysql');
  const args=[database,table];
  await db.query('START TRANSACTION READ ONLY');
  // Hold a metadata lock while reading every catalog and the canonical SHOW CREATE text.
  const [rows]=await db.query<RowDataPacket[]>('SELECT 1 FROM '+qualified+' LIMIT '+(empty?'1':'0'));
  requireValid(!rows.length);
  const info=await namespace(db,req);
  const tables=await read(db,'SELECT t.TABLE_SCHEMA,t.TABLE_NAME,t.TABLE_COLLATION AS collation_name,'+
    'c.CHARACTER_SET_NAME AS charset_name FROM information_schema.TABLES t JOIN information_schema.COLLATIONS c '+
    "ON c.COLLATION_NAME=t.TABLE_COLLATION WHERE t.TABLE_SCHEMA=? AND t.TABLE_NAME=? AND t.ENGINE='InnoDB' "+
    "AND t.TABLE_TYPE='BASE TABLE' AND t.CREATE_OPTIONS='' AND t.TABLE_COMMENT=''",args);
  const meta=tables[0];
  requireValid(tables.length===1 && meta.TABLE_SCHEMA===database && meta.TABLE_NAME===table);
  const mysql={charset:String(meta.charset_name),collation:String(meta.collation_name)};
  const raw=await read(db,'SELECT COLUMN_NAME,COLUMN_TYPE,IS_NULLABLE,COLUMN_DEFAULT,EXTRA,COLUMN_COMMENT,'+
    'CHARACTER_SET_NAME,COLLATION_NAME,GENERATION_EXPRESSION FROM information_schema.COLUMNS '+
    'WHERE TABLE_SCHEMA=? AND TABLE_NAME=? ORDER BY ORDINAL_POSITION',args);
  const columns=raw.map(c=>{
    requireValid(c.COLUMN_DEFAULT===null && c.EXTRA==='' && !c.COLUMN_COMMENT && !c.GENERATION_EXPRESSION &&
      (c.CHARACTER_SET_NAME===null || (c.CHARACTER_SET_NAME===mysql.charset && c.COLLATION_NAME===mysql.collation)));
    return {name:String(c.COLUMN_NAME),type:String(c.COLUMN_TYPE),nullable:c.IS_NULLABLE==='YES'};
  });
  const keys=await read(db,'SELECT INDEX_NAME,COLUMN_NAME,SEQ_IN_INDEX,NON_UNIQUE,COLLATION,SUB_PART,INDEX_TYPE,'+
    'IS_VISIBLE,EXPRESSION,COMMENT,INDEX_COMMENT FROM information_schema.STATISTICS '+
    'WHERE TABLE_SCHEMA=? AND TABLE_NAME=? ORDER BY INDEX_NAME,SEQ_IN_INDEX',args);
  const groups=new Map<string,string[]>();
  for (const k of keys) {
    const name=k.INDEX_NAME;
    const fields=groups.get(name)??[];
    requireValid(typeof name==='string' && typeof k.COLUMN_NAME==='string' &&
      String(k.SEQ_IN_INDEX)===String(fields.length+1) && String(k.NON_UNIQUE)===(name==='PRIMARY'?'0':'1') &&
      k.COLLATION==='A' && k.SUB_PART===null && k.INDEX_TYPE==='BTREE' && k.IS_VISIBLE==='YES' &&
      k.EXPRESSION===null && k.COMMENT==='' && k.INDEX_COMMENT==='');
    fields.push(k.COLUMN_NAME);
    groups.set(name,fields);
  }
  const primaryKey=groups.get('PRIMARY')??[];
  groups.delete('PRIMARY');
  const indexes=[...groups.keys()].sort().map(name=>({name,columns:groups.get(name)!}));
  const definition:CreateDefinition={columns,primaryKey,indexes,mysql};
  const statements=inlineKeys(req,definition);
  requireValid(!(await read(db,'SELECT 1 FROM information_schema.TRIGGERS '+
    'WHERE EVENT_OBJECT_SCHEMA=? AND EVENT_OBJECT_TABLE=? LIMIT 1',args)).length);
  // Only accept DDL reproduced exactly from the proven metadata. Never execute SHOW CREATE text.
  const parts=columns.map(c=>q(c.name)+' '+c.type+(c.nullable?
    (/^(?:text|blob|json)$/i.test(c.type)?'':' DEFAULT NULL'):' NOT NULL'));
  if (primaryKey.length) parts.push('PRIMARY KEY ('+primaryKey.map(q).join(',')+')');
  const [ddl]=await db.query<RowDataPacket[]>('SHOW CREATE TABLE '+qualified);
  const actual=ddl[0]?.['Create Table'];
  requireValid(typeof actual==='string');
  // SHOW CREATE preserves the server's key order, independently of STATISTICS and the wire format.
  const ordered=indexes.map(i=>'KEY '+q(i.name)+' ('+i.columns.map(q).join(',')+')');
  ordered.sort((a,b)=>actual.indexOf(a)-actual.indexOf(b));
  const expected='CREATE TABLE '+q(table)+' (\n  '+[...parts,...ordered].join(',\n  ')+'\n) ENGINE=InnoDB DEFAULT CHARSET='+mysql.charset;
  requireValid(actual===expected || actual===expected+' COLLATE='+mysql.collation);
  const identity=schemaDigest('mysql',info.server_id,database,table);
  const revision=schemaDigest(identity,definition,actual,statements);
  await db.rollback();
  return {identity,revision,definition};
}

export async function mysqlSchemaCreate(options:ConnectionOptions,req:CreateRequest,signal:AbortSignal):Promise<CreateResult> {
  signal.throwIfAborted();
  const db=await mysql.createConnection({...options,database:req.database,multipleStatements:false})
    .catch(()=>{throw Error(unavailable);});
  let lost=false,submitted=false;
  const cancel=()=>db.destroy();
  db.on('error',()=>{lost=true;});
  db.on('end',()=>{lost=true;});
  signal.addEventListener('abort',cancel,{once:true});
  try {
    signal.throwIfAborted();
    await db.query('SET SESSION lock_wait_timeout=10, SESSION sql_quote_show_create=1');
    if (req.action==='source') {
      const source=await inspect(db,req,false);
      signal.throwIfAborted();
      return {kind:'source',...source};
    }
    const proof=await missing(db,req);
    requireValid(!lost);
    signal.throwIfAborted();
    if (req.action==='probe') return proof;
    requireValid(req.expected===proof.identity && req.sql===proof.sql && isDeepStrictEqual(req.indexSql,proof.indexSql));
    submitted=true;
    const [result]=await db.query<ResultSetHeader>({sql:proof.sql,timeout:30000});
    requireValid(!lost && result.warningStatus===0);
    const after=await inspect(db,req,true);
    requireValid(!lost && isDeepStrictEqual(after.definition,req.definition));
    signal.throwIfAborted();
    return {kind:'created',identity:after.identity,definition:after.definition,rows:0};
  } catch {
    if (submitted) throw Error(unknown);
    signal.throwIfAborted();
    throw Error(unavailable);
  } finally {
    signal.removeEventListener('abort',cancel);
    db.destroy();
  }
}
