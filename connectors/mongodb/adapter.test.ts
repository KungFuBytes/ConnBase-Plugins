import { expect, it, vi } from 'vitest';
import { createAdapter } from './index';

const insert = vi.hoisted(() => vi.fn());
vi.mock('mongodb', async importOriginal => {
  const { ObjectId } = await importOriginal<typeof import('mongodb')>();
  return {
    ObjectId,
    MongoClient: class {
      async connect() {}
      async close() {}
      db() {
        return {
          command: async () => ({ version: 'Fixture' }),
          collection: () => ({
            insertOne: insert,
            find: () => ({
              skip: (offset: number) => ({ limit: (size: number) => ({
                toArray: async () => [{
                  _id: new ObjectId('00112233445566778899aabb'), when: new Date(0), offset, size,
                }],
              }) }),
            }),
            countDocuments: async () => 12,
            indexes: async () => [{ name: '_id_', key: { _id: 1 }, unique: true }],
          }),
        };
      }
    },
  };
});

it('MongoDB 文档序列化、分页、索引和只读拦截', async () => {
  const id = 'isolated';
  const db = createAdapter({
    id, type: 'mongodb', name: 'local', host: '127.0.0.1', port: 0, env: 'local',
    username: 'reader', password: 'synthetic', readOnly: true, createdAt: '', updatedAt: '',
    ssh: { enabled: false, host: '', port: 22, username: '', authMethod: 'password' },
    ssl: { enabled: false, rejectUnauthorized: true },
  }, '127.0.0.1', 0, false);
  try {
    await db.connect();
    expect((await db.ping()).version).toContain('Fixture');
    const query = { connectionId: id, database: 'shop', collection: 'orders', page: 2, pageSize: 10 };
    expect(await db.findDocuments(query)).toMatchObject({
      totalCount: 12,
      documents: [{ _id: '00112233445566778899aabb', when: '1970-01-01T00:00:00.000Z', offset: 10, size: 10 }],
      indexes: [{ name: '_id_', key: { _id: 1 }, unique: true }],
    });
    expect(await db.insertDocument('shop', 'orders', '{}')).toMatchObject({ success: false });
    expect(insert).not.toHaveBeenCalled();
  } finally {
    await db.disconnect();
  }
});
