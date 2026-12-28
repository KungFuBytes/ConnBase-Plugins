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
  primaryKey: ['sku','tenant'], indexes: [],
};
const indexed: CreateDefinition = { ...definition, indexes: [
  { name: 'BySku', columns: ['sku','amount'] },
  { name: 'by_amount', columns: ['amount','tenant'] },
] };
const indexSql = [
  'CREATE INDEX "BySku" ON "audit"."items" ("sku", "amount")',
  'CREATE INDEX "by_amount" ON "audit"."items" ("amount", "tenant")',
];

function fixture(readOnly = false) {
  const db = new PostgresAdapter({ type: 'postgresql', database: scope.database, readOnly } as ConnectionConfig, '127.0.0.1', 0);
  const controller = new AbortController();
  const state = { occupied: false, namespace: 20, noKey: false, special: false, extraIndex: false,
    ordinary: [] as CreateDefinition['indexes'],
    taken: '', indexTrigger: false, indexError: '', reverseColumns: false, notedIndex: false, unique: false,
    cancelAfterIndex: false, extensionIndex: false,
    failCommit: false, changeAfterCreate: false, nonempty: false, wrongType: false, nativeError: false };
  const seen: string[] = [];
  const connected = vi.spyOn(pg.Client.prototype, 'connect').mockResolvedValue(undefined);
  const closed = vi.spyOn(pg.Client.prototype, 'end').mockResolvedValue(undefined);
  vi.spyOn(pg.Client.prototype, 'query').mockImplementation(async (...args: unknown[]) => {
    const text: string = typeof args[0] === 'string' ? args[0] : (args[0] as {text:string}).text;
    seen.push(text);
    if (text.includes('FROM pg_catalog.pg_database d')) {
      const [, , , names, createsIndexes] = args[1] as [string, string, string, string[], boolean];
      if (state.indexTrigger && createsIndexes && text.includes("'CREATE INDEX'=ANY(evttags)")) return { rows: [] };
      const relations = state.occupied ? names.length : names.includes(state.taken) ? 1 : 0;
      return { rows: [{ dbid: 2, namespace: state.namespace, started: '123.45', port: 5432,
        occupied: state.occupied, relations }] };
    }
    if (text.startsWith('CREATE TABLE')) {
      if (state.nativeError) throw Error('private SQL and user');
      if (state.changeAfterCreate) state.namespace++;
      state.occupied = true;
      return { command: 'CREATE' };
    }
    if (text.startsWith('CREATE INDEX')) {
      const index = indexed.indexes[indexSql.indexOf(text)];
      if (!index || index.name === state.indexError) throw Error('private index SQL and role');
      state.ordinary.unshift(index);
      if (state.cancelAfterIndex) controller.abort();
      return { command: 'CREATE' };
    }
    if (text.includes('FROM pg_catalog.pg_class t')) {
      const dependency = state.extensionIndex &&
        /FROM pg_depend [^)]*objid=idx\.oid[^)]*pg_extension[^)]*deptype IN \('e','x'\)/.test(text);
      return { rows: state.special || dependency ? [] : [{ oid: 30 }] };
    }
    if (text.includes('FROM pg_class t')) return { rows: [{ dbid: 2, namespace: state.namespace, oid: 30 }] };
    if (text.includes('FROM pg_attribute a JOIN pg_type')) return { rows: definition.columns.map(c => ({
      attname: c.name, type: state.wrongType && c.name === 'amount' ? 'text' : c.type, pk: !state.noKey && !c.nullable,
      def: null, attnotnull: !c.nullable, comment: null,
    })) };
    if (text.includes('FROM pg_index i JOIN')) return { rows: [
      ...state.ordinary.map(({name, columns}) => ({
        relname: name, indisprimary: false, indisunique: state.unique,
        names: state.reverseColumns ? [...columns].reverse() : columns,
        plain: true, comment: state.notedIndex ? 'metadata' : null,
      })),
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
  const plan = async (input: CreateDefinition = definition) => {
    const probe = await run({ ...scope, action: 'probe', definition: input }, signal);
    if (probe.kind !== 'missing') throw Error('Missing namespace proof');
    return { ...scope, action: 'create' as const, sql: probe.sql, indexSql: probe.indexSql,
      expected: probe.identity, definition: input };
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
    await expect(f.run({ ...scope, action: 'create', definition, expected: '0'.repeat(64), sql: '', indexSql: [] },
      f.signal)).rejects.toThrow(/只读/);
    expect(f.seen).toContain('LOCK TABLE ONLY "audit"."items" IN ACCESS SHARE MODE');
    expect(f.seen).not.toContain('BEGIN');
  });

  it('retains key order but sorts ordinary indexes by code units even when catalog order differs', async () => {
    const f = fixture(true);
    f.state.ordinary = [...indexed.indexes].reverse();
    expect(await f.source()).toMatchObject({ kind: 'source', definition: indexed });
    f.state.noKey = true;
    expect(await f.source()).toMatchObject({ definition: { ...indexed, primaryKey: [] } });
    expect(f.seen.some(s => s.startsWith('CREATE '))).toBe(false);
  });

  it('rejects non-reproducible source features, uncertified indexes and wrong database', async () => {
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

  it('rejects an otherwise ordinary index owned by or dependent on an extension', async () => {
    const f = fixture(true);
    f.state.ordinary = indexed.indexes;
    f.state.extensionIndex = true;
    await expect(f.source()).rejects.toThrow(/PostgreSQL/);
    expect(f.seen.at(-1)).toBe('ROLLBACK');
  });

  it('creates the table and sorted indexes separately, then reads back the complete definition in the same transaction', async () => {
    const f = fixture();
    const empty = await f.plan();
    const plan = await f.plan(indexed);
    expect(plan.sql).toBe(empty.sql);
    expect(empty.indexSql).toEqual([]);
    expect(plan.indexSql).toEqual(indexSql);
    expect(plan.expected).not.toBe(empty.expected);
    expect(f.seen.some(s => s.startsWith('CREATE '))).toBe(false);
    await expect(f.run({ ...plan, expected: empty.expected }, f.signal)).rejects.toThrow();
    await expect(f.run({ ...plan, indexSql: [...indexSql].reverse() }, f.signal)).rejects.toThrow();
    await expect(f.run({ ...plan, indexSql: [indexSql[0] + '; SELECT 1', indexSql[1]] }, f.signal)).rejects.toThrow();
    expect(f.seen.some(s => s.startsWith('CREATE '))).toBe(false);
    expect(await f.run(plan, f.signal)).toMatchObject({ kind: 'created', rows: 0, definition: indexed });
    const transaction = f.seen.slice(f.seen.lastIndexOf('BEGIN'));
    expect(transaction.filter(s => s.startsWith('CREATE '))).toEqual([plan.sql, ...indexSql]);
    expect(transaction.findIndex(s => s.startsWith('SELECT 1 FROM ONLY '))).toBeGreaterThan(transaction.indexOf(indexSql[1]));
    expect(transaction.at(-1)).toBe('COMMIT');
  });

  it('guards every relation name and refuses CREATE INDEX event triggers before DDL', async () => {
    const f = fixture();
    const plan = await f.plan(indexed);
    for (const name of ['items', 'items_pkey', 'BySku', 'by_amount']) {
      f.state.taken = name;
      await expect(f.plan(indexed)).rejects.toThrow();
      await expect(f.run(plan, f.signal)).rejects.toThrow();
    }
    f.state.taken = '';
    f.state.indexTrigger = true;
    await expect(f.plan(indexed)).rejects.toThrow();
    await expect(f.run(plan, f.signal)).rejects.toThrow();
    expect(f.seen.some(s => s.startsWith('CREATE '))).toBe(false);
  });

  it('rejects missing or noncanonical definition entries and legacy create requests', async () => {
    const f = fixture();
    const { columns, primaryKey } = definition;
    await expect(f.plan({ columns, primaryKey } as CreateDefinition)).rejects.toThrow();
    for (const indexes of [
      [...indexed.indexes].reverse(), [...indexed.indexes, indexed.indexes[1]],
      [{ name: 'items_pkey', columns: ['sku'] }], [{ name: 'items', columns: ['amount'] }],
      [{ name: 'bad', columns: ['unknown'] }], [{ name: 'bad', columns: ['sku', 'sku'] }],
      [{ name: 'partial', columns: ['sku'], where: 'amount > 0' }],
      [{ name: 'extra', columns: ['sku'], include: ['tenant'] }],
      [{ name: 'special', columns: ['sku'], unique: true }],
      [{ name: 'desc', columns: ['sku DESC'] }], [{ name: 'expression', columns: ['lower(sku)'] }],
    ]) await expect(f.plan({ ...definition, indexes })).rejects.toThrow();
    expect(f.connected).not.toHaveBeenCalled();
    const { indexSql: _, ...legacy } = await f.plan();
    await expect(f.run(legacy as never, f.signal)).rejects.toThrow();
    expect(f.seen.some(s => s.startsWith('CREATE '))).toBe(false);
  });

  it('closes the transaction without executing the next index or committing after cancellation', async () => {
    const f = fixture();
    const plan = await f.plan(indexed);
    f.state.cancelAfterIndex = true;
    await expect(f.run(plan, f.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(f.seen.filter(s => s.startsWith('CREATE '))).toEqual([plan.sql, indexSql[0]]);
    expect(f.seen).not.toContain('COMMIT');
    expect(f.closed.mock.calls.length).toBe(f.connected.mock.calls.length);
  });

  it.each(['reverseColumns','notedIndex','unique','indexError'] as const)(
    'rolls back every statement on a later index failure or incomplete readback (%s)', async fault => {
      const f = fixture();
      const plan = await f.plan(indexed);
      if (fault === 'indexError') f.state.indexError = 'by_amount';
      else f.state[fault] = true;
      await expect(f.run(plan, f.signal)).rejects.toThrow(/PostgreSQL/);
      expect(f.seen.filter(s => s.startsWith('CREATE '))).toEqual([plan.sql, ...indexSql]);
      expect(f.seen.at(-1)).toBe('ROLLBACK');
      expect(f.seen).not.toContain('COMMIT');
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
