import { mkdtemp, readFile, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { ConnectionConfig } from '../../sdk/driver';
import type { SqlSchemaSession } from '../../drivers/schemaSession';
import type { CreateDefinition, CreateRequest, SqlSchemaCreate } from '../../drivers/schemaCreate';
import { SqliteAdapter } from './adapter';

vi.mock('sql.js/dist/sql-wasm.wasm?url&inline', async () => {
  const { createRequire } = await import('node:module');
  const path = createRequire(import.meta.url).resolve('sql.js/dist/sql-wasm.wasm');
  return { default: 'data:application/wasm;base64,' + (await readFile(path)).toString('base64') };
});

const signal = new AbortController().signal;
const simple: CreateDefinition = { columns: [
  { name: 'id', type: 'INTEGER', nullable: true },
  { name: 'label', type: 'TEXT', nullable: true },
], primaryKey: ['id'] };

async function fixture(filePath = ':memory:', readOnly = false) {
  const adapter = new SqliteAdapter({ type: 'sqlite', filePath, readOnly } as ConnectionConfig);
  await adapter.connect();
  const native = () => (adapter as unknown as { db: import('sql.js').Database }).db;
  const create = adapter.capabilities['sql.schema-create'] as SqlSchemaCreate;
  const session = adapter.capabilities['sql.schema-session'] as SqlSchemaSession;
  const source = (table: string) => create({ action: 'source', database: 'main', table }, signal);
  async function plan(table: string, definition = simple) {
    const target = { database: 'main', table, definition };
    const result = await create({ action: 'probe', ...target }, signal);
    if (result.kind !== 'missing') throw Error('Missing probe result');
    return { action: 'create' as const, ...target, expected: result.identity, sql: result.sql };
  }
  return { adapter, native, source, plan, session, create, close: () => adapter.disconnect() };
}

describe('SQLite missing table deployment', () => {
  it('round-trips an integer rowid, ordered composite PK and no PK without copying rows', async () => {
    const db = await fixture();
    try {
      db.native().run(`CREATE TABLE items(id INTEGER PRIMARY KEY, label TEXT);
        INSERT INTO items VALUES (9, 'source');
        CREATE TABLE detail(tenant INTEGER NOT NULL, seq INTEGER NOT NULL, note TEXT, PRIMARY KEY(seq,tenant));
        CREATE TABLE raw(payload BLOB, rate REAL, value NUMERIC)`);
      for (const [table, keys] of [['items',['id']],['detail',['seq','tenant']],['raw',[]]] as const) {
        const source = await db.source(table);
        if (source.kind !== 'source') throw Error('Missing source');
        expect(source.definition.primaryKey).toEqual(keys);
        if (table === 'items') expect(source.definition).toEqual(simple);
        if (table === 'detail') expect(source.definition.columns.map(c => c.nullable)).toEqual([false,false,true]);
        await db.session({ database: 'main', table, write: false }, async s => {
          const snapshot = await s.inspect();
          expect(source).toMatchObject({ identity: snapshot.identity, revision: snapshot.revision });
        }, signal);
        const request = await db.plan(table + '_copy', source.definition);
        expect(request.sql).toMatch(/^CREATE TABLE main\."/);
        expect(request.sql).not.toContain(';');
        expect(request.expected).toMatch(/^[a-f0-9]{64}$/);
        const created = await db.create(request, signal);
        expect(created).toEqual({ kind: 'created', definition: source.definition,
          identity: (await db.source(request.table)).identity, rows: 0 });
        expect(db.native().exec('SELECT count(*) FROM main.' + request.table)[0].values).toEqual([[0]]);
        await expect(db.create(request, signal)).rejects.toThrow();
      }
      db.native().run("INSERT INTO items_copy(label) VALUES ('new')");
      expect(db.native().exec('SELECT id,label FROM items_copy')[0].values).toEqual([[1,'new']]);
      expect(db.native().exec('SELECT * FROM items')[0].values).toEqual([[9,'source']]);
    } finally { await db.close(); }
  });

  it('rejects options, constraints and related objects that a plain CREATE cannot retain', async () => {
    const db = await fixture();
    try {
      for (const [i, ddl] of [
        '(id INTEGER PRIMARY KEY AUTOINCREMENT)', '(v TEXT DEFAULT NULL)', '(v TEXT UNIQUE)',
        '(v INTEGER CHECK(v>0))', '(v TEXT COLLATE NOCASE)', '(v TEXT NOT NULL ON CONFLICT IGNORE)',
        '(id INTEGER PRIMARY KEY DESC)', '(v INTEGER REFERENCES parent(id))',
        '(v INTEGER, calc INTEGER AS (v+1))', '(id INTEGER PRIMARY KEY) WITHOUT ROWID',
        '(v TEXT) STRICT', '(v VARCHAR(8))', '(v TEXT, constraint pk PRIMARY KEY(v))',
      ].entries()) {
        db.native().run('CREATE TABLE bad' + i + ddl);
        await expect(db.source('bad' + i)).rejects.toThrow();
      }
      db.native().run(`CREATE TABLE a(v TEXT); CREATE INDEX spare ON a(v);
        CREATE TABLE b(v TEXT); CREATE TRIGGER hook AFTER INSERT ON b BEGIN SELECT 1; END;
        CREATE VIEW c AS SELECT * FROM b`);
      for (const name of ['a','b','c','missing']) await expect(db.source(name)).rejects.toThrow();
      for (const name of ['A','B','C','Spare','Hook']) await expect(db.plan(name)).rejects.toThrow();
    } finally { await db.close(); }
  });

  it('rechecks incoming references from empty children before creating a missing parent', async () => {
    const db = await fixture();
    try {
      const definition = { columns: [{ name: 'sku', type: 'INTEGER', nullable: true }], primaryKey: ['sku'] };
      const plan = await db.plan('parent', definition);
      db.native().run('PRAGMA foreign_keys=OFF; CREATE TABLE "child""one"(parent_id INTEGER REFERENCES PaReNt(id))');
      const spy = vi.spyOn(db.native(), 'export');
      try {
        await expect(db.plan('PARENT', definition)).rejects.toThrow(/外键/);
        await expect(db.plan('parent', simple)).rejects.toThrow(/外键/);
        await expect(db.create(plan, signal)).rejects.toThrow(/外键/);
        expect(spy).not.toHaveBeenCalled();
      } finally { spy.mockRestore(); }
      expect(db.native().exec("SELECT name FROM main.sqlite_schema WHERE type='table'")[0].values).toEqual([['child"one']]);
      expect(db.native().exec('SELECT count(*) FROM "child""one"')[0].values).toEqual([[0]]);
      await db.create(await db.plan('unrelated'), signal);
      db.native().run('DROP TABLE "child""one"');
      await db.create(plan, signal);
    } finally { await db.close(); }
  });

  it.each(['CREATE VIRTUAL TABLE docs USING fts3(body)', 'CREATE TABLE pragma_foreign_key_list(dummy TEXT)'])(
    'refuses both probe and write when foreign key inspection is unverifiable: %s', async setup => {
      const db = await fixture();
      try {
        const plan = await db.plan('target');
        db.native().run(setup);
        await expect(db.plan('target')).rejects.toThrow(/外键/);
        await expect(db.create(plan, signal)).rejects.toThrow(/外键/);
        expect(db.native().exec("SELECT 1 FROM main.sqlite_schema WHERE name='target'")).toEqual([]);
      } finally { await db.close(); }
    });

  it('binds SQL, definition, namespace and session without exporting a preview or rejected plan', async () => {
    const db = await fixture(), other = await fixture();
    try {
      const spy = vi.spyOn(db.native(), 'export');
      const request = await db.plan('target');
      expect((await other.plan('target')).expected).not.toEqual(request.expected);
      await expect(other.create(request, signal)).rejects.toThrow();
      const renamed = await db.plan('renamed');
      const different = await db.plan('target', { ...simple, primaryKey: [] });
      await expect(db.create({ ...different, expected: request.expected }, signal)).rejects.toThrow();
      for (const change of [
        { expected: renamed.expected }, { sql: request.sql + '; DROP TABLE source' }, { definition: { ...simple, primaryKey: [] } },
        { database: 'outside' }, { schema: 'temp' }, { table: 'sqlite_forbidden' }, { raw: request.sql },
      ]) await expect(db.create({ ...request, ...change } as CreateRequest, signal)).rejects.toThrow();
      const stop = new AbortController();
      stop.abort();
      await expect(db.create(request, stop.signal)).rejects.toThrow();
      db.native().run('BEGIN; CREATE TABLE pending(v TEXT)');
      await expect(db.create(request, signal)).rejects.toThrow();
      db.native().run('ROLLBACK; CREATE TEMP TABLE target(v TEXT)');
      await expect(db.create(request, signal)).rejects.toThrow();
      db.native().run('DROP TABLE temp.target; CREATE TABLE TARGET(id INTEGER)');
      await expect(db.create(request, signal)).rejects.toThrow();
      expect(spy).not.toHaveBeenCalled();
    } finally { await db.close(); await other.close(); }
  });

  it('discards a staged CREATE on a failed empty-table check and reports a post-publication failure', async () => {
    const db = await fixture();
    try {
      const plan = await db.plan('target');
      const original = db.native();
      const proto = Object.getPrototypeOf(original) as import('sql.js').Database;
      const exec = proto.exec;
      const inject = vi.spyOn(proto, 'exec').mockImplementation(function(this: typeof original, sql: string) {
        if (this !== original && /SELECT count\(\*\) FROM main\."target"/i.test(sql)) {
          this.run('INSERT INTO main.target VALUES (1,NULL)');
        }
        return exec.call(this, sql);
      });
      try { await expect(db.create(plan, signal)).rejects.toThrow(/行数/); }
      finally { inject.mockRestore(); }
      expect(await db.plan('target')).toEqual(plan);
      const close = original.close.bind(original);
      const after = vi.spyOn(original, 'close').mockImplementationOnce(() => {
        close();
        throw Error('post-commit failure');
      });
      try { await expect(db.create(plan, signal)).rejects.toThrow(/^提交结果未知/); }
      finally { after.mockRestore(); }
      expect(await db.source('target')).toMatchObject({ definition: simple });
    } finally { await db.close(); }
  });

  it('retains sibling plans across atomic saves, blocks a stale adapter and protects a failed commit', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'connbase-create-'));
    const file = join(dir, 'db.sqlite');
    const db = await fixture(file);
    try {
      const a = await db.plan('first'), b = await db.plan('second');
      const stale = await fixture(file);
      try {
        const plan = await stale.plan('stale');
        await db.create(a, signal);
        await expect(stale.create(plan, signal)).rejects.toThrow();
      } finally { await stale.close(); }
      expect(await db.plan('second')).toEqual(b);
      const before = await readFile(file);
      const save = vi.spyOn(db.adapter as unknown as { saveToDisk: () => void }, 'saveToDisk')
        .mockImplementationOnce(() => { throw Error('simulated failed save'); });
      try { await expect(db.create(b, signal)).rejects.toThrow(); }
      finally { save.mockRestore(); }
      expect(await readFile(file)).toEqual(before);
      expect(await db.plan('second')).toEqual(b);
      await db.create(b, signal);
      const fresh = await fixture(file, true);
      try {
        for (const name of ['first','second']) expect(await fresh.source(name)).toMatchObject({ definition: simple });
        await expect(fresh.create(await db.plan('third'), signal)).rejects.toThrow();
        await expect(fresh.source('third')).rejects.toThrow();
      } finally { await fresh.close(); }
    } finally { await db.close(); await unlink(file); await rmdir(dir); }
  });
});
