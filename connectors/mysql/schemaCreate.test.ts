import {createRequire} from 'node:module';
import {afterEach,expect,it,vi} from 'vitest';
import type {ConnectionConfig} from '../../sdk/driver';
import {MysqlAdapter} from '../../drivers/mysql/adapter';
import type {CreateDefinition,SqlSchemaCreate} from '../../drivers/schemaCreate';
import type {SqlSchemaCycle} from '../../drivers/schemaCycle';

const native=createRequire(new URL('../../drivers/mysql/adapter.ts', import.meta.url))('mysql2/promise');
const table={database:'shop',table:'items'};
const definition={columns:[{name:'id',type:'int',nullable:false,defaultValue:null}],primaryKey:['id'],indexes:[],uniqueConstraints:[],foreignKeys:[],
  mysql:{charset:'utf8mb4',collation:'utf8mb4_bin'}};
const signal=new AbortController().signal;
const probe={...table,action:'probe' as const,definition};
const indexed={...definition,columns:['id','slot','catalog'].map(name=>({name,type:'int',nullable:false,defaultValue:null})),
  indexes:[{name:'Z_slot',columns:['slot','id'],unique:false},{name:'a_catalog',columns:['catalog'],unique:false}]};
const source={...table,action:'source' as const};
const reference={action:'reference' as const,database:table.database,table:'parents'};
function ordinaryCatalog() {
  const key=(INDEX_NAME:string,COLUMN_NAME:string,SEQ_IN_INDEX=1)=>({
    INDEX_NAME,COLUMN_NAME,SEQ_IN_INDEX,NON_UNIQUE:INDEX_NAME==='PRIMARY'?0:1,COLLATION:'A',SUB_PART:null,
    INDEX_TYPE:'BTREE',EXPRESSION:null,IS_VISIBLE:'YES',COMMENT:'',INDEX_COMMENT:'',
  });
  return {
    foreign:[] as Record<string,unknown>[],
    columns:['id','slot','catalog'].map((COLUMN_NAME):Record<string,unknown>=>({COLUMN_NAME,COLUMN_TYPE:'int',IS_NULLABLE:'NO',
      COLUMN_DEFAULT:null,EXTRA:'',COLUMN_COMMENT:'',CHARACTER_SET_NAME:null,COLLATION_NAME:null,GENERATION_EXPRESSION:''})),
    keys:[key('PRIMARY','id'),key('a_catalog','catalog'),key('Z_slot','slot'),key('Z_slot','id',2)],
    ddl:'CREATE TABLE `items` (\n  `id` int NOT NULL,\n  `slot` int NOT NULL,\n  `catalog` int NOT NULL,\n  '+
      'PRIMARY KEY (`id`),\n  KEY `a_catalog` (`catalog`),\n  KEY `Z_slot` (`slot`,`id`)\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin',
  };
}
function fixture(readOnly=false){
  const adapter=new MysqlAdapter({type:'mysql',readOnly} as ConnectionConfig,'127.0.0.1',0);
  Object.assign(adapter,{pool:{},controlOptions:{}});
  const options={available:true,occupied:false,warning:false,server:'a',lost:false,partial:0,visible:1,generated:0,
    canCreate:true,references:true,foreignChecks:1,collision:'',incoming:false,parentHasRows:false,afterWrite:()=>{},
    mode:'ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION',innodbStrict:1,requirePk:0,explicit:1};
  const catalog=ordinaryCatalog(),parent=ordinaryCatalog();
  parent.ddl=parent.ddl.replace('`items`','`parents`').replace('KEY `Z_slot`','UNIQUE KEY `Z_slot`');
  for(const k of parent.keys)if(k.INDEX_NAME==='Z_slot')k.NON_UNIQUE=0;
  const run=vi.fn(async(input:string|{sql:string},args:string[]=[])=>{
    const sql=typeof input==='string'?input:input.sql;
    const isParent=args[1]==='parents'||sql.includes('`shop`.`parents`');
    const current=isParent?parent:catalog;
    if(sql.startsWith('SET ')){
      if(/sql_mode|innodb_strict_mode|sql_require_primary_key|foreign_key_checks/i.test(sql))throw Error('Unexpected SET');
      return [[]];
    }
    if(sql.includes('SCHEMA_PRIVILEGES'))return [options.available?[{privilege:'SELECT'},{privilege:'TRIGGER'},
      ...(options.canCreate?[{privilege:'CREATE'}]:[]),
      ...(options.references?[{privilege:'REFERENCES'}]:[])]:[]];
    if(sql.includes('information_schema.SCHEMATA'))return [[{server_id:options.server,db_name:'shop',fold:1,
      partial:options.partial,visible_pk:options.visible,automatic_pk:options.generated,
      sql_modes:sql.includes('@@SESSION.sql_mode')?options.mode:undefined,
      foreign_checks:sql.includes('@@SESSION.foreign_key_checks')?options.foreignChecks:undefined,
      explicit_timestamps:sql.includes('@@SESSION.explicit_defaults_for_timestamp')?options.explicit:undefined,
      innodb_strict:sql.includes('@@SESSION.innodb_strict_mode')?options.innodbStrict:undefined,
      require_pk:sql.includes('@@SESSION.sql_require_primary_key')?options.requirePk:undefined}]];
    if(sql==='START TRANSACTION READ ONLY'||sql.startsWith('SELECT 1 FROM `shop`.`items` LIMIT ')||
       sql==='SELECT 1 FROM `shop`.`parents` LIMIT 0')return [[]];
    if(sql==='SELECT 1 FROM `shop`.`parents` LIMIT 1')return [options.parentHasRows?[{'1':1}]:[]];
    if(sql.includes('information_schema.COLLATIONS'))return [[{TABLE_SCHEMA:'shop',TABLE_NAME:isParent?'parents':'items',
      collation_name:'utf8mb4_bin',charset_name:'utf8mb4'}]];
    if(sql.includes('information_schema.COLUMNS'))return [current.columns];
    if(sql.includes('information_schema.STATISTICS'))return [current.keys];
    if(sql.includes('information_schema.TRIGGERS'))return [[]];
    if(sql.startsWith('SHOW CREATE TABLE `shop`.'))return [[{'Create Table':current.ddl}]];
    if(sql.includes('information_schema.TABLES'))return [options.occupied?[{TABLE_NAME:'items'}]:[]];
    if(sql.includes('information_schema.REFERENTIAL_CONSTRAINTS')){
      if(sql.includes('information_schema.KEY_COLUMN_USAGE'))return [current.foreign];
      if(sql.includes('CONSTRAINT_NAME IN'))return [args.slice(1).some(n=>n.toLowerCase()===options.collision)?[{}]:[]];
      return [options.incoming?[{}]:[]];
    }
    if(sql.startsWith('CREATE TABLE')) {
      if(options.lost)throw Error('private server details');
      options.afterWrite();
      return [{warningStatus:Number(options.warning)}];
    }
    throw Error('native private error');
  });
  const connection={on:vi.fn(),execute:run,query:run,rollback:vi.fn(),destroy:vi.fn()};
  vi.spyOn(native,'createConnection').mockResolvedValue(connection);
  const call=adapter.capabilities['sql.schema-create'] as SqlSchemaCreate;
  return {adapter,options,catalog,parent,call,run,writes:()=>run.mock.calls.filter(([input])=>(typeof input==='string'?input:input.sql).startsWith('CREATE TABLE'))};
}
afterEach(()=>vi.restoreAllMocks());

async function cycleFixture() {
  const f=fixture();
  const names=['items','parents'];
  const catalog=[f.catalog,f.parent];
  const state={omit:'',disabled:false,locks:0,created:0,alters:0,stopOn:'',orphan:false,rows:false,
    generation:[0,0],onLock:()=>{},onAlter:()=>{}};
  const original=f.run.getMockImplementation()!;
  f.run.mockImplementation(async(input,args=[])=>{
    const sql=typeof input==='string'?input:input.sql;
    if(sql.includes('SCHEMA_PRIVILEGES')) return [[...['CREATE','ALTER','TRIGGER','LOCK TABLES','SELECT','PROCESS',
      'REFERENCES','INSERT'].filter(p=>p!==state.omit).map(privilege=>({privilege}))]];
    if(sql.includes('INNODB_FOREIGN'))return [state.orphan?[{}]:[]];
    if(sql.includes('INNODB_TABLES')) {
      if(state.disabled)throw Error('private-account');
      const index=names.findIndex(t=>'shop/'+t===args[0]);
      const id=state.generation[index];
      return [id?[{NAME:args[0],generation:String(id)}]:[]];
    }
    if(sql.startsWith('LOCK TABLES')) {
      if(state.created!==2 || !names.every(name=>sql.includes('`shop`.`'+name+'` WRITE')))throw Error();
      state.locks++;
      state.onLock();
      return [[]];
    }
    if(sql==='UNLOCK TABLES'||sql==='COMMIT')return [[]];
    if(sql.startsWith('CREATE TABLE')) {
      const n=state.created++;
      state.generation[n]=10+n;
      if(state.stopOn==='create-'+n)throw Error('private-account');
    }
    if(sql.startsWith('SELECT 1 FROM `shop`.') && state.locks && state.rows)return [[{'1':1}]];
    if(sql.startsWith('ALTER TABLE')) {
      const n=state.alters++,t=names[n],other=names[1-n];
      if(!state.locks || !sql.startsWith('ALTER TABLE `shop`.`'+t+'` ADD CONSTRAINT `fk_'+t+'`'))throw Error();
      if(state.stopOn==='alter-'+n)throw Error('private-account');
      state.generation[n]+=10;
      catalog[n].foreign=[{CONSTRAINT_SCHEMA:'shop',TABLE_SCHEMA:'shop',TABLE_NAME:t,UNIQUE_CONSTRAINT_SCHEMA:'shop',
        REFERENCED_TABLE_SCHEMA:'shop',ENFORCED:'YES',MATCH_OPTION:'NONE',ORDINAL_POSITION:1,POSITION_IN_UNIQUE_CONSTRAINT:1,
        CONSTRAINT_NAME:'fk_'+t,REFERENCED_TABLE_NAME:other,PARENT_NAME:other,UNIQUE_CONSTRAINT_NAME:'PRIMARY',
        DELETE_RULE:'NO ACTION',UPDATE_RULE:'NO ACTION',COLUMN_NAME:'catalog',REFERENCED_COLUMN_NAME:'id'}];
      catalog[n].ddl=catalog[n].ddl.replace('\n) ENGINE=',',\n  CONSTRAINT `fk_'+t+
        '` FOREIGN KEY (`catalog`) REFERENCES `'+other+'` (`id`)\n) ENGINE=');
      state.onAlter();
      return [{warningStatus:0}];
    }
    return original(input,args);
  });
  const cycle=f.adapter.capabilities['sql.schema-cycle'] as SqlSchemaCycle;
  const members=await Promise.all(names.map(async(t,i)=>{
    const other=names[1-i];
    const base={...indexed,indexes:indexed.indexes.map(k=>({...k,unique:i===1 && k.name==='Z_slot'}))};
    const definition:CreateDefinition={...base,foreignKeys:[{name:'fk_'+t,columns:['catalog'],table:other,
      references:['id'],onDelete:'NO ACTION',onUpdate:'NO ACTION'}]};
    const empty=await f.call({...probe,table:t,definition:base},signal);
    const final=await f.call({...probe,table:t,definition},signal);
    if (empty.kind!=='missing'||final.kind!=='missing') throw Error();
    return {table:t,definition,expected:final.identity,sql:empty.sql,indexSql:[],alterSql:'ALTER TABLE `shop`.`'+t+
      '` ADD CONSTRAINT `fk_'+t+'` FOREIGN KEY (`catalog`) REFERENCES `shop`.`'+other+
      '` (`id`) ON DELETE NO ACTION ON UPDATE NO ACTION'};
  }));
  const review={action:'probe' as const,database:'shop',members};
  const create={...review,action:'create' as const,parents:[]};
  return {f,cycle,state,review,create};
}

it('only advertises cycle creation on writable MySQL and rechecks privileges, names and DDL before writes',async()=>{
  expect(fixture(true).adapter.capabilities['sql.schema-cycle']).toBeUndefined();
  const {f,cycle,state,review,create}=await cycleFixture();
  expect(await cycle(review,signal)).toEqual({kind:'ready'});
  for(const omit of ['ALTER','LOCK TABLES','INSERT','CREATE','REFERENCES','PROCESS']) {
    state.omit=omit;
    await expect(cycle(review,signal)).rejects.toThrow();
  }
  state.omit='';
  state.disabled=true;
  await expect(cycle(review,signal)).rejects.toThrow(/^无法核实/);
  state.disabled=false;
  state.orphan=true;
  await expect(cycle(review,signal)).rejects.toThrow();
  state.orphan=false;
  f.options.occupied=true;
  await expect(cycle(review,signal)).rejects.toThrow();
  f.options.occupied=false;
  f.options.foreignChecks=0;
  await expect(cycle(review,signal)).rejects.toThrow();
  f.options.foreignChecks=1;
  const changed=structuredClone(create);
  changed.members[1].alterSql+='; DROP TABLE x';
  await expect(cycle(changed,signal)).rejects.toThrow();
  const stale=structuredClone(create);
  stale.members[1].expected='c'.repeat(64);
  expect(await cycle(stale,signal)).toEqual({kind:'partial',statuses:['failed','not-run','not-run','not-run']});
  expect(state.created+state.alters).toBe(0);
});

it('checks all tables while locked and accepts the new InnoDB generation only for the altered member',async()=>{
  const {cycle,state,create}=await cycleFixture();
  expect(await cycle(create,signal)).toMatchObject({kind:'created',tables:create.members.map(m=>({
    table:m.table,definition:m.definition,rows:0,identity:expect.stringMatching(/^[a-f0-9]{64}$/),
  }))});
  expect(state.generation).toEqual([20,21]);
  expect(state.locks).toBe(2);
});

it('reacquires and checks locks after each implicit ALTER commit before touching the next table',async()=>{
  const {cycle,state,create}=await cycleFixture();
  state.onLock=()=>{if(state.locks===2)state.generation[1]++;};
  expect(await cycle(create,signal)).toEqual({kind:'partial',statuses:['applied','applied','applied','failed']});
  expect(state.alters).toBe(1);
});

it.each(['row','same-named table'])('stops before ALTER if a %s appeared before obtaining the write locks',async why=>{
  const {cycle,state,create}=await cycleFixture();
  state.onLock=()=>{if(why==='row')state.rows=true;else state.generation[1]++;};
  expect(await cycle(create,signal)).toEqual({kind:'partial',statuses:['applied','applied','failed','not-run']});
  expect(state.alters).toBe(0);
});

it('stops when another table generation changes during ALTER',async()=>{
  const {cycle,state,create}=await cycleFixture();
  state.onAlter=()=>state.generation[1]++;
  expect(await cycle(create,signal)).toEqual({kind:'partial',statuses:['applied','applied','unknown','not-run']});
  expect(state.alters).toBe(1);
});

it.each(['create-1','alter-1','cancel'])('reports the committed prefix and never drops tables on %s',async when=>{
  const {cycle,state,create,f}=await cycleFixture();
  const stop=new AbortController();
  if(when==='cancel')state.onAlter=()=>stop.abort();
  else state.stopOn=when;
  const statuses=when==='cancel'?['applied','applied','unknown','not-run']:
    when==='create-1'?['applied','unknown','not-run','not-run']:['applied','applied','applied','unknown'];
  expect(await cycle(create,stop.signal)).toEqual({kind:'partial',statuses});
  expect(f.run.mock.calls.map(([sql])=>typeof sql==='string'?sql:sql.sql).join('\n')).not.toMatch(/DROP TABLE|SET .*foreign_key_checks/i);
});

const child:CreateDefinition={...indexed,foreignKeys:[
  {name:'Z_pair',columns:['slot','id'],table:'parents',references:['slot','id'],onDelete:'NO ACTION',onUpdate:'RESTRICT'},
  {name:'a_self',columns:['catalog'],table:'items',references:['id'],onDelete:'CASCADE',onUpdate:'NO ACTION'},
]};
function foreignFixture(){
  const f=fixture();
  const {catalog}=f;
  const row={CONSTRAINT_SCHEMA:'shop',TABLE_SCHEMA:'shop',TABLE_NAME:'items',UNIQUE_CONSTRAINT_SCHEMA:'shop',
    REFERENCED_TABLE_SCHEMA:'shop',ENFORCED:'YES',MATCH_OPTION:'NONE',ORDINAL_POSITION:1,POSITION_IN_UNIQUE_CONSTRAINT:1};
  const pair={...row,CONSTRAINT_NAME:'Z_pair',REFERENCED_TABLE_NAME:'parents',PARENT_NAME:'parents',
    UNIQUE_CONSTRAINT_NAME:'Z_slot',DELETE_RULE:'NO ACTION',UPDATE_RULE:'RESTRICT'};
  catalog.foreign=[
    {...pair,COLUMN_NAME:'slot',REFERENCED_COLUMN_NAME:'slot'},
    {...pair,COLUMN_NAME:'id',REFERENCED_COLUMN_NAME:'id',ORDINAL_POSITION:2,POSITION_IN_UNIQUE_CONSTRAINT:2},
    {...row,CONSTRAINT_NAME:'a_self',COLUMN_NAME:'catalog',REFERENCED_COLUMN_NAME:'id',
      REFERENCED_TABLE_NAME:'items',PARENT_NAME:'items',UNIQUE_CONSTRAINT_NAME:'PRIMARY',DELETE_RULE:'CASCADE',UPDATE_RULE:'NO ACTION'},
  ];
  catalog.ddl=catalog.ddl.replace('\n) ENGINE=',',\n  '+
    'CONSTRAINT `a_self` FOREIGN KEY (`catalog`) REFERENCES `items` (`id`) ON DELETE CASCADE,\n  '+
    'CONSTRAINT `Z_pair` FOREIGN KEY (`slot`, `id`) REFERENCES `parents` (`slot`, `id`) ON UPDATE RESTRICT\n) ENGINE=');
  async function plan(kind:'created'|'existing'='created'){
    const result=await f.call({...probe,definition:child},signal);
    if(result.kind!=='missing')throw Error('Missing probe');
    const parent=await f.call(kind==='created'?{...source,table:'parents'}:reference,signal);
    if(parent.kind!=='source'&&parent.kind!=='reference')throw Error('Missing parent');
    const proof={table:'parents',identity:parent.identity,definition:parent.definition};
    return {...table,action:'create' as const,definition:child,expected:result.identity,sql:result.sql,indexSql:result.indexSql,
      parents:[kind==='created'?{...proof,kind}:{...proof,kind,revision:parent.revision}]};
  }
  return {...f,plan};
}

it('reconstructs same-schema foreign keys by name, preserving column order and the two NO ACTION omissions',async()=>{
  const {call,plan,run,writes,options}=foreignFixture();
  options.incoming=true; // An existing source, including a parent, may have incoming references.
  expect(await call(source,signal)).toMatchObject({kind:'source',definition:child});
  options.incoming=false;
  const req=await plan();
  expect(req.sql).toContain('CONSTRAINT `Z_pair` FOREIGN KEY (`slot`, `id`) REFERENCES `shop`.`parents` (`slot`, `id`) '+
    'ON DELETE NO ACTION ON UPDATE RESTRICT, CONSTRAINT `a_self` FOREIGN KEY (`catalog`) REFERENCES `shop`.`items` (`id`) '+
    'ON DELETE CASCADE ON UPDATE NO ACTION');
  const parentReads=()=>run.mock.calls.filter(([sql])=>sql==='SHOW CREATE TABLE `shop`.`parents`').length;
  expect(parentReads()).toBe(1); // The probe did not require the missing parent.
  expect(await call(req,signal)).toMatchObject({kind:'created',rows:0,definition:child});
  expect(parentReads()).toBe(3);
  expect(writes()).toHaveLength(1);
});

it('refuses cross-database, ambiguous, unsupported and mismatched foreign-key metadata',async()=>{
  const {catalog,call,writes}=foreignFixture();
  const part=catalog.foreign[1];
  for(const change of [
    {REFERENCED_TABLE_SCHEMA:'other'}, {UNIQUE_CONSTRAINT_SCHEMA:'other'}, {TABLE_SCHEMA:'other'},
    {PARENT_NAME:'other'}, {UNIQUE_CONSTRAINT_NAME:null}, {UNIQUE_CONSTRAINT_NAME:'other'}, {MATCH_OPTION:'FULL'}, {ENFORCED:'NO'},
    {DELETE_RULE:'SET DEFAULT'}, {UPDATE_RULE:'CASCADE'}, {ORDINAL_POSITION:3},
    {POSITION_IN_UNIQUE_CONSTRAINT:1}, {COLUMN_NAME:'slot'}, {REFERENCED_COLUMN_NAME:'slot'},
  ]){
    catalog.foreign[1]={...part,...change};
    await expect(call(source,signal)).rejects.toThrow();
  }
  catalog.foreign[1]=part;
  const ddl=catalog.ddl;
  for(const invalid of [ddl.replace('ON UPDATE RESTRICT','ON UPDATE CASCADE'),
    ddl.replace('REFERENCES `parents`','REFERENCES `other`.`parents`'),ddl.replace('ON UPDATE RESTRICT','ON DELETE NO ACTION ON UPDATE RESTRICT')]){
    catalog.ddl=invalid;
    await expect(call(source,signal)).rejects.toThrow();
  }
  catalog.ddl=ddl;
  expect(await call(source,signal)).toMatchObject({definition:child});
  expect(writes()).toHaveLength(0);
});

it('rechecks constraint names, incoming references, session checks and REFERENCES grants at preview and write',async()=>{
  const {call,options,plan,writes}=foreignFixture();
  const req=await plan();
  const normal={...options};
  for(const change of [{collision:'z_pair'},{collision:'a_self'},{incoming:true},{references:false},{foreignChecks:0}]){
    Object.assign(options,normal,change);
    await expect(call({...probe,definition:child},signal)).rejects.toThrow();
    await expect(call(req,signal)).rejects.toThrow();
  }
  expect(writes()).toHaveLength(0);
});

it('reads an existing parent without CREATE but requires REFERENCES, checked foreign keys and a valid definition',async()=>{
  const {call,options,parent,writes,run}=fixture();
  options.canCreate=false;
  options.parentHasRows=true;
  const snapshot=await call({...source,table:'parents'},signal);
  run.mockClear();
  expect(await call(reference,signal)).toEqual({...snapshot,kind:'reference'});
  const statements=run.mock.calls.map(([input])=>typeof input==='string'?input:input.sql);
  expect(statements).toContain('START TRANSACTION READ ONLY');
  expect(statements).toContain('SELECT 1 FROM `shop`.`parents` LIMIT 0');
  for(const sql of statements) expect(sql).toMatch(/^(?:SET SESSION lock_wait_timeout=10, SESSION sql_quote_show_create=1$|START TRANSACTION READ ONLY$|SELECT |SHOW CREATE TABLE |WITH principals\()/);
  await expect(call({...reference,definition} as never,signal)).rejects.toThrow();
  options.references=false;
  await expect(call(reference,signal)).rejects.toThrow();
  expect(await call({...source,table:'parents'},signal)).toEqual(snapshot);
  options.references=true;
  options.foreignChecks=0;
  await expect(call(reference,signal)).rejects.toThrow();
  options.foreignChecks=1;
  parent.ddl+=' COMMENT=\'unverified\'';
  await expect(call(reference,signal)).rejects.toThrow();
  expect(writes()).toHaveLength(0);
});

it('allows rows only for an explicitly existing parent and rejects untyped, missing or stale proofs before DDL',async()=>{
  const {call,plan,run,writes,options}=foreignFixture();
  options.parentHasRows=true;
  const req=await plan('existing');
  const {identity,definition,table}=req.parents[0];
  const legacy={identity,definition,table};
  for(const proof of [legacy,{...legacy,kind:'existing'}, {...legacy,kind:'created',revision:'c'.repeat(64)},
    {...req.parents[0],identity:'b'.repeat(64)}, {...req.parents[0],revision:'c'.repeat(64)}]){
    await expect(call({...req,parents:[proof]} as never,signal)).rejects.toThrow();
  }
  expect(writes()).toHaveLength(0);
  run.mockClear();
  expect(await call(req,signal)).toMatchObject({kind:'created',definition:child,rows:0});
  const reads=run.mock.calls.filter(([sql])=>sql==='SELECT 1 FROM `shop`.`parents` LIMIT 0');
  expect(reads).toHaveLength(2);
  expect(writes()).toHaveLength(1);
});

it.each(['before','after'])('verifies an existing parent revision %s CREATE even when the normalized definition is unchanged',async when=>{
  const {call,plan,parent,writes,options}=foreignFixture();
  const req=await plan('existing');
  const change=()=>{parent.ddl=parent.ddl.replace(' COLLATE=utf8mb4_bin','');};
  if(when==='before')change();
  else options.afterWrite=change;
  await expect(call(req,signal)).rejects.toThrow(when==='before'?/^无法核实 MySQL/:/^提交结果未知/);
  const current=await call(reference,signal);
  if(current.kind!=='reference'||req.parents[0].kind!=='existing')throw Error('Missing parent reference');
  expect(current.identity).toBe(req.parents[0].identity);
  expect(current.definition).toEqual(req.parents[0].definition);
  expect(current.revision).not.toBe(req.parents[0].revision);
  expect(writes()).toHaveLength(when==='before'?0:1);
});

it.each(['before','after'])('requires an empty deployment parent %s CREATE without requiring the source to be empty',async when=>{
  const {call,plan,run,writes,options}=foreignFixture();
  options.parentHasRows=true;
  const req=await plan();
  if(when==='after'){
    options.parentHasRows=false;
    options.afterWrite=()=>{options.parentHasRows=true;};
  }
  await expect(call(req,signal)).rejects.toThrow(when==='before'?/^无法核实 MySQL/:/^提交结果未知/);
  expect(writes()).toHaveLength(when==='before'?0:1);
  const reads=run.mock.calls.filter(([sql])=>sql==='SELECT 1 FROM `shop`.`parents` LIMIT 1');
  expect(reads).toHaveLength(when==='before'?1:2);
});

it('refuses stale parent proofs before DDL and reports uncertainty for parent changes after DDL',async()=>{
  const {call,plan,parent,writes,options}=foreignFixture();
  const req=await plan();
  await expect(call({...req,parents:[]},signal)).rejects.toThrow();
  await expect(call({...req,parents:[{...req.parents[0],identity:'b'.repeat(64)}]},signal)).rejects.toThrow();
  const alter=()=>{
    parent.columns[2].IS_NULLABLE='YES';
    parent.ddl=parent.ddl.replace('`catalog` int NOT NULL','`catalog` int DEFAULT NULL');
  };
  const original=structuredClone(parent);
  alter();
  await expect(call(req,signal)).rejects.toThrow();
  expect(writes()).toHaveLength(0);
  Object.assign(parent,original);
  options.afterWrite=alter;
  await expect(call(req,signal)).rejects.toThrow(/^提交结果未知/);
  expect(writes()).toHaveLength(1);
});

it('reads ordinary indexes in code-unit name order while preserving each key order',async()=>{
  const {call,catalog,writes}=fixture(true);
  const first=await call(source,signal);
  if(first.kind!=='source')throw Error('No source');
  expect(first.definition).toEqual(indexed);
  catalog.keys.shift();
  catalog.ddl=catalog.ddl.replace('  PRIMARY KEY (`id`),\n','');
  const noPrimary=await call(source,signal);
  if(noPrimary.kind!=='source')throw Error('No source');
  expect(noPrimary.definition).toEqual({...indexed,primaryKey:[]});
  expect(noPrimary.revision).not.toBe(first.revision);
  expect(writes()).toEqual([]);
});

it('preserves a composite UNIQUE KEY without inventing a primary key, and verifies typed defaults',async()=>{
  const {call,catalog,writes}=fixture();
  catalog.keys.shift();
  for(const key of catalog.keys)if(key.INDEX_NAME==='Z_slot')key.NON_UNIQUE=0;
  const charset={CHARACTER_SET_NAME:'utf8mb4',COLLATION_NAME:'utf8mb4_bin'};
  Object.assign(catalog.columns[0],{COLUMN_TYPE:'bigint unsigned',COLUMN_DEFAULT:'18446744073709551615'});
  Object.assign(catalog.columns[1],{COLUMN_TYPE:'decimal(8,2)',COLUMN_DEFAULT:'-12.30'});
  Object.assign(catalog.columns[2],{...charset,COLUMN_TYPE:'varchar(32)',COLUMN_DEFAULT:"蓝色 O'Neil",IS_NULLABLE:'YES'});
  catalog.columns.push({...catalog.columns[2],COLUMN_NAME:'tag',COLUMN_TYPE:'char(3)',COLUMN_DEFAULT:''});
  catalog.ddl="CREATE TABLE `items` (\n  `id` bigint unsigned NOT NULL DEFAULT '18446744073709551615',\n  "+
    "`slot` decimal(8,2) NOT NULL DEFAULT '-12.30',\n  `catalog` varchar(32) COLLATE utf8mb4_bin DEFAULT '蓝色 O''Neil',\n  "+
    "`tag` char(3) COLLATE utf8mb4_bin DEFAULT '',\n  UNIQUE KEY `Z_slot` (`slot`,`id`),\n  KEY `a_catalog` (`catalog`)\n"+
    ") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin";
  const expected:CreateDefinition={...definition,primaryKey:[],columns:[
    {name:'id',type:'bigint unsigned',nullable:false,defaultValue:{kind:'number',value:'18446744073709551615'}},
    {name:'slot',type:'decimal(8,2)',nullable:false,defaultValue:{kind:'number',value:'-12.30'}},
    {name:'catalog',type:'varchar(32)',nullable:true,defaultValue:{kind:'text',value:"蓝色 O'Neil"}},
    {name:'tag',type:'char(3)',nullable:true,defaultValue:{kind:'text',value:''}},
  ],indexes:[{...indexed.indexes[0],unique:true},indexed.indexes[1]]};
  const snapshot=await call(source,signal);
  if(snapshot.kind!=='source')throw Error('No source');
  expect(snapshot.definition).toEqual(expected);
  const req={...probe,definition:snapshot.definition};
  const preview=await call(req,signal);
  if(preview.kind!=='missing')throw Error('No preview');
  expect(preview.sql).toBe("CREATE TABLE `shop`.`items` (`id` bigint unsigned NOT NULL DEFAULT 18446744073709551615, "+
    "`slot` decimal(8,2) NOT NULL DEFAULT -12.30, `catalog` varchar(32) DEFAULT '蓝色 O''Neil', `tag` char(3) DEFAULT '', "+
    "UNIQUE KEY `Z_slot` (`slot`, `id`), KEY `a_catalog` (`catalog`)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin");
  expect(writes()).toEqual([]);
  const result=await call({...req,action:'create',parents:[],expected:preview.identity,sql:preview.sql,indexSql:preview.indexSql},signal);
  expect(result).toMatchObject({kind:'created',rows:0,definition:expected});
  expect(writes()).toHaveLength(1);
});

it('keeps SHOW CREATE unique-key order with and without a primary key',async()=>{
  const {call,catalog}=fixture();
  for(const key of catalog.keys)key.NON_UNIQUE=0;
  catalog.ddl=catalog.ddl.replaceAll('\n  KEY ','\n  UNIQUE KEY ');
  const indexes=indexed.indexes.map(key=>({...key,unique:true}));
  expect(await call(source,signal)).toMatchObject({definition:{primaryKey:['id'],indexes:[indexes[1],indexes[0]]}});
  catalog.keys.shift();
  catalog.ddl=catalog.ddl.replace('  PRIMARY KEY (`id`),\n','');
  const snapshot=await call(source,signal);
  if(snapshot.kind!=='source')throw Error('No source');
  expect(snapshot.definition).toEqual({...indexed,primaryKey:[],indexes:[indexes[1],indexes[0]]});
  const preview=await call({...probe,definition:snapshot.definition},signal);
  if(preview.kind!=='missing')throw Error('No preview');
  expect(preview.sql).toContain('UNIQUE KEY `a_catalog` (`catalog`), UNIQUE KEY `Z_slot` (`slot`, `id`)');
  catalog.columns[2].IS_NULLABLE='YES';
  catalog.ddl=catalog.ddl.replace('`catalog` int NOT NULL','`catalog` int DEFAULT NULL')
    .replace('UNIQUE KEY `a_catalog` (`catalog`),\n  UNIQUE KEY `Z_slot` (`slot`,`id`)',
      'UNIQUE KEY `Z_slot` (`slot`,`id`),\n  UNIQUE KEY `a_catalog` (`catalog`)');
  expect(await call(source,signal)).toMatchObject({definition:{primaryKey:[],indexes}});
});

it('binds independent duplicate-key conflict order to the preview and verifies the exact order after CREATE',async()=>{
  const {call,catalog,writes}=fixture();
  // With two matching rows, ON DUPLICATE KEY UPDATE may update a different
  // row if slot wins instead of catalog. STATISTICS is sorted by index name.
  catalog.keys=[
    catalog.keys[0],
    {...catalog.keys[2],INDEX_NAME:'a_slot',NON_UNIQUE:0},
    {...catalog.keys[1],INDEX_NAME:'z_catalog',NON_UNIQUE:0},
  ];
  const byCatalog='UNIQUE KEY `z_catalog` (`catalog`)',bySlot='UNIQUE KEY `a_slot` (`slot`)';
  const order=byCatalog+',\n  '+bySlot;
  catalog.ddl=catalog.ddl.replace('KEY `a_catalog` (`catalog`),\n  KEY `Z_slot` (`slot`,`id`)',order);
  const first=await call(source,signal);
  if(first.kind!=='source')throw Error('No source');
  expect(first.definition.indexes.map(index=>index.name)).toEqual(['z_catalog','a_slot']);
  const request={...probe,definition:first.definition};
  const plan=await call(request,signal);
  if(plan.kind!=='missing')throw Error('No preview');
  expect(plan.sql).toContain(byCatalog+', '+bySlot);
  catalog.ddl=catalog.ddl.replace(order,bySlot+',\n  '+byCatalog);
  const second=await call(source,signal);
  if(second.kind!=='source')throw Error('No source');
  expect(second.revision).not.toBe(first.revision);
  const reversed=await call({...probe,definition:second.definition},signal);
  if(reversed.kind!=='missing')throw Error('No preview');
  expect(reversed.identity).not.toBe(plan.identity);
  const apply={...request,action:'create' as const,parents:[],expected:plan.identity,sql:plan.sql,indexSql:plan.indexSql};
  await expect(call({...apply,definition:second.definition,sql:reversed.sql},signal)).rejects.toThrow();
  expect(writes()).toHaveLength(0);
  await expect(call(apply,signal)).rejects.toThrow(/^提交结果未知/);
  expect(writes()).toHaveLength(1);
});

it('rejects values MySQL normalizes or cannot expose unambiguously in the catalog',async()=>{
  const {call,writes}=fixture();
  for(const [type,kind,value] of [
    ['int','number','-0'],['decimal(8,2)','number','-0.00'],['varchar(12)','text','🧪'],
    ['int','number','1e2'],['int','boolean','true'],['char(3)','text','a '],
    ['varchar(12)','text','a\\b'],['varchar(12)','text','a\nb'],
  ] as const) {
    const columns=[{name:'v',type,nullable:false,defaultValue:{kind,value}}];
    await expect(call({...probe,definition:{...definition,primaryKey:[],columns}},signal)).rejects.toThrow();
  }
  expect(writes()).toEqual([]);
});

it('preserves a unique and a non-unique key on identical columns',async()=>{
  const {call,catalog}=fixture();
  catalog.keys.push({...catalog.keys[1],INDEX_NAME:'uq_catalog',NON_UNIQUE:0});
  catalog.ddl=catalog.ddl.replace('  KEY `a_catalog`','  UNIQUE KEY `uq_catalog` (`catalog`),\n  KEY `a_catalog`');
  const indexes=[{name:'uq_catalog',columns:['catalog'],unique:true},...indexed.indexes];
  expect(await call(source,signal)).toMatchObject({definition:{indexes}});
});

it('matches timestamp precision, explicit mode, default and automatic update against both MySQL catalogs',async()=>{
  const {call,catalog,options,writes}=fixture();
  const slot=catalog.columns[1],clock='CURRENT_TIMESTAMP(3)';
  const attrs='DEFAULT_GENERATED on update '+clock;
  Object.assign(slot,{COLUMN_TYPE:'timestamp(3)',COLUMN_DEFAULT:clock,EXTRA:attrs,IS_NULLABLE:'YES'});
  catalog.ddl=catalog.ddl.replace('`slot` int NOT NULL','`slot` timestamp(3) NULL DEFAULT '+clock+' ON UPDATE '+clock);
  const good=await call(source,signal);
  if(good.kind!=='source')throw Error('No source');
  expect(good.definition.columns[1]).toEqual({name:'slot',type:'timestamp(3)',nullable:true,
    defaultValue:{kind:'clock',value:'CURRENT_TIMESTAMP',precision:3},updateClock:true});
  const preview={...probe,definition:good.definition};
  expect(await call(preview,signal)).toMatchObject({kind:'missing',sql:expect.stringContaining('DEFAULT '+clock+' ON UPDATE '+clock)});
  options.explicit=0;
  await expect(call(source,signal)).rejects.toThrow();
  await expect(call(preview,signal)).rejects.toThrow();
  options.explicit=1;
  for(const extra of ['DEFAULT_GENERATED','on update '+clock,attrs+' INVISIBLE',attrs.replace('(3)','(2)')]){
    slot.EXTRA=extra;
    await expect(call(source,signal)).rejects.toThrow();
  }
  slot.EXTRA=attrs;
  for(const raw of ['CURRENT_TIMESTAMP','CURRENT_TIMESTAMP(2)','(now() + interval 1 day)',null]){
    slot.COLUMN_DEFAULT=raw;
    await expect(call(source,signal)).rejects.toThrow();
  }
  slot.COLUMN_DEFAULT=clock;
  catalog.ddl=catalog.ddl.replace(' ON UPDATE '+clock,'');
  await expect(call(source,signal)).rejects.toThrow();
  expect(writes()).toEqual([]);
});

it('requires a constant in both the catalog and SHOW CREATE, including the exact value',async()=>{
  const {call,catalog,writes}=fixture();
  const slot=catalog.columns[1];
  slot.COLUMN_DEFAULT='-7';
  catalog.ddl=catalog.ddl.replace('`slot` int NOT NULL',"`slot` int NOT NULL DEFAULT '-7'");
  const good=await call(source,signal);
  if(good.kind!=='source')throw Error('No source');
  expect(good.definition.columns[1].defaultValue).toEqual({kind:'number',value:'-7'});
  slot.EXTRA='DEFAULT_GENERATED';
  await expect(call(source,signal)).rejects.toThrow();
  slot.EXTRA='';
  slot.COLUMN_DEFAULT='-8';
  await expect(call(source,signal)).rejects.toThrow();
  slot.COLUMN_DEFAULT='-7';
  catalog.ddl=catalog.ddl.replace("DEFAULT '-7'",'DEFAULT (-7)');
  await expect(call(source,signal)).rejects.toThrow();
  expect(writes()).toEqual([]);
});

it('refuses the superseded definition shape and a separate MySQL UNIQUE constraint',async()=>{
  const {call,writes}=fixture();
  const initial={...indexed,columns:indexed.columns.map(({defaultValue,...column})=>column)};
  const oldKeys={...indexed,indexes:indexed.indexes.map(({unique,...key})=>key)};
  const {uniqueConstraints,...missing}=indexed;
  const {foreignKeys,...old}=indexed;
  const extra={...indexed,uniqueConstraints:[{name:'uq',columns:['catalog']}]};
  for(const candidate of [initial,oldKeys,missing,old,extra]) {
    await expect(call({...probe,definition:candidate as never},signal)).rejects.toThrow();
  }
  expect(writes()).toEqual([]);
});

it('previews and creates all keys inline, then verifies the empty target',async()=>{
  const {call,writes}=fixture();
  const request={...probe,definition:indexed};
  const preview=await call(request,signal);
  if(preview.kind!=='missing')throw Error('No preview');
  const sql='CREATE TABLE `shop`.`items` (`id` int NOT NULL, `slot` int NOT NULL, `catalog` int NOT NULL, '+
    'PRIMARY KEY (`id`), KEY `Z_slot` (`slot`, `id`), KEY `a_catalog` (`catalog`)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin';
  expect(preview).toMatchObject({sql,indexSql:[]});
  expect(writes()).toEqual([]);
  const apply={...request,action:'create' as const,parents:[],expected:preview.identity,sql,indexSql:[]};
  const {parents,...old}=apply;
  await expect(call(old as never,signal)).rejects.toThrow();
  await expect(call({...apply,indexSql:['CREATE INDEX extra ON items (id)']},signal)).rejects.toThrow();
  const reversed={...indexed,indexes:[{...indexed.indexes[0],columns:['id','slot']},indexed.indexes[1]]};
  const changed=await call({...probe,definition:reversed},signal);
  if(changed.kind!=='missing')throw Error('No preview');
  expect(changed.identity).not.toBe(preview.identity);
  await expect(call({...apply,definition:reversed,sql:changed.sql},signal)).rejects.toThrow();
  expect(writes()).toEqual([]);
  expect(await call(apply,signal)).toMatchObject({kind:'created',definition:indexed,rows:0});
  expect(writes()).toHaveLength(1);
  expect(writes()[0][0]).toMatchObject({sql});
});

it('rejects unsupported key metadata even if the visible DDL looks ordinary',async()=>{
  const {call,catalog,writes}=fixture();
  const part=catalog.keys[2];
  for(const change of [
    {NON_UNIQUE:0},{IS_VISIBLE:'NO'},{SUB_PART:1},{EXPRESSION:'(id + 1)'},{COLUMN_NAME:null},
    {COLLATION:'D'},{INDEX_TYPE:'FULLTEXT'},{SEQ_IN_INDEX:2},{COMMENT:'disabled'},{INDEX_COMMENT:'note'},
  ]){
    catalog.keys[2]=Object.assign({...part},change);
    await expect(call(source,signal)).rejects.toThrow();
  }
  catalog.keys[2]=part;
  const original=catalog.ddl;
  for(const option of [' KEY_BLOCK_SIZE=8',' USING BTREE',' /*!80000 INVISIBLE */'," COMMENT 'extra'"]){
    catalog.ddl=original.replace('(`slot`,`id`)','(`slot`,`id`)'+option);
    await expect(call(source,signal)).rejects.toThrow();
  }
  catalog.ddl=original;
  expect(await call(source,signal)).toMatchObject({kind:'source',definition:indexed});
  expect(writes()).toEqual([]);
});

it('refuses duplicate secondary keys and unindexable full columns at probe time',async()=>{
  const {call,writes}=fixture();
  const duplicate=[...indexed.indexes,{name:'extra',columns:['catalog'],unique:false}];
  await expect(call({...probe,definition:{...indexed,indexes:duplicate}},signal)).rejects.toThrow();
  for(const type of ['text','blob','json']){
    const columns=indexed.columns.map(c=>c.name==='catalog'?{...c,type}:c);
    await expect(call({...probe,definition:{...indexed,columns}},signal)).rejects.toThrow();
  }
  expect(writes()).toEqual([]);
});

it('requires strict SQL and InnoDB modes for both preview and the actual CREATE session',async()=>{
  const {call,options,writes}=fixture();
  const request={...probe,definition:indexed};
  options.mode='STRICT_ALL_TABLES';
  const preview=await call(request,signal);
  if(preview.kind!=='missing')throw Error('No preview');
  const apply={...request,action:'create' as const,parents:[],sql:preview.sql,indexSql:preview.indexSql,expected:preview.identity};
  for(const [mode,innodbStrict] of [
    ['',1],['NO_ENGINE_SUBSTITUTION',1],['NOT_STRICT_ALL_TABLES,STRICT_TRANS_TABLES_EXTRA',1],
    ['STRICT_ALL_TABLES',0],['STRICT_TRANS_TABLES',0],
  ] as const){
    options.mode=mode;
    options.innodbStrict=innodbStrict;
    await expect(call(request,signal)).rejects.toThrow();
    await expect(call(apply,signal)).rejects.toThrow();
  }
  expect(await call(source,signal)).toMatchObject({kind:'source',definition:indexed});
  expect(writes()).toEqual([]);
});

it('rejects a missing primary key when the target session requires one',async()=>{
  const {call,options,writes}=fixture();
  const noKey={...probe,definition:{...indexed,primaryKey:[]}};
  const preview=await call(noKey,signal);
  if(preview.kind!=='missing')throw Error('No preview');
  options.requirePk=1;
  await expect(call(noKey,signal)).rejects.toThrow();
  await expect(call({...noKey,action:'create',parents:[],sql:preview.sql,indexSql:preview.indexSql,
    expected:preview.identity},signal)).rejects.toThrow();
  expect(await call({...probe,definition:indexed},signal)).toMatchObject({kind:'missing'});
  expect(writes()).toEqual([]);
});

it('does not report success if the created table lost a key',async()=>{
  const {call,catalog,writes}=fixture();
  const preview=await call({...probe,definition:indexed},signal);
  if(preview.kind!=='missing')throw Error('No preview');
  catalog.keys.splice(1,1);
  catalog.ddl=catalog.ddl.replace('  KEY `a_catalog` (`catalog`),\n','');
  await expect(call({...table,action:'create',parents:[],definition:indexed,sql:preview.sql,indexSql:preview.indexSql,
    expected:preview.identity},signal)).rejects.toThrow(/^提交结果未知/);
  expect(writes()).toHaveLength(1);
});

it('does not report success if a UNIQUE KEY lost uniqueness during creation',async()=>{
  const {call,writes}=fixture();
  const expected={...indexed,indexes:[{...indexed.indexes[1],unique:true},indexed.indexes[0]]};
  const preview=await call({...probe,definition:expected},signal);
  if(preview.kind!=='missing')throw Error('No preview');
  await expect(call({...table,action:'create',parents:[],definition:expected,sql:preview.sql,indexSql:preview.indexSql,
    expected:preview.identity},signal)).rejects.toThrow(/^提交结果未知/);
  expect(writes()).toHaveLength(1);
});
it('requires visibility and an unoccupied namespace both before and after preview',async()=>{
  const {call,options,writes}=fixture();
  const result=await call(probe,signal);
  if(result.kind!=='missing')throw Error('No preview');
  expect(result.sql).toBe('CREATE TABLE `shop`.`items` (`id` int NOT NULL, PRIMARY KEY (`id`)) '+
    'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin');
  expect(result.indexSql).toEqual([]);
  const apply={...probe,action:'create' as const,parents:[],expected:result.identity,sql:result.sql,indexSql:result.indexSql};
  options.available=false;
  await expect(call(apply,signal)).rejects.toThrow();
  options.available=true;
  options.occupied=true;
  await expect(call(apply,signal)).rejects.toThrow();
  options.occupied=false;
  options.server='b';
  await expect(call(apply,signal)).rejects.toThrow();
  options.server='a';
  options.partial=1;
  await expect(call(apply,signal)).rejects.toThrow();
  options.partial=0;
  options.visible=0;
  await expect(call(apply,signal)).rejects.toThrow();
  options.visible=1;
  options.generated=1;
  await expect(call({...probe,definition:{...definition,primaryKey:[]}},signal)).rejects.toThrow();
  options.generated=0;
  await expect(call({...apply,sql:result.sql+'; DROP TABLE items'},signal)).rejects.toThrow();
  expect(writes()).toEqual([]);
  for(const scenario of ['warning','lost','invalid-readback']){
    options.lost=scenario==='lost';
    options.warning=scenario==='warning';
    await expect(call(apply,signal)).rejects.toThrow(/^提交结果未知/);
  }
  expect(writes()).toHaveLength(3);
});
it('refuses target probes and parent references on a read-only connection',async()=>{
  const {call,writes,run}=fixture(true);
  await expect(call(probe,signal)).rejects.toThrow(/只读/);
  await expect(call(reference,signal)).rejects.toThrow(/只读/);
  expect(run).not.toHaveBeenCalled();
  expect(writes()).toEqual([]);
});
