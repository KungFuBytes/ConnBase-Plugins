import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MysqlAdapter } from '../drivers/mysql/adapter';
import { PostgresAdapter } from '../drivers/postgresql/adapter';
import type { SqlVerifiedBatch } from '../drivers/verifiedBatch';
import { batchRequest } from '../drivers/verifiedBatch';
import type { ConnectionConfig } from '../sdk/driver';

const mysql = createRequire(new URL('../drivers/mysql/adapter.ts',import.meta.url))('mysql2/promise');
const pg = createRequire(new URL('../drivers/postgresql/adapter.ts',import.meta.url))('pg');
afterEach(()=>vi.restoreAllMocks());

it('rejects identifier truncation and mixed schema requests before opening a transaction',()=>{
  const req = {database:'shop',schema:'public',table:'orders',fields:['id'],keys:['id'],mode:'append' as const};
  for(const table of [{schema:'private',table:'items'},{table:'汉'.repeat(22)},{table:'items',fields:['id','x'.repeat(64)]}]) {
    expect(()=>batchRequest([req,{...req,...table}],'postgresql')).toThrow();
  }
});

describe.each(['mysql','postgresql'] as const)('%s multi-table transaction',type=>{
  function fixture(failure='') {
    const sqls:string[]=[];
    const database='shop';
    const config={type,database} as ConnectionConfig;
    const tables=['teams','members'].map(table=>({
      database,table,fields:['id','label'],keys:['id'],mode:'append' as const,
      ...(type==='postgresql' && {schema:'public'}),
    }));
    function result(sql:string) {
      sqls.push(sql);
      if (sql==='COMMIT' && failure==='receipt') throw Error('server details');
      if (sql.startsWith('INSERT') && sql.includes('members') && failure==='last') throw Error('last step');
      if (sql.includes('@@foreign_key_checks')) return [{foreign_checks:failure==='unsafe'?0:1,unique_checks:1,
        isolation_level:'REPEATABLE-READ',db_name:database}];
      if (sql.includes('information_schema.TABLES')) return [{ENGINE:'InnoDB',TABLE_TYPE:'BASE TABLE'}];
      if (sql.includes('information_schema.ENABLED_ROLES')) return [{partial:0,global_select:1}];
      if (sql.includes('information_schema.TRIGGERS')) return failure==='trigger'?[{}]:[];
      if (sql.includes('information_schema.COLUMNS') || sql.includes('information_schema.TABLE_CONSTRAINTS')) return [];
      if (sql.startsWith('SHOW INDEX')) return [{Key_name:'PRIMARY',Column_name:'id'}];
      if (sql.includes('session_replication_role')) return [{role:failure==='unsafe'?'replica':'origin'}];
      if (sql.includes('pg_catalog.pg_trigger')) return failure==='trigger'?[{}]:[];
      if (sql.includes('pg_catalog.pg_index i')) return [{attname:'id'}];
      if (/^SELECT .id./.test(sql)) return [[1,failure==='readback'?'wrong':'new']];
      return [];
    }
    const run=async(input:string|{sql:string})=>{
      const sql=typeof input==='string'?input:input.sql;
      const rows=result(sql);
      return sql.startsWith('INSERT')?[{affectedRows:1,warningStatus:0,serverStatus:1}]:[rows];
    };
    const conn={query:run,execute:run,on:vi.fn(),destroy:vi.fn(),
      beginTransaction:()=>run('BEGIN'),rollback:()=>run('ROLLBACK')};
    vi.spyOn(mysql,'createConnection').mockResolvedValue(conn);
    vi.spyOn(pg.Client.prototype,'connect').mockResolvedValue(undefined);
    vi.spyOn(pg.Client.prototype,'end').mockResolvedValue(undefined);
    vi.spyOn(pg.Client.prototype,'query').mockImplementation(async (...args:unknown[])=>{
      const sql=typeof args[0]==='string'?args[0]:(args[0] as {text:string}).text;
      return {command:sql.split(' ')[0],rows:result(sql),rowCount:1};
    });
    const adapter=type==='mysql'?Object.assign(new MysqlAdapter(config,'127.0.0.1',0),{pool:{},controlOptions:{database}})
      :new PostgresAdapter(config,'127.0.0.1',0);
    const batch=adapter.capabilities['sql.verified-batch'] as SqlVerifiedBatch;
    const work=vi.fn<Parameters<SqlVerifiedBatch>[1]>(async push=>{
      sqls.push('work');
      for(const i of [0,1]) await push(i,[{id:1,label:'new'}],async()=>{throw Error('unexpected observation');});
    });
    const verified=vi.fn(()=>{sqls.push('verified');});
    return {work,verified,sqls,execute:()=>batch(tables,work,verified,new AbortController().signal)};
  }

  it('pins both tables in one transaction and commits only after all readbacks',async()=>{
    const f=fixture();
    await f.execute();
    expect(f.sqls.filter(s=>/^(BEGIN|work|INSERT|verified|COMMIT|ROLLBACK)/.test(s)).map(s=>s.split(' ')[0]))
      .toEqual(['BEGIN','work','INSERT','INSERT','verified','COMMIT']);
    for(const table of ['teams','members']) expect(f.sqls.slice(0,f.sqls.indexOf('work'))
      .some(s=>s.includes(table) && (type==='mysql'?s.includes('FOR UPDATE'):s.startsWith('LOCK TABLE')))).toBe(true);
  });
  it.each(['unsafe','trigger','last','readback','receipt'])('rejects %s',async reason=>{
    const f=fixture(reason);
    if(reason==='receipt') {
      await expect(f.execute()).rejects.toThrow('提交结果未知');
      expect(f.verified).toHaveBeenCalledOnce();
    } else {
      await expect(f.execute()).rejects.toThrow();
      expect(f.verified).not.toHaveBeenCalled();
      expect(f.sqls).toContain('ROLLBACK');
      expect(f.sqls).not.toContain('COMMIT');
      if(reason==='unsafe'||reason==='trigger') expect(f.work).not.toHaveBeenCalled();
      if(reason==='last') expect(f.sqls.filter(s=>s.startsWith('INSERT'))).toHaveLength(2);
    }
  });
});
