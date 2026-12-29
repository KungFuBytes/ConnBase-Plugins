import { createRequire } from 'node:module';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionConfig } from '../../sdk/driver';
import { MysqlAdapter } from '../../drivers/mysql/adapter';
import type { SqlCatalogSearch } from '../../drivers/catalogSearch';

const native = createRequire(new URL('../../drivers/mysql/adapter.ts', import.meta.url))('mysql2');
const signal = new AbortController().signal;
const database = 'user-db';
const search = { action: 'search', database, type: 'any', field: 'name', query: "%_'", offset: 7, limit: 1 } as const;
const resolve = { action: 'resolve', database, type: 'view', name: 'Name' } as const;

function fixture(configured = true) {
  const config = { type: 'mysql', database: configured ? database : undefined, readOnly: true } as ConnectionConfig;
  const adapter = new MysqlAdapter(config, '127.0.0.1', 0);
  const stream = vi.fn(() => new PassThrough());
  const pool = { end: vi.fn(async () => {}) };
  Object.assign(adapter, { pool, controlOptions: { database: config.database, stream, host: 'tls-host' } });
  const execute = vi.fn(async (_input: { sql: string }, _args: string[]) => [[]] as Record<string, string>[][]);
  const open = vi.spyOn(native.Connection.prototype, 'promise').mockReturnValue({ execute });
  const openedConfig = () => (open.mock.contexts[0] as { config: object }).config;
  const destroy = vi.spyOn(native.Connection.prototype, 'destroy');
  const catalog = adapter.capabilities['sql.catalog-search'] as SqlCatalogSearch;
  const routines = adapter.capabilities['sql.routines'] as import('../../drivers/routines').SqlRoutines;
  return { catalog, execute, open, openedConfig, destroy, stream, adapter, routines };
}

afterEach(() => vi.restoreAllMocks());

describe('MySQL catalog search', () => {
  it('pages routines by literal name in the fixed database, never returning definitions', async () => {
    const {routines,execute,open,destroy}=fixture();
    const list={action:'routines',database,query:"%_'",offset:7,limit:1} as const;
    for (const bad of [{database:'other'}, {limit:0}, {offset:-1}, {sql:'unexpected'}]) {
      await expect(routines({...list,...bad},signal)).rejects.toThrow();
    }
    expect(open).not.toHaveBeenCalled();
    execute.mockResolvedValueOnce([[{object_name:'run',object_type:'procedure',definition:'hidden'},
      {object_name:'run',object_type:'function'}]]);
    expect(await routines(list,signal)).toEqual({kind:'routines',hasMore:true,
      items:[{database,name:'run',type:'procedure'}]});
    expect(execute.mock.calls[0][1]).toContain(list.query);
    expect(execute.mock.calls[0][0].sql).toContain('LIMIT 2 OFFSET 7');
    expect(execute.mock.calls[0][0].sql).not.toMatch(/ROUTINE_DEFINITION/i);
    expect(destroy).toHaveBeenCalled();
  });
  it('limits database scope before opening a private routed connection', async () => {
    const { catalog, execute, open, openedConfig, destroy, stream } = fixture();
    await expect(catalog({ ...search, database: 'outside' }, signal)).rejects.toThrow(/范围/);
    await expect(catalog({ ...resolve, schema: 'extra' }, signal)).rejects.toThrow(/目录/);
    await expect(catalog(search, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
    expect(await catalog({ action: 'schemas', database }, signal)).toEqual({ kind: 'names', names: [] });
    expect(open).not.toHaveBeenCalled();
    execute.mockResolvedValueOnce([[{ object_name: database }]]);
    expect(await catalog({ action: 'databases' }, signal)).toEqual({ kind: 'names', names: [database] });
    expect(execute.mock.calls[0][0].sql).toContain('information_schema.SCHEMATA');
    expect(execute.mock.calls[0][1]).toEqual([database]);
    expect(openedConfig()).toMatchObject({ database, host: 'tls-host', multipleStatements: false });
    expect(stream).toHaveBeenCalledOnce();
    expect(destroy).toHaveBeenCalledOnce();
    expect(stream.mock.results[0].value.destroyed).toBe(true);
  });

  it('binds literal terms, pages individual columns and resolves exact name and type in metadata only', async () => {
    const { catalog, execute, openedConfig } = fixture(false);
    await expect(catalog({ ...search, database: 'MYSQL' }, signal)).rejects.toThrow(/范围/);
    execute.mockResolvedValueOnce([[
      { object_name: 'items', object_type: 'table', column_name: 'a' },
      { object_name: 'items', object_type: 'table', column_name: 'b' },
    ]]);
    expect(await catalog({ ...search, field: 'column' }, signal)).toEqual({
      kind: 'objects', items: [{ database, type: 'table', name: 'items', column: 'a' }], hasMore: true });
    expect(openedConfig()).toMatchObject({ database });
    const [[{ sql }, args]] = execute.mock.calls;
    expect(sql).toContain('information_schema.TABLES');
    expect(sql).toContain('JOIN information_schema.COLUMNS');
    expect(sql).toContain('LOCATE(');
    expect(sql).toMatch(/ORDER BY .*ORDINAL_POSITION LIMIT 2 OFFSET 7$/);
    expect(sql).not.toContain(search.query);
    expect(sql).not.toMatch(/LIKE|COUNT\(|SELECT \*/i);
    expect(args).toEqual([database, database, search.query]);
    expect(await catalog(resolve, signal)).toEqual({ kind: 'objects', items: [], hasMore: false });
    const [{ sql: exact }, values] = execute.mock.calls[1];
    expect(exact).toContain('CAST(t.TABLE_NAME AS BINARY)=CAST(? AS BINARY)');
    expect(exact).toContain("t.TABLE_TYPE='VIEW'");
    expect(exact).not.toContain('COLUMNS');
    expect(values.at(-1)).toBe('Name');
    execute.mockResolvedValueOnce([[{ object_name: 'name', object_type: 'view' }]]);
    await expect(catalog(resolve, signal)).rejects.toThrow(/无效/);
  });

  it('closes stalled and failing requests without exposing native diagnostics', async () => {
    const { catalog, execute, stream, destroy, adapter } = fixture();
    execute.mockRejectedValueOnce(Error('private server details'));
    await expect(catalog(search, signal)).rejects.toThrow(/^目录查询失败或超时，请检查连接和访问权限。$/);
    execute.mockImplementationOnce(() => new Promise(() => {}));
    const abort = new AbortController();
    const pending = catalog(search, abort.signal);
    abort.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    execute.mockImplementationOnce(() => new Promise(() => {}));
    const disconnected = catalog(search, signal);
    const check = expect(disconnected).rejects.toMatchObject({ name: 'AbortError' });
    await adapter.disconnect();
    await check;
    expect(stream.mock.results.every(({ value }) => value.destroyed)).toBe(true);
    expect(destroy).toHaveBeenCalledTimes(3);
  });
});
