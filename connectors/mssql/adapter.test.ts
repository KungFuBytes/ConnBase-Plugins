import { expect, it, vi } from 'vitest';
import { createAdapter } from './index';

const sql = vi.hoisted(() => vi.fn());
vi.mock('mssql', () => ({
  default: {
    ConnectionPool: class {
      async connect() {}
      async close() {}
      request() {
        return { query: async (query: string) => {
          sql(query);
          return { recordset: query.includes('@@VERSION') ? [{ version: 'Fixture' }] : [{ ID: 7 }] };
        }};
      }
    },
  },
}));

it('mssql 归一化列、结果行并拦截只读写入', async () => {
  const id = 'isolated';
  const db = createAdapter({
    id, type: 'mssql', name: 'local', host: '127.0.0.1', port: 0, env: 'local',
    username: 'reader', password: 'synthetic', readOnly: true, createdAt: '', updatedAt: '',
    ssh: { enabled: false, host: '', port: 22, username: '', authMethod: 'password' },
    ssl: { enabled: false, rejectUnauthorized: true },
  }, '127.0.0.1', 0, false);
  try {
    await db.connect();
    expect((await db.ping()).version).toContain('Fixture');
    sql.mockClear();
    const query = 'SELECT 7 AS ID';
    expect((await db.executeQuery(query)).results[0]).toMatchObject({
      rows: [{ ID: 7 }], columns: [{ name: 'ID' }], rowCount: 1,
    });
    expect((await db.executeQuery('DELETE FROM demo')).hasError).toBe(true);
    expect(sql.mock.calls).toEqual([[query]]);
  } finally {
    await db.disconnect();
  }
});
