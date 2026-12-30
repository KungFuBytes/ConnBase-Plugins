import { describe, expect, it, vi } from 'vitest';
import type { ConnectionConfig } from '../sdk/driver';
import { MysqlAdapter } from '../drivers/mysql/adapter';
import { PostgresAdapter } from '../drivers/postgresql/adapter';
import { mergeBatches, mergeRequest } from '../drivers/verifiedMerge';
import type { SqlVerifiedMerge } from '../drivers/tableStream';

const request: Parameters<SqlVerifiedMerge>[0] = {
  database: 'sandbox', table: 'order', fields: ['code','value','extra'], keys: ['code'], mode: 'upsert', preview: false,
};
const signal = new AbortController().signal;
const source = { code: "user's key", value: 'new', extra: '42' };
const stored = [source.code,'old',42,1];
const ignore = async () => {};

describe.each(['mysql','postgresql'] as const)('%s verified merge', engine => {
  const req = mergeRequest(request, engine);
  const preview = { ...req, preview: true };

  it('exposes merge separately from append only on supported, writable connections', () => {
    const adapters = engine === 'mysql' ? ['mysql','oceanbase'] : ['postgresql','opengauss','kingbase'];
    for (const type of adapters) for (const readOnly of [false, true]) {
      const config = { type, readOnly } as ConnectionConfig;
      const Driver = engine === 'mysql' ? MysqlAdapter : PostgresAdapter;
      const { capabilities } = new Driver(config, '127.0.0.1', 0);
      expect(typeof capabilities['sql.verified-merge']).toBe(!readOnly && type === engine ? 'function' : 'undefined');
      expect(typeof capabilities['sql.verified-append']).toBe(!readOnly ? 'function' : 'undefined');
    }
  });

  it('reads 128 keys once, returns observations in source order and locks only for apply', async () => {
    const rows = Array.from({ length: 128 }, (_, i) => ({ ...source, code: source.code + i }));
    for (const plan of [preview, req]) {
      const select = vi.fn(async (_sql: string, _args: unknown[]) => [...rows].reverse().map(r => [r.code,r.value,42,1]));
      const observe = vi.fn(ignore);
      const write = vi.fn();
      await mergeBatches(engine, plan, push => push(rows), observe, signal, { select, write });
      expect(select).toHaveBeenCalledOnce();
      const [sql, args] = select.mock.calls[0];
      expect(sql.endsWith(' FOR UPDATE')).toBe(!plan.preview);
      expect(sql).not.toContain(source.code);
      expect(args).toEqual([...rows, ...rows].map(r => r.code));
      expect(observe).toHaveBeenCalledExactlyOnceWith(rows.map(row => ({
        action: 'unchanged', before: { ...row, extra: 42 },
      })));
      expect(write).not.toHaveBeenCalled();
    }
  });

  it('observes before writing, binds only changed nonkeys, inserts separately, then verifies one batch', async () => {
    const fresh = { ...source, code: 'missing' };
    const observe = vi.fn(ignore);
    const select = vi.fn().mockResolvedValueOnce([stored]).mockResolvedValueOnce([
      [fresh.code, fresh.value, 42, 1], [source.code, source.value, 42, 1],
    ]);
    const write = vi.fn(async (_sql: string, _args: unknown[]) => {
      expect(observe).toHaveBeenCalledOnce();
      return 1;
    });
    const count = await mergeBatches(engine, req, push => push([source, fresh]), observe, signal, { select, write });
    expect(count).toBe(2);
    expect(select).toHaveBeenCalledTimes(2);
    expect(observe).toHaveBeenCalledExactlyOnceWith([
      { action: 'update', before: { code: source.code, value: 'old', extra: 42 } },
      { action: 'insert', before: null },
    ]);
    const [[update, values], [insert, args]] = write.mock.calls;
    expect(update).toMatch(/^UPDATE /);
    expect(update).not.toContain(source.code);
    expect(update.slice(update.indexOf(' SET '), update.indexOf(' WHERE '))).not.toMatch(/code|extra/i);
    expect(update).toContain(engine === 'mysql' ? ' = ?' : ' = $2');
    expect(values).toEqual([source.value, source.code]);
    expect(insert).toMatch(/^INSERT INTO /);
    expect(insert).not.toMatch(/REPLACE|CONFLICT|DUPLICATE KEY/i);
    expect(args).toEqual([fresh.code, fresh.value, fresh.extra]);
  });

  it('refuses ambiguous target keys, wrong row counts, readback changes or rejected observations', async () => {
    const run = (rows: unknown[][], written = 1, observe = ignore) => {
      const select = vi.fn().mockResolvedValueOnce(rows).mockResolvedValueOnce([stored]);
      return mergeBatches(engine, req, push => push([source]), observe, signal, { select, write: async () => written });
    };
    for (const rows of [[['other','old',42,1]], [[source.code,'old',42,2]], [stored, stored]]) {
      await expect(run(rows)).rejects.toThrow(/主键/);
    }
    await expect(run([stored], 2)).rejects.toThrow(/行数/);
    await expect(run([stored])).rejects.toThrow(/回读/);
    await expect(run([stored], 1, async () => { throw Error('abort'); })).rejects.toThrow('abort');
  });

  it('stops even when produce swallows a failed push or repeats a key between batches', async () => {
    const access = { select: async () => [stored], write: vi.fn() };
    await expect(mergeBatches(engine, preview, async push => {
      await push([source]);
      await push([source]);
    }, ignore, signal, access)).rejects.toThrow(/重复/);
    await expect(mergeBatches(engine, req, async push => {
      await push([{ ...source, value: 2 ** 54 }]).catch(ignore);
    }, ignore, signal, access)).rejects.toThrow(/未全部/);
    await expect(mergeBatches(engine, req, push => push(Array(129).fill(source)), ignore, signal, access))
      .rejects.toThrow(/批次/);
    expect(access.write).not.toHaveBeenCalled();
  });

  it('validates strict request shape and permits key-only mappings for skip only', () => {
    for (const mode of ['update','upsert','replace','append'] as const) {
      expect(() => mergeRequest({ ...req, fields: req.keys, mode } as typeof req, engine)).toThrow();
    }
    expect(() => mergeRequest({ ...req, fields: req.keys, mode: 'skip' }, engine)).not.toThrow();
    expect(() => mergeRequest({ ...req, keys: [] }, engine)).toThrow();
    expect(() => mergeRequest({ ...req, fields: ['code','code'] }, engine)).toThrow();
    expect(() => mergeRequest({ ...req, extraSql: 'ignored' } as typeof req, engine)).toThrow();
  });
});
