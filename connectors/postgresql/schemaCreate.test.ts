import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PostgresAdapter } from '../../drivers/postgresql/adapter';
import type { CreateDefinition, SqlSchemaCreate } from '../../drivers/schemaCreate';
import type { SqlSchemaSession } from '../../drivers/schemaSession';
import type { ConnectionConfig } from '../../sdk/driver';

const pg = createRequire(new URL('../../drivers/postgresql/adapter.ts', import.meta.url))('pg');
const scope = { database: 'sandbox', schema: 'audit', table: 'items' };
const definition: CreateDefinition = {
  columns: [
    { name: 'tenant', type: 'integer', nullable: false },
    { name: 'sku', type: 'text', nullable: false },
    { name: 'amount', type: 'numeric(12,2)', nullable: true },
  ],
  primaryKey: ['sku','tenant'],
};

function fixture(readOnly = false) {
  const db = new PostgresAdapter({ type: 'postgresql', database: scope.database, readOnly } as ConnectionConfig, '127.0.0.1', 0);
  const controller = new AbortController();
  const state = { occupied: false, namespace: 20, noKey: false, special: false, extraIndex: false,
    failCommit: false, changeAfterCreate: false, nonempty: false, wrongType: false, nativeError: false };
  const seen: string[] = [];
  const connected = vi.spyOn(pg.Client.prototype, 'connect').mockResolvedValue(undefined);
  const closed = vi.spyOn(pg.Client.prototype, 'end').mockResolvedValue(undefined);
  vi.spyOn(pg.Client.prototype, 'query').mockImplementation(async (...args: unknown[]) => {
    const text: string = typeof args[0] === 'string' ? args[0] : (args[0] as {text:string}).text;
    seen.push(text);
    if (text.includes('FROM pg_catalog.pg_database d')) {
      return { rows: [{ dbid: 2, namespace: state.namespace, started: '123.45', port: 5432, occupied: state.occupied }] };
    }
    if (text.startsWith('CREATE TABLE')) {
      if (state.nativeError) throw Error('private SQL and user');
      if (state.changeAfterCreate) state.namespace++;
      state.occupied = true;
      return { command: 'CREATE' };
    }
    if (text.includes('FROM pg_catalog.pg_class t')) return { rows: state.special ? [] : [{ oid: 30 }] };
    if (text.includes('FROM pg_class t')) return { rows: [{ dbid: 2, namespace: state.namespace, oid: 30 }] };
    if (text.includes('FROM pg_attribute a JOIN pg_type')) return { rows: definition.columns.map(c => ({
      attname: c.name, type: state.wrongType && c.name === 'amount' ? 'text' : c.type, pk: !state.noKey && !c.nullable,
      def: null, attnotnull: !c.nullable, comment: null,
    })) };
    if (text.includes('FROM pg_index i JOIN')) return { rows: [
      ...(state.noKey ? [] : [{ relname: 'items_pkey', indisprimary: true, indisunique: true, names: ['sku','tenant'] }]),
      ...(state.extraIndex ? [{ relname: 'extra', indisprimary: false, indisunique: false, names: ['amount'] }] : []),
    ] };
    if (text.startsWith('SELECT 1 FROM ONLY ')) return { rows: state.nonempty ? [{ count: 1 }] : [] };
    if (text === 'COMMIT' && state.failCommit) throw Error('private connection details');
    return { rows: [], command: text.split(' ')[0] };
  });
  const run = db.capabilities['sql.schema-create'] as SqlSchemaCreate;
  const { signal } = controller;
  const source = () => run({ ...scope, action: 'source' }, signal);
  const plan = async () => {
    const probe = await run({ ...scope, action: 'probe', definition }, signal);
    if (probe.kind !== 'missing') throw Error('Missing namespace proof');
    return { ...scope, action: 'create' as const, sql: probe.sql, expected: probe.identity, definition };
  };
  return { db, state, seen, connected, closed, run, signal, controller, source, plan };
}

afterEach(() => vi.restoreAllMocks());

describe('PostgreSQL missing-table creation', () => {
  it('uses locked source inspection with original PK order and identical schema-session identity', async () => {
    for (const type of ['kingbase','opengauss']) {
      const db = new PostgresAdapter({ type } as ConnectionConfig, '127.0.0.1', 0);
      expect(db.capabilities['sql.schema-create']).toBeUndefined();
    }
    const f = fixture(true);
    const source = await f.source();
    expect(source).toMatchObject({ kind: 'source', definition, identity: expect.stringMatching(/^[a-f0-9]{64}$/) });
    const inspect = f.db.capabilities['sql.schema-session'] as SqlSchemaSession;
    await inspect({ ...scope, write: false }, async s => {
      const { identity, revision } = await s.inspect();
      expect(source).toMatchObject({ identity, revision });
    }, f.signal);
    f.state.noKey = true;
    expect(await f.source()).toMatchObject({ definition: { ...definition, primaryKey: [] } });
    await expect(f.plan()).rejects.toThrow(/只读/);
    await expect(f.run({ ...scope, action: 'create', definition, expected: '0'.repeat(64), sql: '' },
      f.signal)).rejects.toThrow(/只读/);
    expect(f.seen).toContain('LOCK TABLE ONLY "audit"."items" IN ACCESS SHARE MODE');
    expect(f.seen).not.toContain('BEGIN');
  });

  it('rejects non-reproducible source features, extra indexes and wrong database', async () => {
    const f = fixture();
    await expect(f.run({ ...scope, database: 'other', action: 'source' }, f.signal)).rejects.toThrow();
    expect(f.connected).not.toHaveBeenCalled();
    f.state.special = true;
    await expect(f.source()).rejects.toThrow();
    f.state.special = false;
    f.state.extraIndex = true;
    await expect(f.source()).rejects.toThrow();
    expect(f.seen.at(-1)).toBe('ROLLBACK');
  });

  it('does not lock a missing relation, regenerates SQL and checks the empty table before commit', async () => {
    const f = fixture();
    const plan = await f.plan();
    expect(plan.sql).toMatch(/^CREATE TABLE "audit"\."items" /);
    expect(plan.sql).not.toMatch(/IF NOT EXISTS|;/i);
    expect(f.seen.some(s => /^(LOCK TABLE|CREATE TABLE)/.test(s))).toBe(false);
    expect(f.seen.join(' ')).toMatch(/pg_type/);
    const result = await f.run(plan, f.signal);
    expect(result).toMatchObject({ kind: 'created', rows: 0, definition, identity: expect.stringMatching(/^[a-f0-9]{64}$/) });
    const create = f.seen.indexOf(plan.sql);
    expect(create).toBeGreaterThan(f.seen.indexOf('BEGIN'));
    expect(f.seen.findIndex(s => s.startsWith('SELECT 1 FROM ONLY '))).toBeGreaterThan(create);
    expect(f.seen.at(-1)).toBe('COMMIT');
    await expect(f.run(plan, f.signal)).rejects.toThrow();
    expect(f.seen.filter(s => s === plan.sql)).toHaveLength(1);
  });

  it('fails before DDL for tampering, cancellation, occupied names or a replaced schema', async () => {
    const f = fixture();
    const plan = await f.plan();
    await expect(f.run({ ...plan, sql: plan.sql + '; DROP TABLE t' }, f.signal)).rejects.toThrow();
    await expect(f.run({ ...plan, schema: 'elsewhere' }, f.signal)).rejects.toThrow();
    f.state.namespace++;
    await expect(f.run(plan, f.signal)).rejects.toThrow();
    f.state.occupied = true;
    await expect(f.plan()).rejects.toThrow();
    f.controller.abort();
    await expect(f.run(plan, f.signal)).rejects.toThrow();
    expect(f.seen.some(s => s.startsWith('CREATE TABLE'))).toBe(false);
    expect(f.closed.mock.calls.length).toBe(f.connected.mock.calls.length);
  });

  it.each(['changeAfterCreate','nonempty','wrongType','nativeError','failCommit'] as const)(
    'rolls back or declares commit uncertainty for %s without exposing SQL', async fault => {
      const f = fixture();
      const plan = await f.plan();
      f.state[fault] = true;
      await expect(f.run(plan, f.signal)).rejects.toThrow(fault === 'failCommit' ? /^提交结果未知/ : /PostgreSQL/);
      expect(f.seen.at(-1)).toBe(fault === 'failCommit' ? 'COMMIT' : 'ROLLBACK');
      expect(f.seen.filter(s => s === plan.sql)).toHaveLength(1);
    });
});
