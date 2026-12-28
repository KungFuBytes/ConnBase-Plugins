import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PostgresAdapter } from '../../drivers/postgresql/adapter';
import type { SqlSchemaSession } from '../../drivers/schemaSession';
import type { ConnectionConfig, DDLChangeRequest } from '../../sdk/driver';

const pg = createRequire(new URL('../../drivers/postgresql/adapter.ts', import.meta.url))('pg');
const scope = { database: 'sandbox', schema: 'audit', table: 't', write: true };
const column = { kind: 'column', name: 'x', type: 'text' } as const;
const addColumn = 'ALTER TABLE "audit"."t" ADD COLUMN "x" text';
const index = { kind: 'index' as const, name: 'idx', columns: ['id', 'x'] };
const addIndex = 'CREATE INDEX "idx" ON "audit"."t" ("id", "x")';
const drop: DDLChangeRequest = {
  connectionId: 'isolated', database: 'sandbox', schema: 'audit', table: 't', columns: [],
  indexes: [{ name: 'by_id', columns: ['id'], status: 'deleted', unique: false }],
};

function fixture(options: { readOnly?: boolean; wrongTable?: boolean; stale?: boolean; lostCommit?: boolean } = {}) {
  const db = new PostgresAdapter({ type: 'postgresql', readOnly: options.readOnly } as ConnectionConfig, '127.0.0.1', 0);
  const seen: string[] = [];
  const abort = new AbortController();
  const connected = vi.spyOn(pg.Client.prototype, 'connect').mockResolvedValue(undefined);
  const closed = vi.spyOn(pg.Client.prototype, 'end').mockResolvedValue(undefined);
  vi.spyOn(pg.Client.prototype, 'query').mockImplementation(async (...args: unknown[]) => {
    const sql: string = typeof args[0] === 'string' ? args[0] : (args[0] as { text: string }).text;
    seen.push(sql);
    if (sql === 'COMMIT' && options.lostCommit) throw Error('internal details');
    if (sql.includes('SELECT idx.oid')) {
      expect(args[1]).toEqual(['audit', 't', 'by_id']);
      expect(sql).toContain('i.indrelid=t.oid');
      expect(sql).toContain('c.conindid=idx.oid');
      return { rows: options.wrongTable ? [] : [{ oid: 27 }] };
    }
    if (sql.includes('SELECT 1 FROM pg_catalog.pg_class WHERE oid=')) {
      expect(args[1]).toEqual([27]);
      return { rows: options.stale ? [{ oid: 27 }] : [] };
    }
    if (sql.includes('FROM pg_class t')) return { rows: [{ dbid: 2, namespace: 4, oid: 11 }] };
    if (sql.includes('FROM pg_attribute a JOIN pg_type')) {
      return { rows: [
        { attname: 'id', type: 'integer', pk: true, attnotnull: true, plain: false, def: null, comment: null },
        { attname: 'amount', type: 'numeric(12,2)', plain: true, attoptions: ['pg_attver=123'], comment: null },
        { attname: 'hidden', type: 'text', plain: false, comment: null },
      ] };
    }
    if (sql.includes('FROM pg_index i JOIN')) return { rows: [
      { relname: 'valid', names: ['amount','id'], plain: true, comment: null },
      { relname: 'partial', names: ['amount'], plain: false, comment: null },
    ] };
    return { rows: [], command: sql.split(' ')[0] };
  });
  const session = db.capabilities['sql.schema-session'] as SqlSchemaSession;
  return { db, session, abort, signal: abort.signal, connected, closed, seen };
}

afterEach(() => vi.restoreAllMocks());

describe('PostgreSQL schema sessions', () => {
  it('only advertises native PostgreSQL, with read-only inspection and a stable snapshot', async () => {
    for (const type of ['kingbase','opengauss']) {
      const adapter = new PostgresAdapter({ type } as ConnectionConfig, '127.0.0.1', 0);
      expect(adapter.capabilities['sql.schema-session']).toBeUndefined();
    }
    const f = fixture({ readOnly: true });
    await expect(f.session(scope, vi.fn(), f.signal)).rejects.toThrow(/只读/);
    expect(f.connected).not.toHaveBeenCalled();
    await f.session({ ...scope, write: false }, async session => {
      const info = await session.inspect();
      expect(info.addableColumns).toEqual(['amount']);
      expect(info.addableIndexes).toEqual(['valid']);
      expect(info.structure.indexes[0].columns).toEqual(['amount','id']);
      expect(session.statement(column)).toBe(addColumn);
      expect(session.statement(index)).toBe(addIndex);
    }, f.signal);
    expect(f.seen).toContain('BEGIN READ ONLY');
    expect(f.seen).toContain('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    expect(f.seen).toContain('LOCK TABLE ONLY "audit"."t" IN ACCESS SHARE MODE');
    expect(f.seen.at(-1)).toBe('ROLLBACK');
    expect(f.closed).toHaveBeenCalledOnce();
  });

  it('locks before executing and commits only after the caller has verified both steps', async () => {
    const f = fixture();
    await f.session(scope, async session => {
      await session.execute(column);
      await session.execute(index);
      await session.inspect();
      expect(f.seen).not.toContain('COMMIT');
    }, f.signal);
    const lock = f.seen.indexOf('LOCK TABLE ONLY "audit"."t" IN ACCESS EXCLUSIVE MODE');
    expect(lock).toBeGreaterThan(0);
    expect(f.seen.indexOf(addColumn)).toBeGreaterThan(lock);
    expect(f.seen.indexOf(addIndex)).toBeGreaterThan(f.seen.indexOf(addColumn));
    expect(f.seen.at(-1)).toBe('COMMIT');
    expect(f.closed).toHaveBeenCalledOnce();
  });

  it('rolls back even if the caller catches a rejected raw SQL step', async () => {
    const f = fixture();
    await expect(f.session(scope, async session => {
      await session.execute(column);
      await session.execute({ ...column, type: 'text; DROP TABLE public.t' }).catch(() => {});
    }, f.signal)).rejects.toThrow();
    expect(f.seen).toContain(addColumn);
    expect(f.seen.join('\n')).not.toContain('DROP TABLE');
    expect(f.seen.at(-1)).toBe('ROLLBACK');
  });

  it('closes the dedicated client on cancellation and never commits', async () => {
    const f = fixture();
    await expect(f.session(scope, async session => {
      await session.execute(column);
      f.abort.abort();
    }, f.signal)).rejects.toThrow();
    expect(f.seen).not.toContain('COMMIT');
    expect(f.closed).toHaveBeenCalledOnce();
  });

  it('reports unknown commit without retry or exposing native errors', async () => {
    const f = fixture({ lostCommit: true });
    await expect(f.session(scope, s => s.execute(column), f.signal)).rejects.toThrow(/^提交结果未知，请先核对目标表。$/);
    expect(f.seen.at(-1)).toBe('COMMIT');
    expect(f.closed).toHaveBeenCalledOnce();
  });
});

describe('PostgreSQL designer index scope', () => {
  it('qualifies the drop and verifies its ownership and disappearance on the same client', async () => {
    const f = fixture();
    const sql = 'DROP INDEX "audit"."by_id"';
    expect(f.db.previewDDL(drop)).toEqual([sql]);
    expect(await f.db.applyDDL(drop)).toEqual({ success: true, statements: [sql] });
    const lock = f.seen.indexOf('LOCK TABLE ONLY "audit"."t" IN ACCESS EXCLUSIVE MODE');
    expect(lock).toBeGreaterThan(0);
    expect(f.seen.indexOf(sql)).toBeGreaterThan(lock);
    expect(f.seen.at(-1)).toBe('COMMIT');
    expect(f.connected).toHaveBeenCalledOnce();
  });

  it.each(['wrongTable','stale'] as const)('fails closed for %s', async flag => {
    const f = fixture({ [flag]: true });
    expect((await f.db.applyDDL(drop)).success).toBe(false);
    expect(f.seen.some(sql => sql.startsWith('DROP INDEX'))).toBe(flag === 'stale');
    expect(f.seen.at(-1)).toBe('ROLLBACK');
  });

  it('refuses new-table drops and identifiers that PostgreSQL would truncate', async () => {
    const f = fixture();
    for (const request of [{ ...drop, isNewTable: true }, { ...drop, schema: '长'.repeat(22) }]) {
      expect((await f.db.applyDDL(request)).success).toBe(false);
    }
    expect(f.connected).not.toHaveBeenCalled();
  });
});
