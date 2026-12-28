import { describe, expect, it, vi } from 'vitest';
import { verifiedBatches } from '../../drivers/tableStream';

describe('transactional append checks', () => {
  const fields = { table: 't', database: 'db', fields: ['code','id'], keys: ['id'] };
  const signal = new AbortController().signal;
  const row = {code: "0'001", id: 23};
  it('binds data separately, checks a complete readback and refuses truncation', async () => {
    const execute = vi.fn(async (_sql: string, _args: unknown[]) => 1);
    const read = vi.fn(async () => [[row.code, row.id]]);
    const write = verifiedBatches('sqlite', fields, execute, read, signal);
    await write([row]);
    expect(execute.mock.calls[0][0]).toMatch(/^INSERT OR ABORT/);
    expect(execute.mock.calls[0][0]).not.toContain(row.code);
    expect(execute.mock.calls[0][1]).toEqual([row.code, row.id]);
    read.mockResolvedValueOnce([['0',row.id]]);
    await expect(write([row])).rejects.toThrow(/回读/);
    execute.mockResolvedValueOnce(0);
    await expect(write([row])).rejects.toThrow(/行数/);
    await expect(write([{...row, id:null}])).rejects.toThrow(/主键/);
  });
  it('honors cancellation before the next batch and does not round unsafe integers', async () => {
    const execute = vi.fn();
    const job = new AbortController();
    const write = verifiedBatches('postgresql', fields, execute, vi.fn(), job.signal);
    await expect(write([{...row,id:2**54}])).rejects.toThrow();
    job.abort();
    await expect(write([row])).rejects.toThrow();
    expect(execute).not.toHaveBeenCalled();
  });
});
