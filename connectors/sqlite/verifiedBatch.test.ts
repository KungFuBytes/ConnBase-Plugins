import { createRequire } from 'node:module';
import { readFile, mkdtemp, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ConnectionConfig } from '../../sdk/driver';
import type { SqlVerifiedBatch } from '../../drivers/verifiedBatch';
import { SqliteAdapter } from './adapter';

vi.mock('sql.js/dist/sql-wasm.wasm?url&inline', async () => {
  const path = createRequire(import.meta.url).resolve('sql.js/dist/sql-wasm.wasm');
  return { default: 'data:application/wasm;base64,' + (await readFile(path)).toString('base64') };
});

const owner = {database:'main', table:'teams', keys:['id'], fields:['id','lead'], mode:'append' as const};
const members = {...owner, table:'members', fields:['id','team'], mode:'upsert' as const};
const tables = [owner, members];
const noop = async () => {};
const signal = new AbortController().signal;
let db: SqliteAdapter, batch: SqlVerifiedBatch, path: string, directory: string;
async function run(sql: string) {
  const result = await db.executeQuery(sql);
  expect(result.hasError, result.results[0]?.error).toBe(false);
  return result.results[0]?.rows;
}
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'cb-batch-'));
  path = join(directory, 'batch.sqlite');
  db = new SqliteAdapter({type:'sqlite',filePath:path} as ConnectionConfig);
  await db.connect();
  batch = db.capabilities['sql.verified-batch'] as SqlVerifiedBatch;
  await run('CREATE TABLE teams(id INTEGER PRIMARY KEY,lead INTEGER REFERENCES members(id));' +
    'CREATE TABLE members(id INTEGER PRIMARY KEY,team INTEGER REFERENCES teams(id),CHECK(id>0));' +
    'INSERT INTO teams VALUES (7,NULL);INSERT INTO members VALUES (10,7)');
});
afterEach(async () => {
  await db.disconnect();
  await unlink(path);
  await rmdir(directory);
});

it('interleaves two mutually referencing tables and observes each merge before committing once', async () => {
  const before = await readFile(path);
  const observe = vi.fn(noop), verified = vi.fn();
  await batch(tables, async push => {
    await push(0,[{id:1,lead:null}],noop);
    await push(1,[{id:2,team:1},{id:10,team:1}],observe);
    await push(0,[{id:3,lead:2}],noop);
    await push(1,[{id:4,team:3}],observe);
    expect(verified).not.toHaveBeenCalled();
    expect(await readFile(path)).toEqual(before);
  },verified,signal);
  expect(verified).toHaveBeenCalledOnce();
  expect(observe).toHaveBeenCalledTimes(2);
  expect(observe).toHaveBeenNthCalledWith(1,[{action:'insert',before:null},{action:'update',before:{id:10,team:7}}]);
  expect(await run('SELECT * FROM teams ORDER BY id')).toEqual([{id:1,lead:null},{id:3,lead:2},{id:7,lead:null}]);
  expect(await run('SELECT * FROM members ORDER BY id')).toEqual([{id:2,team:1},{id:4,team:3},{id:10,team:1}]);
});

it.each(['foreign','check','conflict','abort','producer','observer','verified','missing','repeat','concurrent','swallowed'])(
  'discards the entire private copy after %s', async reason => {
    const before = await readFile(path);
    const control = new AbortController();
    const verified = vi.fn(() => { if (reason==='verified') throw Error('stop'); });
    await expect(batch(tables,async push => {
      await push(0,[{id:1,lead:null}],noop);
      if (reason==='missing') return;
      await push(1,[{id:10,team:1}],async () => { if (reason==='observer') throw Error('stop'); });
      if (reason==='foreign') await push(0,[{id:3,lead:999}],noop);
      if (reason==='check') await push(1,[{id:-3,team:1}],noop);
      if (reason==='conflict') await push(0,[{id:7,lead:10}],noop);
      if (reason==='abort') control.abort();
      if (reason==='producer') throw Error('stop');
      if (reason==='repeat') await push(1,[{id:10,team:7}],noop);
      if (reason==='concurrent') await Promise.allSettled([push(0,[{id:3,lead:null}],noop),push(1,[{id:4,team:1}],noop)]);
      if (reason==='swallowed') await push(1,[{id:-1,team:1}],noop).catch(noop);
    },verified,control.signal)).rejects.toThrow();
    if (reason!=='verified') expect(verified).not.toHaveBeenCalled();
    expect(await readFile(path)).toEqual(before);
    expect(await run('SELECT * FROM teams')).toEqual([{id:7,lead:null}]);
    expect(await run('SELECT * FROM members')).toEqual([{id:10,team:7}]);
  });

it('validates all tables before producing, never allows late calls',async () => {
  const work = vi.fn(noop);
  for (const input of [[owner],[owner,owner],[owner,{...members,database:'other'}],[owner,{...members,preview:true}],
    [owner,{...members,mode:'replace'}],[owner,{...members,keys:['missing']}],Array(9).fill(owner)]) {
    await expect(batch(input as typeof tables,work,noop,signal)).rejects.toThrow();
  }
  expect(work).not.toHaveBeenCalled();
  let late!: Parameters<Parameters<SqlVerifiedBatch>[1]>[0];
  await batch(tables,async push => {
    late=push;
    await push(0,[{id:1,lead:null}],noop);
    await push(1,[{id:2,team:1}],noop);
  },()=>{},signal);
  await expect(late(0,[{id:4,lead:null}],noop)).rejects.toThrow();
  const native = (db as unknown as {db:import('sql.js').Database}).db;
  native.run('CREATE TRIGGER surprise AFTER INSERT ON members BEGIN DELETE FROM teams WHERE id=7; END');
  await expect(batch(tables,work,noop,signal)).rejects.toThrow(/触发器/);
  expect(work).not.toHaveBeenCalled();
});
