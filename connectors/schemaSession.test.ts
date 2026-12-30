import { describe, expect, it, vi } from 'vitest';
import { schemaRequest, schemaStatement, schemaType, withSchemaWork, type SchemaStep, type SqlSchemaSession } from '../drivers/schemaSession';

describe.each(['mysql','postgresql','sqlite'] as const)('%s schema operations', engine => {
  const read = { database: 'sandbox', table: 'items', schema: engine === 'postgresql' ? 'public' : undefined, write: false };
  const write = schemaRequest(engine, { ...read, write: true }, false);
  const column = { kind: 'column', name: 'new_col', type: 'text' } as const;
  const signal = new AbortController().signal;
  it('refuses free-form SQL, malformed identifiers and unsupported types', () => {
    for (const step of [
      { ...column, type: 'text DEFAULT 0' }, { ...column, type: 'text; DROP TABLE items' },
      { ...column, type: 'text\n' }, { ...column, name: 'x)y' }, { ...column, sql: 'anything' },
      { kind: 'index', name: 'x', columns: ['id','id'] }, { kind: 'index', name: 'x', columns: ['a DESC'] },
      { kind: 'index', name: 'x', columns: new Array(1) }, { kind: 'raw', name: 'x' }, 'SELECT 1',
    ]) expect(() => schemaStatement(engine, write, step as SchemaStep)).toThrow();
    expect(() => schemaRequest(engine, { ...write, table: 'bad.name' }, false)).toThrow();
    expect(() => schemaRequest(engine, write, true)).toThrow();
    expect(schemaStatement(engine, read, column)).not.toMatch(/;$/);
  });

  it('does not leak a working session, reuse a cancelled one, or accept overlapping writes', async () => {
    type Context = Parameters<Parameters<SqlSchemaSession>[1]>[0];
    let retained!: Context;
    const access = { inspect: vi.fn(), execute: vi.fn(async () => {}) };
    await withSchemaWork(engine, write, async current => { retained = current; }, signal, access);
    await expect(retained.execute(column)).rejects.toThrow(/结束/);
    await expect(withSchemaWork(engine, write, async s => {
      await Promise.allSettled([s.execute(column), s.execute(column)]);
    }, signal, access)).rejects.toThrow();
    expect(access.execute).toHaveBeenCalledOnce();
    const stop = new AbortController();
    stop.abort();
    await expect(withSchemaWork(engine, write, s => s.execute(column), stop.signal, access)).rejects.toThrow();
    expect(access.execute).toHaveBeenCalledOnce();
  });
});

it('bounds length and fixed-point precision by dialect', () => {
  expect(schemaType('mysql','char(256)')).toBe(false);
  expect(schemaType('mysql','decimal(65,30)')).toBe(true);
  expect(schemaType('mysql','decimal(10,15)')).toBe(false);
  expect(schemaType('postgresql','numeric(1000,2)')).toBe(true);
  expect(schemaType('postgresql','numeric(1001,2)')).toBe(false);
  expect(schemaType('sqlite','varchar(20)')).toBe(false);
});
