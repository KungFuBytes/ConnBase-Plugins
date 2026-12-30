import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {describe,expect,it,vi} from 'vitest';
import type {ConnectionConfig} from '../../sdk/driver';
import type {SqlVerifiedReplace} from '../../drivers/verifiedReplace';
import {SqliteAdapter} from './adapter';

vi.mock('sql.js/dist/sql-wasm.wasm?url&inline', async()=>{
  const {createRequire}=await import('node:module');
  const file=createRequire(import.meta.url).resolve('sql.js/dist/sql-wasm.wasm');
  return {default:'data:application/wasm;base64,'+(await readFile(file)).toString('base64')};
});

const request={database:'main',table:'items',fields:['value','id'],keys:['id'],preview:true};
const signal=new AbortController().signal;
const create='CREATE TABLE items(id INTEGER PRIMARY KEY,value TEXT NOT NULL UNIQUE)';
const seed=create+"; INSERT INTO items VALUES(2,'旧报价'),(1,'原价')";
const next=[{id:3,value:'新报价'},{id:1,value:'换价'}];

async function fixture(filePath=':memory:',readOnly=false) {
  const adapter=new SqliteAdapter({type:'sqlite',filePath,readOnly} as ConnectionConfig);
  await adapter.connect();
  const run=async(sql:string)=>{
    const result=await adapter.executeQuery(sql);
    expect(result.hasError,result.results.at(-1)?.error).toBe(false);
    return result.results.at(-1)?.rows;
  };
  const replace=adapter.capabilities['sql.verified-replace'] as SqlVerifiedReplace;
  return {replace,run,adapter,close:()=>adapter.disconnect()};
}

describe('SQLite 整表替换',()=>{
  it('后续批次约束冲突、核对异常或提交前取消时保留原文件和内存原值',async()=>{
    const dir=await mkdtemp(join(tmpdir(),'connbase-replace-'));
    const file=join(dir,'rollback.sqlite');
    const db=await fixture(file);
    try {
      await db.run(seed);
      const original=await readFile(file);
      const req={...request,preview:false};
      const rows=Array.from({length:129},(_,i)=>({id:i+1,value:String(i%128)}));
      const verified=vi.fn();
      await expect(db.replace(req,async()=>rows,verified,signal)).rejects.toThrow();
      expect(verified).not.toHaveBeenCalled();
      await expect(db.replace(req,async()=>next,()=>{throw Error('核对异常');},signal)).rejects.toThrow('核对异常');
      const controller=new AbortController();
      await expect(db.replace(req,async()=>next,()=>controller.abort(),controller.signal)).rejects.toThrow();
      expect(await readFile(file)).toEqual(original);
      expect(await db.run('SELECT * FROM items ORDER BY id')).toEqual([{id:1,value:'原价'},{id:2,value:'旧报价'}]);
    } finally {
      await db.close();
      await rm(dir,{recursive:true,force:true});
    }
  });

  it('等待复核时文件被其他会话改写，不覆盖新文件，也不能再用过期连接预览',async()=>{
    const dir=await mkdtemp(join(tmpdir(),'connbase-replace-'));
    const file=join(dir,'shared.sqlite');
    const db=await fixture(file);
    try {
      await db.run(seed);
      const other=await fixture(file);
      try {
        const verified=vi.fn();
        const review=vi.fn(async()=>{
          await other.run("UPDATE items SET value='他人调价' WHERE id=1");
          return next;
        });
        await expect(db.replace({...request,preview:false},review,verified,signal)).rejects.toThrow(/文件/);
        await expect(db.replace(request,review,verified,signal)).rejects.toThrow(/文件/);
        expect(review).toHaveBeenCalledTimes(1);
        expect(verified).not.toHaveBeenCalled();
        await db.close();
        await db.adapter.connect();
        expect(await db.run('SELECT value FROM items WHERE id=1')).toEqual([{value:'他人调价'}]);
      } finally {await other.close();}
    } finally {
      await db.close();
      await rm(dir,{recursive:true,force:true});
    }
  });

  it('拒绝未提交事务与附加库，保留用户事务，重建同结构表后身份失效',async()=>{
    const db=await fixture();
    try {
      await db.run(seed);
      const identities:string[]=[];
      const preview=()=>db.replace(request,async({identity})=>{
        identities.push(identity);
        return undefined;
      },vi.fn(),signal);
      await preview();
      await db.run('BEGIN');
      await expect(preview()).rejects.toThrow(/事务/);
      await db.run('ROLLBACK');
      await db.run("ATTACH DATABASE ':memory:' AS elsewhere");
      await expect(preview()).rejects.toThrow(/附加库/);
      await db.run('DETACH DATABASE elsewhere');
      await db.run('DROP TABLE items;'+seed);
      await preview();
      expect(identities).toHaveLength(2);
      expect(identities[0]).not.toBe(identities[1]);
    } finally {await db.close();}
  });

  it.each([
    "CAST(x'610062' AS TEXT)", "CAST(x'c328' AS TEXT)", "x'4142'", "x''",
    "CAST(x'efbbbf616263' AS TEXT)",'9007199254740993', '1e999',
  ])('截断、无效 UTF-8、二进制或失真数值 %s 在预览和删除前阻断',async literal=>{
    const db=await fixture();
    try {
      await db.run('CREATE TABLE items(id INTEGER PRIMARY KEY,value); INSERT INTO items VALUES(1,'+literal+')');
      const sql='SELECT typeof(value) AS kind,hex(value) AS bytes FROM items';
      const before=await db.run(sql);
      const review=vi.fn(async()=>next);
      const verified=vi.fn();
      for(const preview of [true,false]) {
        await expect(db.replace({...request,preview},review,verified,signal)).rejects.toThrow();
        expect(review).not.toHaveBeenCalled();
        expect(verified).not.toHaveBeenCalled();
        expect(await db.run(sql)).toEqual(before);
      }
    } finally {await db.close();}
  });

  it('核对只读、目标库、全部字段和真实复合主键，不能通过同名视图或临时表绕过',async()=>{
    const readonly=await fixture(':memory:',true);
    expect(readonly.replace).toBeUndefined();
    await readonly.close();
    const db=await fixture();
    try {
      await db.run('CREATE TABLE items(id INT,value TEXT,tenant INT,PRIMARY KEY(tenant,id))');
      const full={...request,fields:['value','tenant','id'],keys:['id','tenant']};
      const review=vi.fn(async()=>undefined);
      const verified=vi.fn();
      for(const invalid of [request,{...full,keys:['id']},{...full,keys:['tenant','value']},
        {...full,fields:['id','tenant','bad']},{...full,database:'elsewhere'}]) {
        await expect(db.replace(invalid,review,verified,signal)).rejects.toThrow();
      }
      expect(review).not.toHaveBeenCalled();
      await db.replace(full,review,verified,signal);
      expect(review).toHaveBeenCalledTimes(1);
      await db.run('CREATE TEMP TABLE items AS SELECT * FROM main.items');
      await expect(db.replace(full,review,verified,signal)).rejects.toThrow();
      expect(review).toHaveBeenCalledTimes(1);
      expect(verified).not.toHaveBeenCalled();
    } finally {await db.close();}
  });

  it.each([
    ['视图','CREATE VIEW items AS SELECT 1 AS id, 2 AS value'],
    ['出站外键','CREATE TABLE items(id INTEGER PRIMARY KEY,value TEXT REFERENCES parent(id))'],
    ['入站外键',create+'; CREATE TABLE child(x INT REFERENCES ItEmS(id) ON DELETE CASCADE)'],
    ['生成列','CREATE TABLE items(id INTEGER PRIMARY KEY,value TEXT GENERATED ALWAYS AS (id+1) STORED)'],
    ['触发器',create+'; CREATE TRIGGER block AFTER DELETE ON items BEGIN SELECT 1; END'],
  ])('拒绝有%s的目标，在回调前失败',async(_,sql)=>{
    const db=await fixture();
    try {
      // The editor's splitter does not parse multi-statement trigger definitions.
      (db.adapter as unknown as {db:import('sql.js').Database}).db.exec(sql);
      const review=vi.fn(async()=>next);
      await expect(db.replace({...request,preview:false},review,vi.fn(),signal)).rejects.toThrow();
      expect(review).not.toHaveBeenCalled();
    } finally {await db.close();}
  });

  it('乱序映射经确认后替换，预览不落盘，同一张表写入前后身份不变',async()=>{
    const dir=await mkdtemp(join(tmpdir(),'connbase-replace-'));
    const file=join(dir,'sample.sqlite');
    const db=await fixture(file);
    try {
      await db.run(seed);
      const req={...request,database:'sample.sqlite'};
      const original=await readFile(file);
      const verified=vi.fn();
      let first='';
      await db.replace(req,async({identity,rows})=>{
        expect(rows).toEqual([{id:1,value:'原价'},{id:2,value:'旧报价'}]);
        expect(identity).toBeTruthy();
        expect(identity).not.toContain(dir);
        first=identity;
        return undefined;
      },verified,signal);
      expect(verified).not.toHaveBeenCalled();
      expect(await readFile(file)).toEqual(original);
      await db.replace({...req,preview:false},async({identity})=>{
        expect(identity).toBe(first);
        return next;
      },verified,signal);
      expect(verified).toHaveBeenCalledTimes(1);
      await db.close();
      await db.adapter.connect();
      await db.replace(req,async({identity,rows})=>{
        expect(identity).toBe(first);
        expect(rows).toEqual([next[1],next[0]]);
        return undefined;
      },verified,signal);
      expect(verified).toHaveBeenCalledTimes(1);
    } finally {
      await db.close();
      await rm(dir,{recursive:true,force:true});
    }
  });
});
