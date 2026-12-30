import {isDeepStrictEqual} from 'node:util';
import {innodbName} from './innodbName';
import mysql,{type Connection,type ConnectionOptions,type ResultSetHeader,type RowDataPacket} from 'mysql2/promise';
import {qualifyTable,quoteIdent} from '../../sdk/driver';
import {schemaDigest} from '../schemaSession';
import {createStatements,mysqlClock,type CreateDefault,type CreateDefinition,type CreateForeignKey,type CreateParent,type CreateRequest,type CreateResult} from '../schemaCreate';
import type {CycleMember,CycleRequest,CycleResult} from '../schemaCycle';

const unavailable='无法核实 MySQL 对象、权限或完整建表定义。';
const unknown='提交结果未知，请先核对目标表，勿重复创建。';
function requireValid(value:unknown):asserts value { if (!value) throw Error(unavailable); }
const read=async(db:Connection,sql:string,args:string[]) =>
  (await db.execute<RowDataPacket[]>({sql,timeout:15000},args))[0];

// An empty catalog is only evidence of absence if the account sees the entire database.
async function namespace(db:Connection,req:CreateRequest,cycle=false) {
  const {database,table}=req;
  const scope=await read(db,'SELECT @@server_uuid AS server_id,SCHEMA_NAME AS db_name,@@lower_case_table_names AS fold,'+
    '@@GLOBAL.partial_revokes AS partial,@@SESSION.sql_generate_invisible_primary_key AS automatic_pk,'+
    '@@SESSION.sql_mode AS sql_modes,@@SESSION.innodb_strict_mode AS innodb_strict,'+
    '@@SESSION.sql_require_primary_key AS require_pk,@@SESSION.foreign_key_checks AS foreign_checks,'+
    '@@SESSION.explicit_defaults_for_timestamp AS explicit_timestamps,'+
    '@@SESSION.show_gipk_in_create_table_and_information_schema AS visible_pk '+
    'FROM information_schema.SCHEMATA WHERE SCHEMA_NAME=?',[database]);
  const info=scope[0];
  requireValid(scope.length===1 && info.server_id && info.db_name===database && [0,1,2].includes(Number(info.fold)));
  // Partial revokes invalidate a positive-grants-only proof. Hidden or generated
  // keys can make a successful CREATE silently differ from the reviewed definition.
  requireValid(String(info.partial)==='0' && String(info.visible_pk)==='1');
  if (req.action!=='source') requireValid(String(info.foreign_checks)==='1');
  const writing=req.action==='probe'||req.action==='create';
  if (writing) {
    if(req.definition.columns.some(c=>/^timestamp/i.test(c.type))) requireValid(String(info.explicit_timestamps)==='1');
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
  const required=['SELECT','TRIGGER'];
  if(writing) required.push('CREATE');
  if(cycle) required.push('ALTER','INSERT','LOCK TABLES','PROCESS');
  if(req.action==='reference'||(writing && req.definition.foreignKeys.length)) required.push('REFERENCES');
  requireValid(required.every(p=>rights.some(r=>r.privilege===p)));
  return info;
}

// Duplicate secondary keys can produce a warning after an implicit commit. A
// prefix or expression needed to index these types cannot be reproduced either.
function inlineKeys(req:CreateRequest,definition:CreateDefinition) {
  const statements=createStatements('mysql',req,definition);
  const {indexes,primaryKey,columns}=definition;
  const keys=new Set([...primaryKey,...indexes.flatMap(i=>i.columns)]);
  requireValid(statements.indexSql.length===0 && definition.uniqueConstraints.length===0 &&
    new Set(indexes.map(i=>JSON.stringify([i.unique,i.columns]))).size===indexes.length &&
    !columns.some(c=>keys.has(c.name) && /^(?:text|blob|json)$/i.test(c.type)));
  for (const {defaultValue} of columns) {
    // MySQL normalizes negative zero. Its catalog can replace non-BMP defaults
    // with '?' even when SHOW CREATE retains the original bytes in hex.
    if (defaultValue?.kind==='number') requireValid(!/^-0(?:\.0+)?$/.test(defaultValue.value));
    if (defaultValue?.kind==='text') requireValid(!/[\ud800-\udfff]/.test(defaultValue.value));
  }
  return statements;
}

async function missing(db:Connection,req:Extract<CreateRequest,{action:'probe'|'create'}>,cycle=false) {
  const ns=await namespace(db,req,cycle);
  const {database,table,definition}=req;
  requireValid(!(await read(db,'SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_NAME=?',
    [database,table])).length);
  requireValid(!(await read(db,'SELECT 1 FROM information_schema.REFERENTIAL_CONSTRAINTS '+
    'WHERE UNIQUE_CONSTRAINT_SCHEMA=? AND REFERENCED_TABLE_NAME=? LIMIT 1',[database,table])).length);
  const {sql,indexSql}=inlineKeys(req,definition);
  // Foreign key names share the entire schema namespace. The referenced
  // tables may still be absent when previewing a multi-table deployment.
  const names=definition.foreignKeys.map(fk=>fk.name!);
  if(names.length) requireValid(!(await read(db,'SELECT 1 FROM information_schema.REFERENTIAL_CONSTRAINTS '+
    'WHERE CONSTRAINT_SCHEMA=? AND CONSTRAINT_NAME IN ('+names.map(()=>'?').join(',')+') LIMIT 1',
    [database,...names])).length);
  return {kind:'missing' as const,identity:schemaDigest('missing','mysql',ns,database,table,sql,indexSql),sql,indexSql};
}

function catalogDefault(type:string,value:unknown,generated:boolean):CreateDefault|null {
  if(generated) {
    const {sql,precision}=mysqlClock(type);
    requireValid(value===sql);
    return {kind:'clock',value:'CURRENT_TIMESTAMP',precision};
  }
  if (value===null) return null;
  // Never coerce a BIGINT or DECIMAL through a JavaScript number. The shared
  // statement generator then verifies the literal against the exact column type.
  requireValid(typeof value==='string');
  if (/^(?:var)?char\(/i.test(type)) return {kind:'text',value};
  requireValid(/^(?:(?:tinyint|smallint|mediumint|int|bigint)(?: unsigned)?|decimal\(\d+,\d+\))$/i.test(type));
  return {kind:'number',value};
}

async function outgoingKeys(db:Connection,database:string,table:string) {
  // Only outgoing keys belong to this definition. Joining on the name alone
  // would also match an ordinary UNIQUE constraint with the same name.
  const rows=await read(db,'SELECT k.CONSTRAINT_SCHEMA,k.TABLE_SCHEMA,k.TABLE_NAME,k.CONSTRAINT_NAME,k.COLUMN_NAME,'+
    'k.ORDINAL_POSITION,k.POSITION_IN_UNIQUE_CONSTRAINT,k.REFERENCED_TABLE_SCHEMA,k.REFERENCED_TABLE_NAME,'+
    'k.REFERENCED_COLUMN_NAME,r.UNIQUE_CONSTRAINT_SCHEMA,r.UNIQUE_CONSTRAINT_NAME,r.REFERENCED_TABLE_NAME AS PARENT_NAME,'+
    'r.MATCH_OPTION,r.UPDATE_RULE,r.DELETE_RULE,t.ENFORCED FROM information_schema.REFERENTIAL_CONSTRAINTS r '+
    'JOIN information_schema.KEY_COLUMN_USAGE k USING(CONSTRAINT_SCHEMA,CONSTRAINT_NAME,TABLE_NAME) '+
    'JOIN information_schema.TABLE_CONSTRAINTS t USING(CONSTRAINT_SCHEMA,CONSTRAINT_NAME,TABLE_NAME) '+
    "WHERE r.CONSTRAINT_SCHEMA=? AND r.TABLE_NAME=? AND t.CONSTRAINT_TYPE='FOREIGN KEY' "+
    'AND k.REFERENCED_TABLE_NAME IS NOT NULL ORDER BY BINARY k.CONSTRAINT_NAME,k.ORDINAL_POSITION',[database,table]);
  const groups=new Map<string,{fk:CreateForeignKey;parentKey:string}>();
  for(const row of rows) {
    const name=row.CONSTRAINT_NAME;
    const previous=groups.get(name);
    const fk:CreateForeignKey=previous?.fk??{name,table:row.REFERENCED_TABLE_NAME,columns:[],references:[],
      onDelete:row.DELETE_RULE,onUpdate:row.UPDATE_RULE};
    const position=String(fk.columns.length+1);
    requireValid(row.CONSTRAINT_SCHEMA===database && row.TABLE_SCHEMA===database && row.TABLE_NAME===table &&
      row.REFERENCED_TABLE_SCHEMA===database && row.UNIQUE_CONSTRAINT_SCHEMA===database &&
      typeof row.UNIQUE_CONSTRAINT_NAME==='string' && row.UNIQUE_CONSTRAINT_NAME.length>0 &&
      (!previous || previous.parentKey===row.UNIQUE_CONSTRAINT_NAME) &&
      typeof name==='string' && row.MATCH_OPTION==='NONE' && row.ENFORCED==='YES' &&
      fk.table===row.PARENT_NAME && fk.table===row.REFERENCED_TABLE_NAME &&
      fk.onDelete===row.DELETE_RULE && fk.onUpdate===row.UPDATE_RULE &&
      String(row.ORDINAL_POSITION)===position && String(row.POSITION_IN_UNIQUE_CONSTRAINT)===position);
    fk.columns.push(row.COLUMN_NAME);
    fk.references.push(row.REFERENCED_COLUMN_NAME);
    groups.set(name,{fk,parentKey:row.UNIQUE_CONSTRAINT_NAME});
  }
  return [...groups.keys()].sort().map(name=>groups.get(name)!.fk);
}

// SHOW CREATE omits the current schema and the default NO ACTION clauses.
// It retains explicit RESTRICT, even though InnoDB enforces the same policy.
function shownForeignKey(fk:CreateForeignKey) {
  const q=(name:string)=>quoteIdent(name,'mysql');
  return 'CONSTRAINT '+q(fk.name!)+' FOREIGN KEY ('+fk.columns.map(q).join(', ')+') REFERENCES '+
    q(fk.table)+' ('+fk.references.map(q).join(', ')+')'+
    (fk.onDelete==='NO ACTION'?'':' ON DELETE '+fk.onDelete)+
    (fk.onUpdate==='NO ACTION'?'':' ON UPDATE '+fk.onUpdate);
}

async function inspectLocked(db:Connection,req:CreateRequest,empty:boolean) {
  const {database,table}=req;
  const qualified=qualifyTable(table,'mysql',database);
  const q=(name:string)=>quoteIdent(name,'mysql');
  const args=[database,table];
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
  const columns:CreateDefinition['columns']=raw.map(c=>{
    requireValid(typeof c.EXTRA==='string' && !c.COLUMN_COMMENT && !c.GENERATION_EXPRESSION &&
      (c.IS_NULLABLE==='YES'||c.IS_NULLABLE==='NO') &&
      (c.CHARACTER_SET_NAME===null || (c.CHARACTER_SET_NAME===mysql.charset && c.COLLATION_NAME===mysql.collation)));
    const type=String(c.COLUMN_TYPE);
    if(/^timestamp/i.test(type))requireValid(String(info.explicit_timestamps)==='1');
    const generated=c.EXTRA.startsWith('DEFAULT_GENERATED');
    const update=c.EXTRA.includes('on update ');
    const extra=[...(generated?['DEFAULT_GENERATED']:[]),...(update?['on update '+mysqlClock(type).sql]:[])].join(' ');
    requireValid(c.EXTRA===extra);
    return {name:String(c.COLUMN_NAME),type,nullable:c.IS_NULLABLE==='YES',
      defaultValue:catalogDefault(type,c.COLUMN_DEFAULT,generated),...(update?{updateClock:true as const}:{})};
  });
  const keys=await read(db,'SELECT INDEX_NAME,COLUMN_NAME,SEQ_IN_INDEX,NON_UNIQUE,COLLATION,SUB_PART,INDEX_TYPE,'+
    'IS_VISIBLE,EXPRESSION,COMMENT,INDEX_COMMENT FROM information_schema.STATISTICS '+
    'WHERE TABLE_SCHEMA=? AND TABLE_NAME=? ORDER BY INDEX_NAME,SEQ_IN_INDEX',args);
  const groups=new Map<string,CreateDefinition['indexes'][number]>();
  for (const k of keys) {
    const name=k.INDEX_NAME;
    const unique=String(k.NON_UNIQUE)==='0';
    const index:CreateDefinition['indexes'][number]=groups.get(name)??{name,unique,columns:[]};
    requireValid(typeof name==='string' && typeof k.COLUMN_NAME==='string' &&
      String(k.SEQ_IN_INDEX)===String(index.columns.length+1) && index.unique===unique &&
      (unique || (name!=='PRIMARY' && String(k.NON_UNIQUE)==='1')) &&
      k.COLLATION==='A' && k.SUB_PART===null && k.INDEX_TYPE==='BTREE' && k.IS_VISIBLE==='YES' &&
      k.EXPRESSION===null && k.COMMENT==='' && k.INDEX_COMMENT==='');
    index.columns.push(k.COLUMN_NAME);
    groups.set(name,index);
  }
  const primaryKey=groups.get('PRIMARY')?.columns??[];
  groups.delete('PRIMARY');
  requireValid(!(await read(db,'SELECT 1 FROM information_schema.TRIGGERS '+
    'WHERE EVENT_OBJECT_SCHEMA=? AND EVENT_OBJECT_TABLE=? LIMIT 1',args)).length);
  // Only accept DDL reproduced exactly from the proven metadata. Never execute SHOW CREATE text.
  const [ddl]=await db.query<RowDataPacket[]>('SHOW CREATE TABLE '+qualified);
  const actual=ddl[0]?.['Create Table'];
  requireValid(typeof actual==='string');
  // Preserve every UNIQUE key's relative order from SHOW CREATE. Even with a
  // primary key, changing the first conflict can redirect ON DUPLICATE KEY UPDATE.
  const ordered=[...groups.values()].map(index=>{
    const clause=(index.unique?'UNIQUE KEY ':'KEY ')+q(index.name)+' ('+index.columns.map(q).join(',')+')';
    const position=actual.indexOf('\n  '+clause);
    requireValid(position>=0);
    return {index,clause,position};
  }).sort((a,b)=>a.position-b.position);
  const unique=ordered.filter(item=>item.index.unique).map(item=>item.index);
  const ordinary=[...groups.values()].filter(index=>!index.unique)
    .sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);
  const indexes=[...unique,...ordinary];
  const foreignKeys=await outgoingKeys(db,database,table);
  const definition:CreateDefinition={columns,primaryKey,indexes,uniqueConstraints:[],foreignKeys,mysql};
  const statements=inlineKeys(req,definition);
  const lines=actual.split('\n');
  const parts=columns.map((c,i)=>{
    const head=q(c.name)+' '+c.type;
    // SHOW CREATE can repeat the verified table collation on character columns.
    const collate=' COLLATE '+mysql.collation;
    const repeated=raw[i].CHARACTER_SET_NAME===mysql.charset && lines[i+1]?.startsWith('  '+head+collate);
    const suffix=c.defaultValue?.kind==='clock'?' DEFAULT '+mysqlClock(c.type).sql:
      c.defaultValue!==null?" DEFAULT '"+c.defaultValue.value.replaceAll("'","''")+"'":
      c.nullable&&!/^(?:text|blob|json)$/i.test(c.type)?' DEFAULT NULL':'';
    const nullable=c.nullable?(/^timestamp/i.test(c.type)?' NULL':''):' NOT NULL';
    return head+(repeated?collate:'')+nullable+suffix+(c.updateClock?' ON UPDATE '+mysqlClock(c.type).sql:'');
  });
  if (primaryKey.length) parts.push('PRIMARY KEY ('+primaryKey.map(q).join(',')+')');
  parts.push(...ordered.map(i=>i.clause));
  const constraints=foreignKeys.map(fk=>{
    const clause=shownForeignKey(fk);
    const position=actual.indexOf('\n  '+clause);
    requireValid(position>=0);
    return {clause,position};
  }).sort((a,b)=>a.position-b.position);
  parts.push(...constraints.map(c=>c.clause));
  const expected='CREATE TABLE '+q(table)+' (\n  '+parts.join(',\n  ')+'\n) ENGINE=InnoDB DEFAULT CHARSET='+mysql.charset;
  requireValid(actual===expected || actual===expected+' COLLATE='+mysql.collation);
  const identity=schemaDigest('mysql',info.server_id,database,table);
  const revision=schemaDigest(identity,definition,actual,statements);
  return {identity,revision,definition};
}

async function verifyParents(db:Connection,req:{database:string;parents:CreateParent[]}) {
  for(const parent of req.parents) {
    // Only a separately reviewed, revision-bound parent may already have rows.
    requireValid(parent.kind==='created'||parent.kind==='existing');
    const actual=await inspectLocked(db,{action:'reference',database:req.database,table:parent.table},parent.kind==='created');
    requireValid(parent.identity===actual.identity && isDeepStrictEqual(parent.definition,actual.definition));
    if(parent.kind==='existing') requireValid(parent.revision===actual.revision);
  }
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
    if (req.action==='source'||req.action==='reference') {
      await db.query('START TRANSACTION READ ONLY');
      const source=await inspectLocked(db,req,false);
      await db.rollback();
      requireValid(!lost);
      signal.throwIfAborted();
      return {kind:req.action,...source};
    }
    const proof=await missing(db,req);
    requireValid(!lost);
    signal.throwIfAborted();
    if (req.action==='probe') return proof;
    requireValid(req.expected===proof.identity && req.sql===proof.sql && isDeepStrictEqual(req.indexSql,proof.indexSql));
    // CREATE implicitly commits. Check the whole parent set on both sides of
    // that boundary and never report success if the second read is ambiguous.
    if(req.parents.length){
      await db.query('START TRANSACTION READ ONLY');
      await verifyParents(db,req);
      await db.rollback();
      requireValid(!lost);
      signal.throwIfAborted();
    }
    submitted=true;
    const [result]=await db.query<ResultSetHeader>({sql:proof.sql,timeout:30000});
    requireValid(!lost && result.warningStatus===0);
    await db.query('START TRANSACTION READ ONLY');
    const after=await inspectLocked(db,req,true);
    await verifyParents(db,req);
    await db.rollback();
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

async function generation(db:Connection,database:string,table:string,absent=false) {
  const name=innodbName(database,table);
  const ids=await read(db,'SELECT NAME,CAST(TABLE_ID AS CHAR) AS generation FROM information_schema.INNODB_TABLES '+
    'WHERE NAME=?',[name]);
  if(absent) {
    requireValid(!ids.length && !(await read(db,'SELECT 1 FROM information_schema.INNODB_FOREIGN WHERE REF_NAME=? LIMIT 1',[name])).length);
    return '';
  }
  requireValid(ids.length===1 && ids[0].NAME===name && /^[1-9]\d*$/.test(ids[0].generation));
  return String(ids[0].generation);
}

// MySQL commits each DDL independently. Never drop a previously created table
// or retry a statement whose acknowledgement could have been lost.
export async function mysqlSchemaCycle(options:ConnectionOptions,req:CycleRequest,signal:AbortSignal):Promise<CycleResult> {
  const {database,members}=req;
  const statuses:Extract<CycleResult,{kind:'partial'}>['statuses']=Array(2*members.length).fill('not-run');
  let step=0,lost=false;
  const db=await mysql.createConnection({...options,database,multipleStatements:false}).catch(()=>{throw Error(unavailable);});
  const cancel=()=>db.destroy();
  db.on('error',()=>{lost=true;});
  db.on('end',()=>{lost=true;});
  signal.addEventListener('abort',cancel,{once:true});
  const check=()=>{signal.throwIfAborted();requireValid(!lost);};
  const ddl=async(sql:string)=>{
    check();
    statuses[step]='unknown';
    const [result]=await db.query<ResultSetHeader>({sql,timeout:30000});
    check();
    requireValid(result.warningStatus===0);
  };
  const applied=()=>{check();statuses[step++]='applied';};
  const probe=async({table,definition,expected}:CycleMember)=>{
    check();
    const proof=await missing(db,{action:'probe',database,table,definition},true);
    requireValid(proof.identity===expected);
    await generation(db,database,table,true);
  };
  try {
    check();
    await db.query('SET SESSION lock_wait_timeout=10, SESSION innodb_lock_wait_timeout=10, SESSION sql_quote_show_create=1');
    for(const member of members) await probe(member);
    check();
    if(req.action==='probe')return {kind:'ready'};

    const names=new Set(members.map(m=>m.table));
    const generations=new Map<string,string>();
    const verifyId=async(table:string,changed=false)=>{
      const current=await generation(db,database,table);
      requireValid(changed || !generations.has(table) || current===generations.get(table));
      generations.set(table,current);
    };
    const parents=async()=>{
      await verifyParents(db,req);
      for(const p of req.parents)await verifyId(p.table);
    };
    const inspect=async({table,definition}:CycleMember,complete:boolean,changed=false)=>{
      check();
      const actual=await inspectLocked(db,{action:'reference',database,table},true);
      const wanted=complete?definition:{...definition,foreignKeys:definition.foreignKeys.filter(k=>
        k.table===table || !names.has(k.table))};
      requireValid(isDeepStrictEqual(actual.definition,wanted));
      await verifyId(table,changed);
      return {table,identity:actual.identity,definition:actual.definition,rows:0 as const};
    };

    for(const member of members) {
      // Recheck absence after previous implicit commits. The CREATE has no
      // IF NOT EXISTS, so losing a race must stop the whole group.
      await probe(member);
      if(req.parents.length) {
        await db.query('START TRANSACTION READ ONLY');
        await parents();
        await db.rollback();
      }
      await ddl(member.sql);
      await db.query('START TRANSACTION READ ONLY');
      await inspect(member,false);
      await parents();
      await db.rollback();
      applied();
    }
    // ALTER can release table locks. Reacquire and recheck the entire set
    // before every ALTER. START TRANSACTION would release these locks.
    const locked=[...members.map(m=>qualifyTable(m.table,'mysql',database)+' WRITE'),
      ...req.parents.map(p=>qualifyTable(p.table,'mysql',database)+' READ')];
    check();
    await db.query('SET SESSION autocommit=0');
    const tables=[];
    for(const [index,member] of members.entries()) {
      check();
      await db.query({sql:'LOCK TABLES '+locked.join(', '),timeout:15000});
      await parents();
      for(const [i,m] of members.entries())await inspect(m,i<index);
      requireValid(member.alterSql);
      await ddl(member.alterSql);
      // InnoDB may rebuild this table (new TABLE_ID). Every other
      // generation and every external parent must remain unchanged.
      await parents();
      for(const [i,m] of members.entries()) {
        const result=await inspect(m,i<=index,i===index);
        if(i===index)tables.push(result);
      }
      applied();
    }
    return {kind:'created',tables};
  } catch {
    if(req.action==='probe') {
      signal.throwIfAborted();
      throw Error(unavailable);
    }
    if(statuses[step]==='not-run')statuses[step]='failed';
    return {kind:'partial',statuses};
  } finally {
    signal.removeEventListener('abort',cancel);
    // This private connection owns all the locks, no pooled session is reused.
    db.destroy();
  }
}
