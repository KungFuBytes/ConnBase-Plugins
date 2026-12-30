import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MysqlAdapter } from '../../drivers/mysql/adapter';
import type { SqlVerifiedAppend, SqlVerifiedMerge } from '../../drivers/tableStream';
import type { ConnectionConfig } from '../../sdk/driver';

const native = createRequire(new URL('../../drivers/mysql/adapter.ts', import.meta.url))('mysql2/promise');
const req = { database: 'sandbox', table: 'items', fields: ['id','v'], keys: ['id'] };
const signal = new AbortController().signal;
const hidden = 'sensitive account and host';

function setup(type: 'mysql' | 'oceanbase', state: 'granted' | 'missing' | 'error' | 'trigger' | 'invisible' | 'partial' | 'unknown') {
  const db = new MysqlAdapter({ type } as ConnectionConfig, '127.0.0.1', 0);
  Object.assign(db, { pool: {}, controlOptions: { stream: () => { throw Error('Unexpected network operation'); } } });
  const execute = vi.fn(async (sql: string, _args: unknown[]) => {
    if (sql.includes('information_schema.TABLES')) return [[{ ENGINE: 'InnoDB', TABLE_TYPE: 'BASE TABLE' }]];
    if (sql.includes('ENABLED_ROLES')) {
      if (state === 'error') throw Error(hidden);
      return [state === 'missing' ? [] : [{partial:state==='partial' ? 1 : state==='unknown' ? null : 0}]];
    }
    if (sql.includes('information_schema.TRIGGERS')) {
      if (state === 'invisible') throw Error(hidden);
      return [state === 'trigger' ? [{}] : []];
    }
    if (sql.includes('information_schema.COLUMNS')) return [[]];
    throw Error('Unexpected metadata request');
  });
  const connection = {
    on: vi.fn(), destroy: vi.fn(), beginTransaction: vi.fn(async () => {}), rollback: vi.fn(async () => {}),
    query: vi.fn(async (sql: string | { sql: string }) =>
      typeof sql === 'string' && sql.startsWith('SHOW INDEX') ? [[{ Key_name: 'PRIMARY', Column_name: 'id' }]] : [[]]),
    execute,
  };
  vi.spyOn(native, 'createConnection').mockResolvedValue(connection);
  const append = db.capabilities['sql.verified-append'] as SqlVerifiedAppend;
  const merge = db.capabilities['sql.verified-merge'] as SqlVerifiedMerge;
  const produce = vi.fn(async () => {});
  return { connection, produce, append: () => append(req, produce, signal),
    merge: () => merge({ ...req, mode: 'upsert', preview: true }, produce, async () => {}, signal) };
}

afterEach(() => vi.restoreAllMocks());

describe.each(['append','merge'] as const)('MySQL %s trigger visibility', operation => {
  it.each(['missing','error','invisible','trigger','partial','unknown'] as const)('stops before reading the source if %s', async state => {
    const fixture = setup('mysql', state);
    const result = fixture[operation]();
    await expect(result).rejects.toThrow(state === 'trigger' ? /带触发器/ : /TRIGGER 权限/);
    await expect(result).rejects.not.toThrow(hidden);
    expect(fixture.produce).not.toHaveBeenCalled();
    expect(fixture.connection.rollback).toHaveBeenCalledOnce();
    expect(fixture.connection.destroy).toHaveBeenCalledOnce();
  });

  it('checks account and role visibility at global, schema and table scopes first', async () => {
    const fixture = setup('mysql', 'granted');
    await fixture[operation]();
    const [, [rights, args], [triggers]] = fixture.connection.execute.mock.calls;
    expect(rights).toContain('@@GLOBAL.partial_revokes');
    for (const view of ['USER_PRIVILEGES','SCHEMA_PRIVILEGES','TABLE_PRIVILEGES','ENABLED_ROLES']) {
      expect(rights).toContain('information_schema.' + view);
    }
    expect(rights).toContain('CURRENT_USER()');
    expect(args).toEqual([req.database, req.database, req.table]);
    expect(triggers).toContain('information_schema.TRIGGERS');
    expect(fixture.produce).toHaveBeenCalledOnce();
  });
});

it('keeps OceanBase strict append independent of MySQL role metadata', async () => {
  const fixture = setup('oceanbase', 'error');
  await fixture.append();
  expect(fixture.produce).toHaveBeenCalledOnce();
  const sql = fixture.connection.execute.mock.calls.map(c => c[0]).join(' ');
  expect(sql).toContain('information_schema.TRIGGERS');
  expect(sql).not.toContain('ENABLED_ROLES');
});
