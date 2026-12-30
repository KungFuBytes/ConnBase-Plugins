import { mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Database } from 'sql.js';
import type { ConnectionConfig } from '../../sdk/driver';
import type { SqlCatalogRequest, SqlCatalogSearch } from '../../drivers/catalogSearch';
import { SqliteAdapter } from './adapter';

vi.mock('sql.js/dist/sql-wasm.wasm?url&inline', async () => {
  const { createRequire } = await import('node:module');
  const path = createRequire(import.meta.url).resolve('sql.js/dist/sql-wasm.wasm');
  return { default: 'data:application/wasm;base64,' + (await readFile(path)).toString('base64') };
});

const signal = new AbortController().signal;
const search = { action: 'search', database: 'memory', type: 'any', field: 'name', query: '', limit: 1, offset: 0 } as const;
const table = { database: 'memory', name: 'A_%', type: 'table' } as const;
const view = { database: 'memory', name: 'B_%', type: 'view' } as const;
const resolve = { action: 'resolve', ...table } as const;

async function fixture(filePath = ':memory:', readOnly = false) {
  const adapter = new SqliteAdapter({ type: 'sqlite', filePath, readOnly } as ConnectionConfig);
  await adapter.connect();
  const catalog = adapter.capabilities['sql.catalog-search'] as SqlCatalogSearch;
  const db = (adapter as unknown as { db: Database }).db;
  return { db, catalog, adapter };
}

describe('SQLite catalog search', () => {
  it('uses only main metadata and never counts tables or evaluates views', async () => {
    const { db, catalog, adapter } = await fixture();
    try {
      db.run('CREATE TABLE "A_%" (id INTEGER PRIMARY KEY AUTOINCREMENT, "n_%" TEXT, "n2_%" GENERATED ALWAYS AS (id+1));' +
        'CREATE VIEW "B_%" AS SELECT * FROM "A_%"; CREATE TABLE sqliteX (id INTEGER);' +
        'CREATE TEMP TABLE "a_%" (overshadow TEXT); CREATE TEMP TABLE tmp (id INT);' +
        "ATTACH ':memory:' AS aux; CREATE TABLE aux.extra(id INTEGER);");
      const prepared = vi.spyOn(db, 'prepare');
      expect(await adapter.getSchemaTree()).toEqual({ databases: [{ name: 'memory',
        tables: [{ name: table.name, type: 'table' }, { name: 'sqliteX', type: 'table' }],
        views: [{ name: view.name, type: 'view' }] }] });
      expect(prepared).toHaveBeenCalledOnce();
      expect(await catalog({ action: 'databases' }, signal)).toEqual({ kind: 'names', names: ['memory'] });
      expect(await catalog({ action: 'schemas', database: 'memory' }, signal)).toEqual({ kind: 'names', names: [] });
      expect(await catalog(search, signal)).toEqual({ kind: 'objects', items: [table], hasMore: true });
      expect(await catalog({ ...search, offset: 1, query: '_%' }, signal)).toEqual({
        kind: 'objects', items: [view], hasMore: false });
      expect(await catalog({ ...search, field: 'column', query: '_%', limit: 4 }, signal)).toEqual({
        kind: 'objects', items: [table, view].flatMap(item => [{ ...item, column: 'n_%' }, { ...item, column: 'n2_%' }]),
        hasMore: false });
      expect(await catalog({ ...search, type: 'table', query: 'a_%' }, signal)).toEqual({
        kind: 'objects', items: [table], hasMore: false });
      expect(await catalog({ ...search, query: "' OR 1=1 --" }, signal)).toEqual({
        kind: 'objects', items: [], hasMore: false });
      await expect(catalog(resolve, signal)).rejects.toThrow(/临时/);
      expect(await catalog({ action: 'resolve', ...view }, signal)).toEqual({ kind: 'objects', items: [view], hasMore: false });
      for (const [sql] of prepared.mock.calls) {
        expect(sql).toMatch(/^SELECT /);
        expect(sql).toMatch(/(?:main|temp)\.sqlite_schema/);
        expect(sql).not.toMatch(/COUNT\s*\(|\b(?:INSERT|UPDATE|DROP|ALTER|DELETE|CREATE)\b|A_%|B_%|1=1 --/i);
      }
      db.run('DROP TABLE temp."a_%"');
      expect(await catalog(resolve, signal)).toEqual({ kind: 'objects', items: [table], hasMore: false });
      for (const req of [{ ...resolve, name: 'a_%' }, { ...resolve, type: 'view' as const }]) {
        expect(await catalog(req, signal)).toEqual({ kind: 'objects', items: [], hasMore: false });
      }
    } finally { await adapter.disconnect(); }
  });

  it('rejects invalid shapes, ranges, cross-database names and cancellation before reading', async () => {
    const { db, catalog, adapter } = await fixture();
    try {
      const prepared = vi.spyOn(db, 'prepare');
      for (const extra of [
        { database: 'main' }, { schema: 'main' }, { offset: -1 }, { offset: 1000001 }, { offset: NaN },
        { limit: 0 }, { limit: 101 }, { limit: '1' }, { limit: 0.5 }, { field: 'column' }, { field: 'other' },
        { type: 'trigger' }, { query: 'x'.repeat(129) }, { query: '\0' }, { sql: 'SELECT 1' }, { action: 'list' },
      ]) {
        await expect(catalog({ ...search, ...extra } as SqlCatalogRequest, signal)).rejects.toThrow(/目录/);
      }
      await expect(catalog(search, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
      expect(prepared).not.toHaveBeenCalled();
      const abort = new AbortController();
      const pending = catalog(search, abort.signal);
      await Promise.resolve();
      abort.abort();
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      expect(await catalog({ ...search, offset: 1000000, limit: 100, query: 'x'.repeat(128) }, signal))
        .toEqual({ kind: 'objects', items: [], hasMore: false });
    } finally { await adapter.disconnect(); }
  });

  it('uses the file alias on read-only connections and rejects a replaced source image', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'cb-catalog-'));
    const file = join(folder, 'catalog.sqlite');
    const writer = await fixture();
    try {
      writer.db.run('CREATE TABLE t (id INTEGER)');
      const bytes = writer.db.export();
      await writeFile(file, bytes);
      const { adapter, catalog } = await fixture(file, true);
      try {
        const database = 'catalog.sqlite';
        expect(await catalog({ action: 'databases' }, signal)).toEqual({ kind: 'names', names: [database] });
        expect(await catalog({ ...search, database }, signal)).toEqual({
          kind: 'objects', items: [{ database, name: 't', type: 'table' }], hasMore: false });
        expect(new Uint8Array(await readFile(file))).toEqual(bytes);
        await writeFile(file, new Uint8Array(3));
        await expect(catalog({ ...search, database }, signal)).rejects.toThrow(/文件/);
      } finally { await adapter.disconnect(); }
    } finally {
      await writer.adapter.disconnect();
      await unlink(file);
      await rmdir(folder);
    }
  });
});
