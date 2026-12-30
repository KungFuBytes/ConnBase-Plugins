import { createRequire } from 'node:module';
import { afterEach, expect, it, vi } from 'vitest';
import { MysqlAdapter } from '../../drivers/mysql/adapter';
import type { SqlVerifiedReplace } from '../../drivers/verifiedReplace';
import type { ConnectionConfig } from '../../sdk/driver';

const mysql = createRequire(new URL('../../drivers/mysql/adapter.ts', import.meta.url))('mysql2/promise');
const req = { database: 'sandbox', table: 'items', fields: ['id','label'], keys: ['id'] };
const capability = (type: string, readOnly = false) => {
  const adapter = new MysqlAdapter({ type, database: req.database, readOnly } as ConnectionConfig, '127.0.0.1', 0);
  Object.assign(adapter, { pool: {}, controlOptions: { database: req.database } });
  return adapter.capabilities['sql.verified-replace'] as SqlVerifiedReplace;
};

afterEach(() => vi.restoreAllMocks());

function fixture(options: {
  generation?: string; globalSelect?: boolean; denied?: boolean; isolation?: string; generated?: boolean;
  trigger?: boolean; incoming?: boolean; outgoing?: boolean; stale?: boolean; lostCommit?: boolean;
  auto?: boolean; collation?: string;
} = {}) {
  const seen: string[] = [];
  const columns = [
    { COLUMN_NAME: 'id', COLUMN_TYPE: 'int', EXTRA: options.auto ? 'auto_increment' : '', GENERATION_EXPRESSION: '' },
    { COLUMN_NAME: 'label', COLUMN_TYPE: 'varchar(60)', EXTRA: '', GENERATION_EXPRESSION: options.generated ? 'id + 1' : '',
      IS_NULLABLE: 'NO', COLLATION_NAME: options.collation ?? 'utf8mb4_0900_ai_ci' },
  ];
  const runSql = async (input: string | { sql: string }) => {
    const sql = typeof input === 'string' ? input : input.sql;
    seen.push(sql);
    if (sql === 'COMMIT' && options.lostCommit) throw Error('internal details');
    if (/^(SET |START |COMMIT)/.test(sql)) return [[]];
    if (sql.startsWith('SELECT *')) return [[], columns.map(c => ({ name: c.COLUMN_NAME }))];
    if (sql.startsWith('SELECT 1 FROM `sandbox`')) return [[]];
    if (sql.startsWith('SHOW CREATE')) return [[{ 'Create Table':
      'CREATE TABLE items (id INT PRIMARY KEY, label VARCHAR(60) NOT NULL UNIQUE) ENGINE=InnoDB' }]];
    if (sql.startsWith('SHOW INDEX')) return [[
      { Key_name: 'PRIMARY', Column_name: 'id', Index_type: 'BTREE', Non_unique: 0 },
      { Key_name: 'label', Column_name: 'label', Index_type: 'BTREE', Non_unique: 0 },
    ]];
    if (sql.includes('information_schema.TABLES')) return [[{ TABLE_SCHEMA: 'sandbox', TABLE_NAME: 'items',
      TABLE_TYPE: 'BASE TABLE', ENGINE: 'InnoDB', server_id: 'server' }]];
    if (sql.includes('information_schema.ENABLED_ROLES')) return [[{ partial: 0, global_select: options.globalSelect === false ? 0 : 1 }]];
    if (sql.includes('information_schema.TRIGGERS')) return [options.trigger ? [{}] : []];
    if (sql.includes('information_schema.INNODB_TABLES')) {
      if (options.denied) throw Error('private server details');
      return [[{ generation: options.generation ?? '812', NAME: 'sandbox/items', db_name: 'sandbox',
        isolation_level: options.isolation ?? 'REPEATABLE-READ', foreign_checks: 1, unique_checks: 1 }]];
    }
    if (sql.includes('information_schema.INNODB_FOREIGN')) return [options.incoming ? [{}] : []];
    if (sql.includes('information_schema.COLUMNS')) return [columns];
    if (sql.includes('OCTET_LENGTH(')) return [[[4]]];
    if (sql.includes('information_schema.KEY_COLUMN_USAGE')) return [options.outgoing ? [{ COLUMN_NAME: 'id' }] : []];
    if (sql.startsWith('SELECT') && sql.includes('`sandbox`.`items`')) {
      return [!options.stale && seen.some(q => q.startsWith('INSERT')) ? [[2,'new']] : [[1,'old']]];
    }
    if (/^(DELETE|INSERT)/.test(sql)) return [{ warningStatus: 0, serverStatus: 1, affectedRows: 1 }];
    throw Error('unexpected SQL');
  };
  const connection = {
    on: vi.fn(), destroy: vi.fn(), query: runSql, execute: runSql,
    beginTransaction: async () => { seen.push('BEGIN'); },
    rollback: async () => { seen.push('ROLLBACK'); },
  };
  vi.spyOn(mysql, 'createConnection').mockResolvedValue(connection);
  const replace = capability('mysql');
  const review = vi.fn<Parameters<SqlVerifiedReplace>[1]>(async () => [{ id: 2, label: 'new' }]);
  const verified = vi.fn(() => { seen.push('verified'); });
  const run = (input = { ...req, preview: false }) => replace(input, review, verified, new AbortController().signal);
  return { seen, connection, review, verified, run };
}

it('compares one locked InnoDB generation, rolls back preview and verifies before committing', async () => {
  const preview = fixture();
  preview.review.mockResolvedValue(undefined);
  await preview.run({ ...req, preview: true });
  expect(preview.seen).toContain('START TRANSACTION READ ONLY');
  expect(preview.seen.at(-1)).toBe('ROLLBACK');
  const identity = preview.review.mock.calls[0][0].identity;
  expect(identity).toMatch(/^[0-9a-f]{64}$/);
  const write = fixture();
  await write.run();
  expect(write.review).toHaveBeenCalledWith({ identity, rows: [{ id: 1, label: 'old' }] });
  expect(write.seen).toContain('SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ');
  expect(write.seen.filter(s => /^(BEGIN|DELETE|INSERT|verified|COMMIT|ROLLBACK)/.test(s) || s.includes('FORCE INDEX'))
    .map(s => s.includes('FORCE INDEX (PRIMARY)') && s.endsWith('FOR UPDATE') ? 'locked' : s.split(' ')[0]))
    .toEqual(['BEGIN','locked','locked','DELETE','INSERT','locked','locked','verified','COMMIT']);
  for (const change of [{ generation: '813' }, { collation: 'utf8mb4_bin' }]) {
    const changed = fixture(change);
    changed.review.mockResolvedValue(undefined);
    await changed.run({ ...req, preview: true });
    expect(changed.review.mock.calls[0][0].identity).not.toBe(identity);
  }
});

it.each([true, false])('rejects AUTO_INCREMENT before review with preview=%s', async preview => {
  const f = fixture({ auto: true });
  await expect(f.run({ ...req, preview })).rejects.toThrow(/自增/);
  expect(f.review).not.toHaveBeenCalled();
  expect(f.seen.at(-1)).toBe('ROLLBACK');
});

it.each([
  { globalSelect: false }, { denied: true }, { generation: '' }, { isolation: 'READ-COMMITTED' },
  { trigger: true }, { incoming: true }, { outgoing: true }, { generated: true },
])('refuses unsafe InnoDB targets before review %j', async options => {
  const f = fixture(options);
  await expect(f.run()).rejects.toThrow(/外键|生成列|触发器|无法核|无法完整/);
  expect(f.review).not.toHaveBeenCalled();
  expect(f.seen).not.toContain('COMMIT');
  expect(f.seen.at(-1)).toBe('ROLLBACK');
  expect(f.connection.destroy).toHaveBeenCalledOnce();
});

it.each([{ keys: ['label'] }, { fields: ['id'] }])('refuses a partial or stale mapping %j', async invalid => {
  const f = fixture();
  await expect(f.run({ ...req, ...invalid, preview: false })).rejects.toThrow(/结构|主键/);
  expect(f.review).not.toHaveBeenCalled();
  expect(f.seen.at(-1)).toBe('ROLLBACK');
});

it('rolls back failed readback and distinguishes lost InnoDB commit', async () => {
  const f = fixture({ stale: true });
  await expect(f.run()).rejects.toThrow(/回读/);
  expect(f.verified).not.toHaveBeenCalled();
  expect(f.seen.at(-1)).toBe('ROLLBACK');
  const lost = fixture({ lostCommit: true });
  await expect(lost.run()).rejects.toThrow(/提交结果未知/);
  expect(lost.seen).toContain('COMMIT');
});

it('only offers full replacement on writable MySQL and rejects another database', async () => {
  expect(capability('mysql', true)).toBeUndefined();
  expect(capability('oceanbase')).toBeUndefined();
  const replace = capability('mysql');
  expect(replace).toBeTypeOf('function');
  const connect = vi.spyOn(mysql, 'createConnection').mockRejectedValue(Error('unexpected connection'));
  await expect(replace({ ...req, database: 'other', preview: true }, vi.fn(), vi.fn(), new AbortController().signal))
    .rejects.toThrow(/数据库/);
  expect(connect).not.toHaveBeenCalled();
});
