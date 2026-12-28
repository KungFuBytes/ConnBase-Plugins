import {createRequire} from 'node:module';
import {afterEach,expect,it,vi} from 'vitest';
import type {ConnectionConfig} from '../../sdk/driver';
import {MysqlAdapter} from '../../drivers/mysql/adapter';
import {createStatement,type SqlSchemaCreate} from '../../drivers/schemaCreate';

const native=createRequire(new URL('../../drivers/mysql/adapter.ts', import.meta.url))('mysql2/promise');
const table={database:'shop',table:'items'};
const definition={columns:[{name:'id',type:'int',nullable:false}],primaryKey:['id'],
  mysql:{charset:'utf8mb4',collation:'utf8mb4_bin'}};
const signal=new AbortController().signal;
const probe={...table,action:'probe' as const,definition};
function fixture(readOnly=false){
  const adapter=new MysqlAdapter({type:'mysql',readOnly} as ConnectionConfig,'127.0.0.1',0);
  Object.assign(adapter,{pool:{},controlOptions:{}});
  const options={available:true,occupied:false,warning:false,server:'a',lost:false,partial:0,visible:1,generated:0};
  const run=vi.fn(async(input:string|{sql:string})=>{
    const sql=typeof input==='string'?input:input.sql;
    if(sql.startsWith('SET '))return [[]];
    if(sql.includes('SCHEMA_PRIVILEGES'))return [options.available?[{privilege:'SELECT'},{privilege:'CREATE'},{privilege:'TRIGGER'}]:[]];
    if(sql.includes('information_schema.SCHEMATA'))return [[{server_id:options.server,db_name:'shop',fold:1,
      partial:options.partial,visible_pk:options.visible,automatic_pk:options.generated}]];
    if(sql.includes('information_schema.TABLES'))return [options.occupied?[{TABLE_NAME:'items'}]:[]];
    if(sql.includes('information_schema.REFERENTIAL_CONSTRAINTS'))return [[]];
    if(sql.startsWith('CREATE TABLE')) {
      if(options.lost)throw Error('private server details');
      return [{warningStatus:Number(options.warning)}];
    }
    throw Error('native private error');
  });
  const connection={on:vi.fn(),execute:run,query:run,destroy:vi.fn()};
  vi.spyOn(native,'createConnection').mockResolvedValue(connection);
  const call=adapter.capabilities['sql.schema-create'] as SqlSchemaCreate;
  return {options,call,writes:()=>run.mock.calls.filter(([input])=>(typeof input==='string'?input:input.sql).startsWith('CREATE TABLE'))};
}
afterEach(()=>vi.restoreAllMocks());

it('requires visibility and an unoccupied namespace both before and after preview',async()=>{
  const {call,options,writes}=fixture();
  const result=await call(probe,signal);
  if(result.kind!=='missing')throw Error('No preview');
  expect(result.sql).toBe(createStatement('mysql',table,definition));
  const apply={...probe,action:'create' as const,expected:result.identity,sql:result.sql};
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
