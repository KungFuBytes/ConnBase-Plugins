import { mkdtemp, readFile, rmdir, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { ConnectionConfig } from '../../sdk/driver';
import type { SqlRowStream, SqlVerifiedMerge } from '../../drivers/tableStream';
import type { SqlVerifiedReplace } from '../../drivers/verifiedReplace';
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
async function fixture(filePath = ':memory:', readOnly = false) {
  const adapter = new SqliteAdapter({ type: 'sqlite', filePath, readOnly } as ConnectionConfig);
  await adapter.connect();
  const run = async (sql: string) => {
    const result = await adapter.executeQuery(sql);
    expect(result.hasError, result.results[0]?.error).toBe(false);
    return result.results[0]?.rows;
  };
  const merge = adapter.capabilities['sql.verified-merge'] as SqlVerifiedMerge;
  const native = () => (adapter as unknown as { db: import('sql.js').Database }).db;
  const stream = adapter.capabilities['sql.stream-rows'] as SqlRowStream;
  return { native, adapter, run, merge, stream, close: () => adapter.disconnect() };
}

describe('SQLite streaming source', () => {
  const query = { database: 'main', sql: 'SELECT id, value FROM main.items', fields: ['id','value'] };
  const committed = { ...query, requireCommitted: true };
  const projected = { ...query, sql: "SELECT id, CASE WHEN typeof(value)='text' THEN hex(value) ELSE value END AS value FROM main.items" };

  it.each([['UTF-16le','496C'],['UTF-16be','6C49']])('rejects ambiguous bytes from %s before streaming', async (encoding, hex) => {
    const { run, stream, close } = await fixture();
    try {
      await run("PRAGMA encoding='" + encoding + "'");
      await run('CREATE TABLE items(id INTEGER PRIMARY KEY, value TEXT)');
      await run("INSERT INTO items VALUES (1,'汉')");
      // Both byte sequences are also valid UTF-8, but decode to unrelated ASCII.
      expect(await run('SELECT value,hex(value) AS bytes FROM items')).toEqual([{ value: '汉', bytes: hex }]);
      const push = vi.fn(ignore);
      await expect(stream(committed, push, signal)).rejects.toThrow(/UTF-8/);
      await expect(stream(projected, push, signal)).rejects.toThrow(/UTF-8/);
      await expect(stream(query, push, signal)).rejects.toThrow(/UTF-8/);
      expect(push).not.toHaveBeenCalled();
      expect(await run('SELECT * FROM items')).toEqual([{ id: 1, value: '汉' }]);
    } finally { await close(); }
  });

  it.each(['UTF-16le','UTF-16be'])('does not review or change a %s target', async encoding => {
    const { adapter, run, merge, close } = await fixture();
    try {
      await run("PRAGMA encoding='" + encoding + "'");
      await run('CREATE TABLE items(id INTEGER PRIMARY KEY, value TEXT)');
      await run("INSERT INTO items VALUES (1,'汉')");
      const replace = adapter.capabilities['sql.verified-replace'] as SqlVerifiedReplace;
      const observe = vi.fn(ignore), review = vi.fn(async () => undefined), verified = vi.fn();
      const { mode, ...target } = request;
      for (const preview of [true, false]) {
        await expect(merge({ ...target, mode, preview }, async push => push([{ id: 1, value: 'new' }]), observe, signal))
          .rejects.toThrow(/UTF-8/);
        await expect(replace({ ...target, preview }, review, verified, signal)).rejects.toThrow(/UTF-8/);
      }
      expect(observe).not.toHaveBeenCalled();
      expect(review).not.toHaveBeenCalled();
      expect(verified).not.toHaveBeenCalled();
      expect(await run('SELECT * FROM items')).toEqual([{ id: 1, value: '汉' }]);
    } finally { await close(); }
  });
  it.each([false, true])('refuses a stale preview or an external write during the last push (readOnly=%s)', async readOnly => {
    const dir = await mkdtemp(join(tmpdir(), 'connbase-stream-'));
    const file = join(dir, 'source.sqlite');
    const writer = await fixture(file);
    try {
      await writer.run('CREATE TABLE items(id INTEGER PRIMARY KEY, value TEXT)');
      await writer.run("INSERT INTO items VALUES (1,'original')");
      const source = await fixture(file, readOnly);
      try {
        expect(source.adapter.capabilities['sql.committed-stream']).toBe(true);
        const preview = vi.fn(ignore);
        await source.stream(committed, preview, signal);
        expect(preview).toHaveBeenCalledExactlyOnceWith([{ id: 1, value: 'original' }]);
        await writer.run("UPDATE items SET value='external'");
        const push = vi.fn(ignore);
        await expect(source.stream(committed, push, signal)).rejects.toThrow(/文件已更改/);
        await expect(source.stream(query, push, signal)).rejects.toThrow(/文件已更改/);
        expect(push).not.toHaveBeenCalled();
      } finally { await source.close(); }
      const fresh = await fixture(file, readOnly);
      try {
        await expect(fresh.stream(committed, async rows => {
          expect(rows).toEqual([{ id: 1, value: 'external' }]);
          await writer.run("UPDATE items SET value='modified'");
        }, signal)).rejects.toThrow(/文件已更改/);
        expect(await writer.run('SELECT value FROM items')).toEqual([{ value: 'modified' }]);
      } finally { await fresh.close(); }
    } finally { await writer.close(); await unlink(file); await rmdir(dir); }
  });

  it('rejects pending edits for transfer but preserves ordinary session-visible streams and rollback', async () => {
    const { run, stream, close } = await fixture();
    try {
      await run('CREATE TABLE items(id INTEGER PRIMARY KEY, value TEXT)');
      await run('BEGIN');
      await run("INSERT INTO items VALUES (1,'pending')");
      const read = vi.fn(ignore);
      await expect(stream(committed, read, signal)).rejects.toThrow(/事务/);
      expect(read).not.toHaveBeenCalled();
      await stream(query, read, signal);
      expect(read).toHaveBeenCalledExactlyOnceWith([{ id: 1, value: 'pending' }]);
      await run('ROLLBACK');
      await stream(committed, read, signal);
      expect(read).toHaveBeenCalledTimes(1);
    } finally { await close(); }
  });

  it('persists CTE and commented writes with RETURNING, and rejects unsaved partial results', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'connbase-returning-'));
    const file = join(dir, 'source.sqlite');
    const { adapter, run, stream, close } = await fixture(file);
    try {
      await run('CREATE TABLE items(id INTEGER PRIMARY KEY, value TEXT)');
      expect(await run("WITH src AS (SELECT 1 AS id) INSERT INTO items SELECT id,'saved' FROM src RETURNING id"))
        .toEqual([{id:1}]);
      const fresh = await fixture(file);
      try { expect(await fresh.run('SELECT * FROM items')).toEqual([{id:1,value:'saved'}]); }
      finally { await fresh.close(); }
      await run("/* update */ UPDATE items SET value='edited' WHERE id=1 RETURNING value");
      const check = await fixture(file,true);
      try {
        expect(await check.run('WITH src AS (SELECT * FROM items) SELECT * FROM src')).toEqual([{id:1,value:'edited'}]);
        expect((await check.adapter.executeQuery("WITH src AS (SELECT 1) DELETE FROM items RETURNING id")).hasError).toBe(true);
      } finally { await check.close(); }
      const result = await adapter.executeQuery("WITH src AS (SELECT 2) INSERT INTO items SELECT *, 'pending' FROM src RETURNING id; SELECT * FROM missing");
      expect(result.hasError).toBe(true);
      await expect(stream(committed, vi.fn(ignore), signal)).rejects.toThrow(/未保存/);
    } finally {
      await close();
      await unlink(file);
      await rmdir(dir);
    }
  });

  it('rejects an in-memory partial script when a later failure prevented the file save', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'connbase-stream-'));
    const file = join(dir, 'source.sqlite');
    const { adapter, run, stream, close } = await fixture(file);
    try {
      await run('CREATE TABLE items(id INTEGER PRIMARY KEY, value TEXT)');
      const snapshot = await readFile(file);
      const result = await adapter.executeQuery("INSERT INTO items VALUES (1,'memory only'); SELECT * FROM missing");
      expect(result.hasError).toBe(true);
      const read = vi.fn(ignore);
      await expect(stream(committed, read, signal)).rejects.toThrow(/未保存/);
      expect(read).not.toHaveBeenCalled();
      expect(await readFile(file)).toEqual(snapshot);
      await stream(query, read, signal);
      expect(read).toHaveBeenCalledExactlyOnceWith([{ id: 1, value: 'memory only' }]);
    } finally { await close(); await unlink(file); await rmdir(dir); }
  });
});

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
