import { mkdtemp, readFile, rmdir, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { ConnectionConfig } from '../../sdk/driver';
import type { SqlVerifiedMerge } from '../../drivers/tableStream';
import { SqliteAdapter } from './adapter';

vi.mock('sql.js/dist/sql-wasm.wasm?url&inline', async () => {
  const { createRequire } = await import('node:module');
  const path = createRequire(import.meta.url).resolve('sql.js/dist/sql-wasm.wasm');
  return { default: 'data:application/wasm;base64,' + (await readFile(path)).toString('base64') };
});

const request: Parameters<SqlVerifiedMerge>[0] = {
  database: 'main', table: 'items', fields: ['id','value'], keys: ['id'], mode: 'upsert', preview: false,
};
const signal = new AbortController().signal;
const ignore = async () => {};
async function fixture(filePath = ':memory:') {
  const adapter = new SqliteAdapter({ type: 'sqlite', filePath } as ConnectionConfig);
  await adapter.connect();
  const run = async (sql: string) => {
    const result = await adapter.executeQuery(sql);
    expect(result.hasError, result.results[0]?.error).toBe(false);
    return result.results[0]?.rows;
  };
  const merge = adapter.capabilities['sql.verified-merge'] as SqlVerifiedMerge;
  const native = () => (adapter as unknown as { db: import('sql.js').Database }).db;
  return { native, run, merge, close: () => adapter.disconnect() };
}

describe('SQLite verified merge', () => {
  it.each(['skip','update','upsert'] as const)('previews and applies %s by composite key in input order', async mode => {
    const { run, merge, close } = await fixture();
    try {
      await run("CREATE TABLE items (id INTEGER, tenant TEXT, value, extra TEXT DEFAULT 'kept', PRIMARY KEY(tenant,id))");
      await run("INSERT INTO items (id,tenant,value) VALUES (1,'a',42),(1,'b',NULL)");
      const before = await run('SELECT * FROM items ORDER BY tenant');
      const source = [{ id: 1, tenant: 'b', value: 'null' }, { id: 1, tenant: 'a', value: '42' }, { id: 1, tenant: 'c', value: 'new' }];
      for (const preview of [true, false]) {
        const observe = vi.fn(ignore);
        await merge({ ...request, mode, preview, fields: ['tenant','id','value'], keys: ['id','tenant'] },
          async push => { await push(source); await push([]); }, observe, signal);
        expect(observe).toHaveBeenCalledTimes(2);
        expect(observe).toHaveBeenNthCalledWith(1, [
          { action: mode === 'skip' ? 'skip' : 'update', before: { id: 1, tenant: 'b', value: null } },
          { action: mode === 'skip' ? 'skip' : 'unchanged', before: { id: 1, tenant: 'a', value: 42 } },
          { action: mode === 'update' ? 'skip' : 'insert', before: null },
        ]);
        expect(observe).toHaveBeenNthCalledWith(2, []);
        if (preview) expect(await run('SELECT * FROM items ORDER BY tenant')).toEqual(before);
      }
      expect(await run('SELECT * FROM items ORDER BY tenant')).toEqual([
        { id: 1, tenant: 'a', value: 42, extra: 'kept' },
        { id: 1, tenant: 'b', value: mode === 'skip' ? null : 'null', extra: 'kept' },
        ...(mode === 'update' ? [] : [{ id: 1, tenant: 'c', value: 'new', extra: 'kept' }]),
      ]);
    } finally { await close(); }
  });

  it('leaves the file untouched on preview, late mismatch, observer failure or cancellation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'connbase-test-merge-'));
    const file = join(dir, 'local.sqlite');
    const { native, run, merge, close } = await fixture(file);
    try {
      await run('CREATE TABLE items (id INTEGER PRIMARY KEY, value TEXT)');
      await run("INSERT INTO items VALUES (1,'old')");
      const fileState = async () => {
        const { mtimeNs, ino } = await stat(file, { bigint: true });
        return { mtimeNs, ino, data: await readFile(file) };
      };
      const initial = await fileState();
      const first = [{ id: 1, value: 'new' }], second = [{ id: 2, value: 'insert' }];
      const produce: Parameters<SqlVerifiedMerge>[1] = async push => { await push(first); await push(second); };
      const spy = vi.spyOn(native(), 'run');
      await merge({ ...request, preview: true }, produce, ignore, signal);
      expect(spy.mock.calls.map(c => c[0])).toEqual(['BEGIN', 'ROLLBACK']);
      spy.mockRestore();
      expect(await fileState()).toEqual(initial);
      await expect(merge(request, async push => {
        await produce(push);
        throw Error('digest mismatch');
      }, ignore, signal)).rejects.toThrow('digest mismatch');
      const observe = vi.fn(ignore).mockResolvedValueOnce().mockRejectedValueOnce(Error('changed target'));
      await expect(merge(request, produce, observe, signal)).rejects.toThrow('changed target');
      const controller = new AbortController();
      await expect(merge(request, async push => {
        await push(first);
        controller.abort();
      }, ignore, controller.signal)).rejects.toThrow();
      expect(await fileState()).toEqual(initial);
      expect(await run('SELECT * FROM items')).toEqual([{ id: 1, value: 'old' }]);
      await merge(request, produce, ignore, signal);
      const reopen = await fixture(file);
      try { expect(await reopen.run('SELECT * FROM items ORDER BY id')).toEqual([...first, ...second]); }
      finally { await reopen.close(); }
    } finally { await close(); await unlink(file); await rmdir(dir); }
  });

  it('forces ABORT for both insert and update when the table defaults to REPLACE', async () => {
    const { run, merge, close } = await fixture();
    try {
      await run('CREATE TABLE items (id INTEGER PRIMARY KEY, value TEXT UNIQUE ON CONFLICT REPLACE)');
      await run("INSERT INTO items VALUES (1,'one'),(2,'two')");
      for (const id of [1, 3]) {
        await expect(merge(request, push => push([{ id, value: 'two' }]), ignore, signal)).rejects.toThrow(/UNIQUE/);
        expect(await run('SELECT * FROM items ORDER BY id')).toEqual([{ id: 1, value: 'one' }, { id: 2, value: 'two' }]);
      }
    } finally { await close(); }
  });

  it('rejects ambiguous keys, invalid target text and lossy conversion instead of overwriting', async () => {
    const { run, merge, close } = await fixture();
    try {
      await run('CREATE TABLE items (id TEXT COLLATE NOCASE PRIMARY KEY, value INTEGER)');
      await run("INSERT INTO items VALUES ('a',1), ('nul',CAST(X'610062' AS TEXT)), ('bad',CAST(X'FF' AS TEXT))");
      for (const ids of [['A'], ['a','A'], ['nul'], ['bad']]) {
        const observe = vi.fn(ignore);
        await expect(merge({ ...request, preview: true }, push => push(ids.map(id => ({ id, value: 1 }))),
          observe, signal)).rejects.toThrow();
        expect(observe).not.toHaveBeenCalled();
      }
      await expect(merge(request, push => push([{ id: 'a', value: '002' }]), ignore, signal)).rejects.toThrow(/回读/);
      expect(await run("SELECT value FROM items WHERE id='a'")).toEqual([{ value: 1 }]);
    } finally { await close(); }
  });

  it.each([
    ['ordinary unique index', 'CREATE TABLE items(id TEXT UNIQUE, value TEXT)'],
    ['generated columns', 'CREATE TABLE items(id TEXT PRIMARY KEY, value TEXT, calc AS (value+1))'],
    ['trigger', 'CREATE TABLE items(id TEXT PRIMARY KEY, value TEXT)',
      'CREATE TRIGGER t AFTER UPDATE ON items BEGIN DELETE FROM items; END'],
    ['cascade', 'CREATE TABLE items(id TEXT PRIMARY KEY, value TEXT UNIQUE)',
      'CREATE TABLE child(v TEXT REFERENCES items(value) ON UPDATE CASCADE)'],
    ['temporary shadow', 'CREATE TABLE items(id TEXT PRIMARY KEY, value TEXT)',
      'CREATE TEMP TABLE items(id TEXT PRIMARY KEY, value TEXT)'],
  ])('checks %s before reading any source row', async (_name, ...ddl) => {
    const { native, merge, close } = await fixture();
    try {
      // The editor's statement splitter does not parse trigger bodies.
      for (const sql of ddl) native().run(sql);
      const produce = vi.fn(ignore);
      for (const preview of [true, false]) {
        await expect(merge({ ...request, preview }, produce, ignore, signal)).rejects.toThrow();
      }
      expect(produce).not.toHaveBeenCalled();
    } finally { await close(); }
  });

  it('preserves the editor transaction and exposes no merge on read-only connections', async () => {
    expect(new SqliteAdapter({ type: 'sqlite', readOnly: true } as ConnectionConfig)
      .capabilities['sql.verified-merge']).toBeUndefined();
    const { run, merge, close } = await fixture();
    try {
      await run('CREATE TABLE items(id INTEGER PRIMARY KEY, value TEXT)');
      await run('BEGIN');
      await run("INSERT INTO items VALUES (1,'uncommitted')");
      for (const preview of [true, false]) {
        await expect(merge({ ...request, preview }, ignore, ignore, signal)).rejects.toThrow(/事务/);
      }
      expect(await run('SELECT * FROM items')).toEqual([{ id: 1, value: 'uncommitted' }]);
      await run('ROLLBACK');
      expect(await run('SELECT * FROM items')).toEqual([]);
    } finally { await close(); }
  });
});
