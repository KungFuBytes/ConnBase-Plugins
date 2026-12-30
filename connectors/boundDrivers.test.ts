import { describe, expect, it, vi } from 'vitest';
import type { ConnectionConfig, QueryExecutionResponse } from '../sdk/driver';
import { MysqlAdapter } from '../drivers/mysql/adapter';
import { PostgresAdapter } from '../drivers/postgresql/adapter';
import type { BoundValue } from '../drivers/boundSql';

type ExecuteBound = (text: string, values: BoundValue[], database?: string,
  signal?: AbortSignal) => Promise<QueryExecutionResponse>;

function fixture(engine: 'mysql' | 'postgresql', readOnly = false) {
  const cfg = { type: engine, database:'isolated', readOnly } as ConnectionConfig;
  const stop = vi.fn(async () => {});
  const command = vi.fn(async (_text: unknown): Promise<unknown> => undefined);
  const release = vi.fn();
  const native = vi.fn(async (..._args: unknown[]): Promise<unknown> => {
    const fields = [{name:'v'}, {name:'v'}], rows = [[3,4]];
    return engine === 'mysql' ? [rows, fields] : { rows, fields, command:'SELECT' };
  });
  let run: ExecuteBound;
  if (engine === 'mysql') {
    const db = new MysqlAdapter(cfg, '127.0.0.1', 0);
    const conn = { query: command, execute:native, rollback:async () => {}, threadId:7, destroy:release, release };
    Object.assign(db, { pool: { getConnection:async () => conn }, interrupt:stop });
    run = db.capabilities['sql.bound-query'] as ExecuteBound;
  } else {
    const db = new PostgresAdapter(cfg, '127.0.0.1', 0);
    const conn = { query: (arg: unknown) => typeof arg === 'string' ? command(arg) : native(arg), processID:7, release };
    const pools = new Map([['isolated',{ connect:async () => conn }]]);
    Object.assign(db, { pools, cancelBackend:stop });
    run = db.capabilities['sql.bound-query'] as ExecuteBound;
  }
  return { run, native, command, stop, release };
}

describe.each(['mysql', 'postgresql'] as const)('%s parameter transport', engine => {
  const marker = engine === 'mysql' ? '?' : '$1';
  const text = 'SELECT '+marker+' AS v, 4 AS v';
  const secret = "私有值'; DELETE FROM t; --";
  it('keeps SQL intact and copies primitive arguments before acquiring a lease', async () => {
    const db = fixture(engine);
    const values = [secret];
    const result = db.run(text,values);
    values[0] = 'changed';
    const query = (await result).results[0];
    expect(query.sql).toBe(text);
    expect(query.rows).toEqual([{v:3,'v (2)':4}]);
    expect(db.command).not.toHaveBeenCalled();
    if (engine === 'mysql') expect(db.native).toHaveBeenCalledWith({ sql:text, rowsAsArray:true }, [secret]);
    else expect(db.native).toHaveBeenCalledWith({ text, rowMode:'array', values:[secret] });
    expect(db.release).toHaveBeenCalledOnce();
  });
  it('masks native errors and refuses writes on read-only connections', async () => {
    const db = fixture(engine,true);
    db.native.mockRejectedValueOnce(Error(secret));
    const failed = await db.run(text,[secret]);
    expect(failed.hasError).toBe(true);
    expect(JSON.stringify(failed)).not.toContain(secret);
    expect(db.command).toHaveBeenCalledWith(engine === 'mysql' ? 'START TRANSACTION READ ONLY' : 'BEGIN READ ONLY');
    expect((await db.run('DELETE FROM t WHERE v='+marker,[secret])).hasError).toBe(true);
    expect(db.native).toHaveBeenCalledOnce();
  });
  it('cancels only the actual backend and keeps the lease until the stop request completes', async () => {
    const db = fixture(engine);
    const cancel = new AbortController();
    let done!: () => void;
    db.stop.mockImplementationOnce(() => new Promise<void>(resolve => { done = resolve; }));
    db.native.mockImplementationOnce(async () => {
      cancel.abort();
      throw Error(secret);
    });
    const pending = db.run(text,[secret],undefined,cancel.signal);
    await vi.waitFor(() => expect(db.stop).toHaveBeenCalledOnce());
    expect(db.release).not.toHaveBeenCalled();
    done();
    const result = await pending;
    expect(result.results[0].cancelled).toBe(true);
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(db.release).toHaveBeenCalledOnce();
  });
});
