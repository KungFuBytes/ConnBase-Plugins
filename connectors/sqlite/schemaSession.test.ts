import { mkdtemp, readFile, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { ConnectionConfig, DDLChangeRequest } from '../../sdk/driver';
import type { SchemaInspection, SqlSchemaSession } from '../../drivers/schemaSession';
import { SqliteAdapter } from './adapter';

vi.mock('sql.js/dist/sql-wasm.wasm?url&inline', async () => {
  const { createRequire } = await import('node:module');
  const path = createRequire(import.meta.url).resolve('sql.js/dist/sql-wasm.wasm');
  return { default: 'data:application/wasm;base64,' + (await readFile(path)).toString('base64') };
});

const read = { database: 'main', table: 'items', write: false };
const write = { ...read, write: true };
const column = { kind: 'column', name: 'memo', type: 'TEXT' } as const;
const index = { kind: 'index' as const, name: 'ix_memo', columns: ['memo','id'] };
const signal = new AbortController().signal;
const ddl: DDLChangeRequest = { connectionId: 'test', database: 'main', table: 'items',
  columns: [{ name: 'memo', type: 'TEXT', primaryKey: false, defaultValue: null, nullable: true, status: 'added' }] };

async function fixture(filePath = ':memory:', readOnly = false) {
  const adapter = new SqliteAdapter({ type: 'sqlite', filePath, readOnly } as ConnectionConfig);
  await adapter.connect();
  const native = () => (adapter as unknown as { db: import('sql.js').Database }).db;
  const sql = async (text: string) => {
    const response = await adapter.executeQuery(text);
    expect(response.hasError, response.results[0]?.error).toBe(false);
    return response.results[0]?.rows;
  };
  const session = adapter.capabilities['sql.schema-session'] as SqlSchemaSession;
  async function inspect() {
    let result!: SchemaInspection;
    await session(read, async context => { result = await context.inspect(); }, signal);
    return result;
  }
  return { adapter, native, sql, session, inspect, close: () => adapter.disconnect() };
}

describe('SQLite schema deployment', () => {
  it('distinguishes same-named files and memory instances while preserving a sibling plan through an index write', async () => {
    const dirs = await Promise.all(['left','right'].map(side => mkdtemp(join(tmpdir(), 'connbase-layout-' + side))));
    const files = dirs.map(dir => join(dir,'same.sqlite'));
    const databases = await Promise.all([...files, ':memory:', ':memory:'].map(file => fixture(file)));
    try {
      for (const db of databases) await db.sql('CREATE TABLE items(id INTEGER PRIMARY KEY); CREATE TABLE sibling(v TEXT)');
      const snapshots = await Promise.all(databases.map(db => db.inspect()));
      expect(new Set(snapshots.map(s => s.identity)).size).toBe(4);
      const db = databases[0];
      const sibling = async () => {
        let snapshot!: SchemaInspection;
        await db.session({ ...read, table: 'sibling' }, async s => { snapshot = await s.inspect(); }, signal);
        return snapshot;
      };
      const before = await sibling();
      await db.session(write, s => s.execute({ kind: 'index', name: 'ix_id', columns: ['id'] }), signal);
      expect(await sibling()).toEqual(before);
      const reopened = await fixture(files[0], true);
      try {
        expect((await reopened.inspect()).identity).toBe(snapshots[0].identity);
        expect((await reopened.inspect()).revision).not.toBe(snapshots[0].revision);
      } finally { await reopened.close(); }
    } finally {
      for (const db of databases) await db.close();
      for (const file of files) await unlink(file);
      for (const dir of dirs) await rmdir(dir);
    }
  });

  it('issues only main-qualified statements, commits after verification and preserves unrelated table revisions', async () => {
    const { native, sql, session, inspect, close } = await fixture();
    try {
      await sql('CREATE TABLE items(id INTEGER PRIMARY KEY); INSERT INTO items VALUES (1)');
      const spy = vi.spyOn(native(), 'export');
      const initial = await inspect();
      await session(write, async s => {
        expect(s.statement(column)).toBe('ALTER TABLE main."items" ADD COLUMN "memo" TEXT');
        expect(s.statement(index)).toBe('CREATE INDEX main."ix_memo" ON "items" ("memo", "id")');
      }, signal);
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
      await sql('CREATE TABLE other(id INTEGER PRIMARY KEY)');
      expect((await inspect()).revision).toBe(initial.revision);
      await session(write, async s => {
        await s.execute(column);
        const next = await s.inspect();
        expect(next.identity).toBe(initial.identity);
        expect(next.revision).not.toBe(initial.revision);
        expect(next.addableColumns).toEqual(['memo']);
        await s.execute(index);
        expect((await s.inspect()).addableIndexes).toEqual(['ix_memo']);
      }, signal);
      expect(await sql('SELECT * FROM items')).toEqual([{ id: 1, memo: null }]);
      const done = await inspect();
      expect(done.addableColumns).toEqual(['memo']);
      expect(done.structure.indexes[0].columns).toEqual(['memo','id']);
      expect(done.revision).toMatch(/^[a-f0-9]{64}$/);
    } finally { await close(); }
  });

  it('discards both aborted work and a failed final verification, including previous successful steps', async () => {
    const { sql, session, inspect, close } = await fixture();
    try {
      await sql('CREATE TABLE items(id INTEGER PRIMARY KEY)');
      const initial = await inspect();
      await expect(session(write, async s => { await s.execute(column); throw Error('verification failed'); }, signal))
        .rejects.toThrow('verification failed');
      const job = new AbortController();
      await expect(session(write, async s => { await s.execute(column); job.abort(); }, job.signal)).rejects.toThrow();
      await expect(session(write, async s => {
        await s.execute(column);
        await s.execute(column).catch(() => {});
      }, signal)).rejects.toThrow();
      expect(await inspect()).toEqual(initial);
    } finally { await close(); }
  });

  it('excludes constraints, generated columns and index expressions, visibility filters or sort order', async () => {
    const { sql, inspect, close } = await fixture();
    try {
      await sql(`CREATE TABLE items(id INTEGER PRIMARY KEY, required TEXT NOT NULL, def TEXT DEFAULT 'x',
        code TEXT UNIQUE, calc TEXT AS (upper(code)), checked INTEGER CHECK (checked > 0));
        CREATE INDEX partial ON items(code) WHERE code IS NOT NULL;
        CREATE INDEX reverse ON items(def DESC);
        CREATE INDEX expr ON items(upper(code));
        CREATE INDEX simple ON items(id,required)`);
      const result = await inspect();
      expect(result.structure.columns.map(c => c.name)).toContain('calc');
      expect(result.addableColumns).toEqual([]);
      expect(result.addableIndexes).toEqual(['simple']);
    } finally { await close(); }
  });

  it.each(['BEGIN', 'ATTACH DATABASE \':memory:\' AS extra','CREATE TEMP TABLE items(wrong TEXT)'])(
    'never edits a pending or shadowed session after %s', async setup => {
      const { adapter, sql, session, native, close } = await fixture();
      try {
        await sql('CREATE TABLE items(id INTEGER PRIMARY KEY)');
        native().run(setup);
        expect((await adapter.getTableStructure('main','items')).columns.map(c => c.name)).toEqual(['id']);
        expect(adapter.previewDDL(ddl)).toEqual(['ALTER TABLE main."items" ADD COLUMN "memo" TEXT']);
        expect((await adapter.applyDDL(ddl)).success).toBe(false);
        const work = vi.fn(async () => {});
        await expect(session(write, work, signal)).rejects.toThrow();
        await expect(session(read, work, signal)).rejects.toThrow();
        expect(work).not.toHaveBeenCalled();
        if (setup === 'BEGIN') native().run('ROLLBACK');
        expect((await adapter.getTableStructure('main','items')).columns.map(c => c.name)).toEqual(['id']);
      } finally { await close(); }
    });

  it('keeps the designer on main, refuses another table’s index and does not publish a failed disk save', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'connbase-schema-'));
    const file = join(dir, 'target.sqlite');
    const { adapter, sql, session, inspect, close } = await fixture(file);
    try {
      const create = { ...ddl, isNewTable: true };
      expect(adapter.previewDDL(create)[0]).toMatch(/^CREATE TABLE main\."items"/);
      await sql('CREATE TABLE items(id INTEGER PRIMARY KEY); CREATE TABLE other(v TEXT); CREATE INDEX other_ix ON other(v)');
      expect(() => adapter.previewDDL({ ...ddl, indexes: [
        { name: 'other_ix', columns: ['v'], unique: false, status: 'deleted' },
      ] })).toThrow(/不属于/);
      const before = await inspect();
      const data = await readFile(file);
      const save = vi.spyOn(adapter as unknown as { saveToDisk: () => void }, 'saveToDisk')
        .mockImplementation(() => { throw Error('filesystem failure'); });
      try {
        expect((await adapter.applyDDL(ddl)).success).toBe(false);
        await expect(session(write, s => s.execute(column), signal)).rejects.toThrow();
        expect(await inspect()).toEqual(before);
        expect(await readFile(file)).toEqual(data);
      } finally { save.mockRestore(); }
      const add = { ...ddl, indexes: [{ name: 'ix', columns: ['memo'], unique: false, status: 'added' as const }] };
      expect(adapter.previewDDL(add)[1]).toBe('CREATE INDEX main."ix" ON "items" ("memo")');
      expect((await adapter.applyDDL(add)).success).toBe(true);
      const readonly = await fixture(file, true);
      try {
        expect((await readonly.inspect()).addableIndexes).toEqual(['ix']);
        await expect(readonly.session(write, s => s.execute(column), signal)).rejects.toThrow(/只读/);
        await expect(readonly.session(read, s => s.execute(column), signal)).rejects.toThrow(/预览/);
        const drop = { ...ddl, columns: [], indexes: [{ ...add.indexes[0], status: 'deleted' as const }] };
        expect(adapter.previewDDL(drop)).toEqual(['DROP INDEX IF EXISTS main."ix"']);
        expect((await adapter.applyDDL(drop)).success).toBe(true);
        await expect(readonly.inspect()).rejects.toThrow(/文件已更改/);
      } finally { await readonly.close(); }
    } finally { await close(); await unlink(file); await rmdir(dir); }
  });
});
