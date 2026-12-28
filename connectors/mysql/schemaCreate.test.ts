import {createRequire} from 'node:module';
import {afterEach,expect,it,vi} from 'vitest';
import type {ConnectionConfig} from '../../sdk/driver';
import {MysqlAdapter} from '../../drivers/mysql/adapter';
import type {SqlSchemaCreate} from '../../drivers/schemaCreate';

const native=createRequire(new URL('../../drivers/mysql/adapter.ts', import.meta.url))('mysql2/promise');
const table={database:'shop',table:'items'};
const definition={columns:[{name:'id',type:'int',nullable:false}],primaryKey:['id'],indexes:[],
  mysql:{charset:'utf8mb4',collation:'utf8mb4_bin'}};
const signal=new AbortController().signal;
const probe={...table,action:'probe' as const,definition};
const indexed={...definition,columns:['id','slot','catalog'].map(name=>({name,type:'int',nullable:false})),
  indexes:[{name:'Z_slot',columns:['slot','id']},{name:'a_catalog',columns:['catalog']}]};
const source={...table,action:'source' as const};
function ordinaryCatalog() {
  const key=(INDEX_NAME:string,COLUMN_NAME:string,SEQ_IN_INDEX=1)=>({
    INDEX_NAME,COLUMN_NAME,SEQ_IN_INDEX,NON_UNIQUE:INDEX_NAME==='PRIMARY'?0:1,COLLATION:'A',SUB_PART:null,
    INDEX_TYPE:'BTREE',EXPRESSION:null,IS_VISIBLE:'YES',COMMENT:'',INDEX_COMMENT:'',
  });
  return {
    columns:['id','slot','catalog'].map(COLUMN_NAME=>({COLUMN_NAME,COLUMN_TYPE:'int',IS_NULLABLE:'NO',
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
    mode:'ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION',innodbStrict:1,requirePk:0};
  const catalog=ordinaryCatalog();
  const run=vi.fn(async(input:string|{sql:string})=>{
    const sql=typeof input==='string'?input:input.sql;
    if(sql.startsWith('SET ')){
      if(/sql_mode|innodb_strict_mode|sql_require_primary_key/i.test(sql))throw Error('Unexpected SET');
      return [[]];
    }
    if(sql.includes('SCHEMA_PRIVILEGES'))return [options.available?[{privilege:'SELECT'},{privilege:'CREATE'},{privilege:'TRIGGER'}]:[]];
    if(sql.includes('information_schema.SCHEMATA'))return [[{server_id:options.server,db_name:'shop',fold:1,
      partial:options.partial,visible_pk:options.visible,automatic_pk:options.generated,
      sql_modes:sql.includes('@@SESSION.sql_mode')?options.mode:undefined,
      innodb_strict:sql.includes('@@SESSION.innodb_strict_mode')?options.innodbStrict:undefined,
      require_pk:sql.includes('@@SESSION.sql_require_primary_key')?options.requirePk:undefined}]];
    if(sql==='START TRANSACTION READ ONLY'||sql.startsWith('SELECT 1 FROM `shop`.`items` LIMIT '))return [[]];
    if(sql.includes('information_schema.COLLATIONS'))return [[{TABLE_SCHEMA:'shop',TABLE_NAME:'items',
      collation_name:'utf8mb4_bin',charset_name:'utf8mb4'}]];
    if(sql.includes('information_schema.COLUMNS'))return [catalog.columns];
    if(sql.includes('information_schema.STATISTICS'))return [catalog.keys];
    if(sql.includes('information_schema.TRIGGERS'))return [[]];
    if(sql==='SHOW CREATE TABLE `shop`.`items`')return [[{'Create Table':catalog.ddl}]];
    if(sql.includes('information_schema.TABLES'))return [options.occupied?[{TABLE_NAME:'items'}]:[]];
    if(sql.includes('information_schema.REFERENTIAL_CONSTRAINTS'))return [[]];
    if(sql.startsWith('CREATE TABLE')) {
      if(options.lost)throw Error('private server details');
      return [{warningStatus:Number(options.warning)}];
    }
    throw Error('native private error');
  });
  const connection={on:vi.fn(),execute:run,query:run,rollback:vi.fn(),destroy:vi.fn()};
  vi.spyOn(native,'createConnection').mockResolvedValue(connection);
  const call=adapter.capabilities['sql.schema-create'] as SqlSchemaCreate;
  return {options,catalog,call,writes:()=>run.mock.calls.filter(([input])=>(typeof input==='string'?input:input.sql).startsWith('CREATE TABLE'))};
}
afterEach(()=>vi.restoreAllMocks());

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

it('previews and creates all keys inline, then verifies the empty target',async()=>{
  const {call,writes}=fixture();
  const request={...probe,definition:indexed};
  const preview=await call(request,signal);
  if(preview.kind!=='missing')throw Error('No preview');
  const sql='CREATE TABLE `shop`.`items` (`id` int NOT NULL, `slot` int NOT NULL, `catalog` int NOT NULL, '+
    'PRIMARY KEY (`id`), KEY `Z_slot` (`slot`, `id`), KEY `a_catalog` (`catalog`)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin';
  expect(preview).toMatchObject({sql,indexSql:[]});
  expect(writes()).toEqual([]);
  const apply={...request,action:'create' as const,expected:preview.identity,sql,indexSql:[]};
  await expect(call({...apply,indexSql:['CREATE INDEX extra ON items (id)']},signal)).rejects.toThrow();
  const reversed={...indexed,indexes:[{name:'Z_slot',columns:['id','slot']},indexed.indexes[1]]};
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
  const duplicate=[...indexed.indexes,{name:'extra',columns:['catalog']}];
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
  const apply={...request,action:'create' as const,sql:preview.sql,indexSql:preview.indexSql,expected:preview.identity};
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
  await expect(call({...noKey,action:'create',sql:preview.sql,indexSql:preview.indexSql,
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
  await expect(call({...table,action:'create',definition:indexed,sql:preview.sql,indexSql:preview.indexSql,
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
  const apply={...probe,action:'create' as const,expected:result.identity,sql:result.sql,indexSql:result.indexSql};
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
it('refuses new tables on a read-only connection',async()=>{
  const {call,writes}=fixture(true);
  await expect(call(probe,signal)).rejects.toThrow(/只读/);
  expect(writes()).toEqual([]);
});
