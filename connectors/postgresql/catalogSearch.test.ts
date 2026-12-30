import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionConfig } from '../../sdk/driver';
import { PostgresAdapter } from '../../drivers/postgresql/adapter';
import type { SqlCatalogSearch } from '../../drivers/catalogSearch';

const pg = createRequire(new URL('../../drivers/postgresql/adapter.ts', import.meta.url))('pg');
const signal = new AbortController().signal;
const database = 'app';
const search = { action: 'search', database, type: 'any', field: 'name', query: "%_'", offset: 11, limit: 1 } as const;
const resolve = { action: 'resolve', database, type: 'table', schema: 'audit', name: 'Name' } as const;
type Statement = { text: string; values: string[] };

function fixture(configured = true) {
  const config = { type: 'postgresql', database: configured ? database : undefined, readOnly: true } as ConnectionConfig;
  const adapter = new PostgresAdapter(config, '127.0.0.1', 0);
  Object.assign(adapter, { pools: new Map([[config.database || 'postgres', {}]]) });
  const connect = vi.spyOn(pg.Client.prototype, 'connect').mockResolvedValue(undefined);
  const end = vi.spyOn(pg.Client.prototype, 'end').mockResolvedValue(undefined);
  const query = vi.spyOn(pg.Client.prototype, 'query').mockResolvedValue({ rows: [] });
  const statement = (i: number) => query.mock.calls[i][0] as Statement;
  const catalog = adapter.capabilities['sql.catalog-search'] as SqlCatalogSearch;
  const routines = adapter.capabilities['sql.routines'] as import('../../drivers/routines').SqlRoutines;
  return { catalog, connect, query, end, statement, routines };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('PostgreSQL catalog search', () => {
  it('resolves a function by schema and argument types, without defaults, body or dynamic SQL', async () => {
    const {routines,query,statement,connect} = fixture();
    const routine = {database,schema:'Acme',name:"A'B",type:'function',signature:'(integer)'} as const;
    const request = {action:'resolveRoutine',routine} as const;
    await expect(routines({...request,routine:{...routine,database:'other'}},signal)).rejects.toThrow();
    await expect(routines({...request,routine:{...routine,signature:undefined}},signal)).rejects.toThrow();
    expect(connect).not.toHaveBeenCalled();
    query.mockResolvedValueOnce({rows:[{schema_name:routine.schema,object_name:routine.name,
      object_type:routine.type,signature:routine.signature,body:'not shared'}]});
    expect(await routines(request,signal)).toEqual({kind:'routines',items:[routine],hasMore:false});
    const {text,values}=statement(0);
    expect(values).toEqual([database,routine.schema,routine.name,routine.type,routine.signature]);
    expect(text).not.toContain(routine.name);
    expect(text).toMatch(/has_function_privilege/);
    expect(text).not.toMatch(/prosrc|proargdefaults|pg_get_functiondef/);
  });
  it('checks CONNECT and USAGE and omits system and temp schemas', async () => {
    const { catalog, connect, end, statement, query } = fixture();
    await expect(catalog({ ...search, database: 'outside' }, signal)).rejects.toThrow(/范围/);
    await expect(catalog({ ...resolve, schema: undefined }, signal)).rejects.toThrow(/目录/);
    expect(connect).not.toHaveBeenCalled();
    query.mockResolvedValueOnce({ rows: [{ object_name: database }] });
    expect(await catalog({ action: 'databases' }, signal)).toEqual({ kind: 'names', names: [database] });
    expect(statement(0).text).toContain("pg_catalog.has_database_privilege(d.oid,'CONNECT')");
    expect(statement(0).values).toEqual([database]);
    query.mockResolvedValueOnce({ rows: [{ object_name: 'audit' }] });
    expect(await catalog({ action: 'schemas', database }, signal)).toEqual({ kind: 'names', names: ['audit'] });
    expect(statement(1).text).toContain("pg_catalog.has_schema_privilege(n.oid,'USAGE')");
    expect(statement(1).text).toContain("n.nspname !~ '^pg_'");
    expect(statement(1).text).toContain("n.nspname<>'information_schema'");
    expect(end).toHaveBeenCalledTimes(2);
  });

  it('distinguishes inaccessible explicit schemas from authorized empty pages', async () => {
    const { catalog, statement, end, query } = fixture();
    await expect(catalog({ ...search, schema: 'hidden' }, signal)).rejects.toThrow(/Schema.*权限/);
    await expect(catalog(resolve, signal)).rejects.toThrow(/Schema.*权限/);
    expect(query).toHaveBeenCalledTimes(2);
    expect(statement(0).values).toEqual([database, 'hidden']);
    expect(statement(1).values).toEqual([database, 'audit']);
    expect(statement(0).text).toContain("pg_catalog.has_schema_privilege(n.oid,'USAGE')");
    expect(statement(0).text).toContain("n.nspname !~ '^pg_'");
    expect(statement(0).text).toContain('n.nspname::text COLLATE "C"=$2 LIMIT 1');
    query.mockResolvedValueOnce({ rows: [{}] });
    expect(await catalog({ ...search, schema: 'audit' }, signal))
      .toEqual({ kind: 'objects', items: [], hasMore: false });
    expect(end).toHaveBeenCalledTimes(3);
  });

  it('returns exact schema matches and only selectable columns using literal, bound terms', async () => {
    const { catalog, query, end, statement } = fixture(false);
    const row = { schema_name: 'audit', object_name: 'Name', object_type: 'table' };
    const item = { database, schema: 'audit', name: 'Name', type: 'table' };
    query.mockResolvedValueOnce({ rows: [row, { ...row, schema_name: 'other' }] });
    expect(await catalog(search, signal)).toEqual({ kind: 'objects', items: [item], hasMore: true });
    expect(statement(0).values).toEqual([database, search.query]);
    expect(statement(0).text).toContain("pg_catalog.has_any_column_privilege(t.oid,'SELECT')");
    expect(statement(0).text).toContain("pg_catalog.has_table_privilege(t.oid,'SELECT')");
    expect(statement(0).text).toMatch(/ORDER BY n.nspname .+t.relname .+ LIMIT 2 OFFSET 11$/);
    expect(statement(0).text).not.toContain('pg_catalog.pg_attribute');
    query.mockResolvedValueOnce({ rows: [{}] }).mockResolvedValueOnce({ rows: [{ ...row, column_name: 'code' }] });
    expect(await catalog({ ...search, field: 'column', schema: 'audit' }, signal)).toEqual({
      kind: 'objects', items: [{ ...item, column: 'code' }], hasMore: false });
    expect(statement(2).values).toEqual([database, 'audit', search.query]);
    expect(statement(2).text).toContain('NOT c.attisdropped');
    expect(statement(2).text).toContain("pg_catalog.has_column_privilege(t.oid,c.attnum,'SELECT')");
    expect(statement(2).text).toContain('pg_catalog.strpos(');
    expect(statement(2).text).toContain(', c.attnum LIMIT 2 OFFSET 11');
    query.mockResolvedValueOnce({ rows: [{}] });
    expect(await catalog(resolve, signal)).toEqual({ kind: 'objects', items: [], hasMore: false });
    expect(statement(4).values).toEqual([database, 'audit', 'Name']);
    expect(statement(4).text).toContain('t.relname::text COLLATE "C"=$3');
    expect(statement(4).text).toContain("t.relkind IN ('r','p')");
    for (const i of [0, 2, 4]) {
      expect(statement(i).text).toContain('FROM pg_catalog.pg_class');
      expect(statement(i).text).not.toContain(search.query);
      expect(statement(i).text).not.toMatch(/LIKE|COUNT\(|SELECT \*/i);
    }
    expect(end).toHaveBeenCalledTimes(3);
  });

  it('closes on pre-connect cancellation, timeout and native errors', async () => {
    const { catalog, connect, end, query } = fixture();
    vi.useFakeTimers();
    connect.mockImplementationOnce(() => new Promise(() => {}));
    const abort = new AbortController();
    const pending = catalog(search, abort.signal);
    abort.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(query).not.toHaveBeenCalled();
    query.mockImplementationOnce(() => new Promise(() => {}));
    const check = expect(catalog(search, signal)).rejects.toThrow(/超时/);
    await vi.advanceTimersByTimeAsync(12000);
    await check;
    query.mockRejectedValueOnce(Error('sensitive server details'));
    await expect(catalog(search, signal)).rejects.toThrow(/^目录查询失败或超时，请检查连接和访问权限。$/);
    expect(end).toHaveBeenCalledTimes(3);
  });
});
