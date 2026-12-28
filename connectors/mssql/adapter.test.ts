import { expect, it, vi } from 'vitest';
import { createAdapter } from './index';

const sql = vi.hoisted(() => vi.fn());
const input = vi.hoisted(() => vi.fn());
const cancel = vi.hoisted(() => vi.fn());
const connect = vi.hoisted(() => vi.fn());
vi.mock('mssql', () => ({
  default: {
    Bit: 'Bit', MAX: -1, Int:'Int', BigInt:'BigInt', Float:'Float', NVarChar: () => 'NVarChar',
    ConnectionPool: class {
      constructor(config: { database: string }) { connect(config.database); }
      async connect() {}
      async close() {}
      request() {
        return { input, cancel, query: async (query: string) => {
          await sql(query);
          if (query.includes('@@VERSION')) return { recordset: [{version:'Fixture'}] };
          return { recordset: [[7, 8]], columns: [[{name:'ID'}, {name:'ID'}]] };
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
    const query = 'SELECT 7 AS ID, 8 AS ID';
    expect((await db.executeQuery(query)).results[0]).toMatchObject({
      rows: [{ ID: 7, 'ID (2)': 8 }], columns: [{ name: 'ID' }, { name:'ID (2)' }], rowCount: 1,
    });
    expect((await db.executeQuery('DELETE FROM demo')).hasError).toBe(true);
    expect(sql.mock.calls).toEqual([[query]]);
    const bound = db.capabilities['sql.bound-query'];
    const text = 'SELECT @cb1 AS arg, @cb2, @cb3, @cb4, @cb5, @cb6';
    const secret = "'; DROP TABLE test; --";
    const args = [secret, true, 5, 2**36, 1.25, null];
    expect((await bound(text,args,'db')).hasError).toBe(false);
    expect(connect).toHaveBeenLastCalledWith('db');
    expect(input.mock.calls).toEqual([
      ['cb1','NVarChar',secret],['cb2','Bit',true],['cb3','Int',5],['cb4','BigInt',2**36],
      ['cb5','Float',1.25],['cb6','NVarChar',null],
    ]);
    expect(sql).toHaveBeenLastCalledWith(text);
    sql.mockClear();
    await expect(bound('SELECT @cb1 DELETE FROM demo',[1])).rejects.toThrow(/单条/);
    expect((await bound('DELETE FROM demo WHERE id=@cb1',[1])).hasError).toBe(true);
    expect(sql).not.toHaveBeenCalled();
    sql.mockRejectedValueOnce(Error(secret));
    const failed = await bound(text,args);
    expect(failed.hasError).toBe(true);
    expect(JSON.stringify(failed)).not.toContain(secret);
    const ctrl = new AbortController();
    const executing = bound(text,args,undefined,ctrl.signal);
    ctrl.abort();
    expect((await executing).results[0].cancelled).toBe(true);
    expect(cancel).toHaveBeenCalledOnce();
  } finally {
    await db.disconnect();
  }
});
