import { createRequire } from 'node:module';
import { afterEach, expect, it, vi } from 'vitest';
import { PostgresAdapter } from '../../drivers/postgresql/adapter';
import type { SqlVerifiedReplace } from '../../drivers/verifiedReplace';
import type { ConnectionConfig } from '../../sdk/driver';

const pg = createRequire(new URL('../../drivers/postgresql/adapter.ts', import.meta.url))('pg');
const req = { database: 'sandbox', schema: 'audit', table: 'items', fields: ['id','label'], keys: ['id'] };
const capability = (type: string, readOnly = false) =>
  new PostgresAdapter({ type, database: req.database, readOnly } as ConnectionConfig, '127.0.0.1', 0)
    .capabilities['sql.verified-replace'] as SqlVerifiedReplace;

afterEach(() => vi.restoreAllMocks());

function fixture(options: {
  oid?: number; unsafe?: boolean; generated?: boolean; fk?: 'in' | 'out'; stale?: boolean; lostCommit?: boolean;
  identity?: string; serial?: boolean; collation?: number;
} = {}) {
  const seen: string[] = [];
  const oid = options.oid ?? 17;
  const abort = new AbortController();
  vi.spyOn(pg.Client.prototype, 'connect').mockResolvedValue(undefined);
  const closed = vi.spyOn(pg.Client.prototype, 'end').mockResolvedValue(undefined);
  vi.spyOn(pg.Client.prototype, 'query').mockImplementation(async (...args: unknown[]) => {
    const sql: string = typeof args[0] === 'string' ? args[0] : (args[0] as { text: string }).text;
    seen.push(sql);
    if (sql === 'COMMIT' && options.lostCommit) throw Error('internal details');
    if (sql.includes('FROM pg_class t')) {
      return { rows: options.unsafe ? [] : [{ dbid: 1, namespace: 2, oid, relfilenode: 81 }] };
    }
    if (sql.includes('FROM pg_attribute a JOIN pg_type')) return { rows: [
      { attname: 'id', type: 'integer', pk: true, attgenerated: '', attidentity: options.identity ?? '',
        def: options.serial ? "nextval('audit.items_id_seq'::regclass)" : null },
      { attname: 'label', type: 'character varying(60)', pk: false, attgenerated: options.generated ? 's' : '',
        attidentity: '', attnotnull: true, attcollation: options.collation ?? 100, def: null },
    ] };
    if (sql.includes('FROM pg_index i JOIN')) return { rows: [
      { relname: 'items_pk', names: ['id'], indisprimary: true, indisunique: true },
      { relname: 'items_label_key', names: ['label'], indisprimary: false, indisunique: true },
    ] };
    if (sql.includes('FROM pg_constraint con')) return { rows: options.fk ? [
      { contype: 'f', conrelid: options.fk === 'out' ? oid : 23, confrelid: options.fk === 'in' ? oid : 23 },
    ] : [] };
    if (sql.includes('pg_catalog.pg_index i')) return { rows: [{ attname: 'id' }] };
    if (sql.includes('OCTET_LENGTH(')) return { rows: [[4]] };
    if (sql.startsWith('SELECT') && sql.includes('"audit"."items"')) {
      return { rows: !options.stale && seen.some(q => q.startsWith('INSERT')) ? [[2,'new']] : [[1,'old']] };
    }
    return { rows: [], command: sql.split(' ')[0], rowCount: 1 };
  });
  const replace = capability('postgresql');
  const review = vi.fn<Parameters<SqlVerifiedReplace>[1]>(async () => [{ id: 2, label: 'new' }]);
  const verified = vi.fn(() => { seen.push('verified'); });
  const run = (input = { ...req, preview: false }) => replace(input, review, verified, abort.signal);
  return { seen, closed, review, verified, run };
}

it('reviews the locked PostgreSQL generation before writing and verifies before commit', async () => {
  const preview = fixture();
  preview.review.mockResolvedValue(undefined);
  await preview.run({ ...req, preview: true });
  expect(preview.seen).toContain('LOCK TABLE ONLY "audit"."items" IN ACCESS SHARE MODE');
  expect(preview.seen.at(-1)).toBe('ROLLBACK');
  const identity = preview.review.mock.calls[0][0].identity;
  expect(identity).toMatch(/^[0-9a-f]{64}$/);
  const write = fixture();
  await write.run();
  expect(write.review).toHaveBeenCalledWith({ identity, rows: [{ id: 1, label: 'old' }] });
  expect(write.seen).toContain('LOCK TABLE ONLY "audit"."items" IN ACCESS EXCLUSIVE MODE');
  expect(write.seen.filter(s => /^(LOCK|DELETE|INSERT|verified|COMMIT)/.test(s)).map(s => s.split(' ')[0]))
    .toEqual(['LOCK','DELETE','INSERT','verified','COMMIT']);
  for (const change of [{ oid: 18 }, { collation: 950 }]) {
    const changed = fixture(change);
    changed.review.mockResolvedValue(undefined);
    await changed.run({ ...req, preview: true });
    expect(changed.review.mock.calls[0][0].identity).not.toBe(identity);
  }
});

it.each([{ fk: 'in' }, { fk: 'out' }, { generated: true }, { unsafe: true },
  { serial: true }, { identity: 'a' }, { identity: 'd' }] as const)(
  'refuses unsafe PostgreSQL targets before review %j', async options => {
    const f = fixture(options);
    await expect(f.run()).rejects.toThrow(/外键|生成列|普通持久表/);
    expect(f.review).not.toHaveBeenCalled();
    expect(f.seen.at(-1)).toBe('ROLLBACK');
    expect(f.closed).toHaveBeenCalledOnce();
  });

it.each([{ keys: ['label'] }, { fields: ['id'] }])('refuses a partial or stale mapping %j', async invalid => {
  const f = fixture();
  await expect(f.run({ ...req, ...invalid, preview: false })).rejects.toThrow(/结构|主键/);
  expect(f.review).not.toHaveBeenCalled();
  expect(f.seen.at(-1)).toBe('ROLLBACK');
});

it('rolls back failed readback and distinguishes lost PostgreSQL commit', async () => {
  const f = fixture({ stale: true });
  await expect(f.run()).rejects.toThrow(/回读/);
  expect(f.verified).not.toHaveBeenCalled();
  expect(f.seen.at(-1)).toBe('ROLLBACK');
  const lost = fixture({ lostCommit: true });
  await expect(lost.run()).rejects.toThrow(/提交结果未知/);
  expect(lost.seen.at(-1)).toBe('COMMIT');
});

it('only offers full replacement on writable PostgreSQL and rejects another database', async () => {
  expect(capability('postgresql', true)).toBeUndefined();
  expect(capability('kingbase')).toBeUndefined();
  const replace = capability('postgresql');
  expect(replace).toBeTypeOf('function');
  const connect = vi.spyOn(pg.Client.prototype, 'connect').mockRejectedValue(Error('unexpected connection'));
  await expect(replace({ ...req, database: 'other', preview: true }, vi.fn(), vi.fn(), new AbortController().signal))
    .rejects.toThrow(/数据库/);
  expect(connect).not.toHaveBeenCalled();
});
