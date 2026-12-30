import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionConfig } from '../../sdk/driver';
import { MysqlAdapter } from '../../drivers/mysql/adapter';
import type { SchemaInspection, SqlSchemaSession } from '../../drivers/schemaSession';

const native = createRequire(new URL('../../drivers/mysql/adapter.ts', import.meta.url))('mysql2/promise');
const request = { database: 'sandbox', table: 'items', write: false };
const signal = new AbortController().signal;
const column = { kind: 'column', name: 'memo', type: 'text' } as const;
const index = { kind: 'index' as const, name: 'ix_pair', columns: ['id','title'] };

function fixture(readOnly = false) {
  const db = new MysqlAdapter({ type: 'mysql', readOnly } as ConnectionConfig, '127.0.0.1', 0);
  Object.assign(db, { pool: {}, controlOptions: { stream: () => { throw Error('Unexpected network operation'); } } });
  const columns = [
    { COLUMN_NAME: 'id', COLUMN_TYPE: 'int', IS_NULLABLE: 'NO', COLUMN_DEFAULT: null, EXTRA: 'auto_increment' },
    { COLUMN_NAME: 'title', COLUMN_TYPE: 'varchar(100)', IS_NULLABLE: 'YES', COLUMN_DEFAULT: null, EXTRA: '' },
    { COLUMN_NAME: 'def', COLUMN_TYPE: 'text', IS_NULLABLE: 'YES', COLUMN_DEFAULT: 'default', EXTRA: '' },
    { COLUMN_NAME: 'calc', COLUMN_TYPE: 'int', IS_NULLABLE: 'YES', COLUMN_DEFAULT: null, EXTRA: 'VIRTUAL GENERATED' },
  ];
  const options = { cardinality: 2, nextId: 3, engine: 'InnoDB', fail: false, type: 'varchar(100)' };
  const query = vi.fn(async (input: string | { sql: string }) => {
    const sql = typeof input === 'string' ? input : input.sql;
    if (sql.startsWith('SET ') || sql.startsWith('START ')) return [[]];
    if (sql.startsWith('SELECT *')) return [[], columns.map(c => ({ name: c.COLUMN_NAME }))];
    if (sql.startsWith('SHOW CREATE')) return [[{ 'Create Table': 'CREATE TABLE items (id INT\n) ENGINE=InnoDB AUTO_INCREMENT=' + options.nextId }]];
    if (sql.startsWith('SHOW INDEX')) {
      const part = { Non_unique: 1, Index_type: 'BTREE', Visible: 'YES', Collation: 'A', Cardinality: options.cardinality };
      return [[
        { ...part, Key_name: 'PRIMARY', Column_name: 'id', Seq_in_index: 1, Non_unique: 0 },
        { ...part, Key_name: 'ix_pair', Column_name: 'title', Seq_in_index: 2 },
        { ...part, Key_name: 'ix_pair', Column_name: 'id', Seq_in_index: 1 },
        { ...part, Key_name: 'ix_prefix', Column_name: 'def', Seq_in_index: 1, Sub_part: 2 },
        { ...part, Key_name: 'ix_desc', Column_name: 'def', Seq_in_index: 1, Collation: 'D' },
      ]];
    }
    if (sql.startsWith('ALTER TABLE') || sql.startsWith('CREATE INDEX')) {
      if (options.fail) throw Error('native details');
      return [{ warningStatus: 0 }];
    }
    throw Error('unexpected statement');
  });
  const execute = vi.fn(async ({sql}: {sql: string}) => {
    if (sql.includes('information_schema.TABLES')) return [[{ TABLE_SCHEMA: 'sandbox', TABLE_NAME: 'items',
      TABLE_TYPE: 'BASE TABLE', ENGINE: options.engine, server_id: 'server' }]];
    if (sql.includes('information_schema.COLUMNS')) return [columns.map(c =>
      c.COLUMN_NAME === 'title' ? { ...c, COLUMN_TYPE: options.type } : c)];
    if (sql.includes('information_schema.KEY_COLUMN_USAGE')) return [[]];
    throw Error('unexpected read');
  });
  const connection = { query, execute, on: vi.fn(), destroy: vi.fn(), rollback: vi.fn(async () => {}) };
  vi.spyOn(native, 'createConnection').mockResolvedValue(connection);
  const session = db.capabilities['sql.schema-session'] as SqlSchemaSession;
  async function inspect() {
    let result!: SchemaInspection;
    await session(request, async s => { result = await s.inspect(); }, signal);
    return result;
  }
  return { options, connection, session, inspect };
}
afterEach(() => vi.restoreAllMocks());

describe('MySQL schema session', () => {
  it('keeps stable schema revisions across DML, orders key parts and excludes lossy source definitions', async () => {
    const { session, options, inspect, connection } = fixture(true);
    const initial = await inspect();
    expect(initial.addableColumns).toEqual(['title']);
    expect(initial.addableIndexes).toEqual(['ix_pair']);
    expect(initial.structure.indexes.find(i => i.name === 'ix_pair')?.columns).toEqual(['id','title']);
    options.nextId = 17;
    options.cardinality = 6;
    expect((await inspect()).revision).toBe(initial.revision);
    options.type = 'varchar(120)';
    expect((await inspect()).revision).not.toBe(initial.revision);
    await expect(session({ ...request, write: true }, s => s.execute(column), signal)).rejects.toThrow(/只读/);
    await expect(session(request, s => s.execute(column), signal)).rejects.toThrow(/预览/);
    expect(connection.query.mock.calls.every(([sql]) => typeof sql === 'string')).toBe(true);
  });

  it('runs generated statements on a dedicated connection and reports an ambiguous disconnect', async () => {
    const { session, options, connection } = fixture();
    await expect(session({ ...request, write: true }, async s => {
      await s.inspect();
      expect(s.statement(index)).toBe('CREATE INDEX `ix_pair` ON `sandbox`.`items` (`id`, `title`)');
      await s.execute(column);
      options.fail = true;
      await s.execute(index);
    }, signal)).rejects.toThrow('提交结果未知，请先核对目标表。');
    expect(connection.query).toHaveBeenCalledWith({ sql: 'ALTER TABLE `sandbox`.`items` ADD COLUMN `memo` text', timeout: 30000 });
    expect(connection.destroy).toHaveBeenCalledOnce();
    expect(native.createConnection).toHaveBeenCalledOnce();
    expect(native.createConnection).toHaveBeenCalledWith(expect.objectContaining({ database: 'sandbox', multipleStatements: false }));
  });

  it('never executes on an unverified engine, even without a prior explicit inspect', async () => {
    const { session, options, connection } = fixture();
    options.engine = 'MyISAM';
    await expect(session({ ...request, write: true }, s => s.execute(column), signal)).rejects.toThrow(/基表/);
    expect(connection.query.mock.calls.every(([sql]) => typeof sql === 'string')).toBe(true);
  });
});
