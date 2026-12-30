import { describe, expect, it, vi } from 'vitest';
import { manualStatement } from '../drivers/manualSql';
import { ManualSessions, type TransactionConnection } from '../drivers/manualTransaction';

describe('manual transaction grammar', () => {
  it.each([
    ['SELECT 1 AS id, 2 AS id;', 'SELECT', undefined],
    ["SELECT 'a;''b' AS v FROM items WHERE id IN (1,2) ORDER BY id DESC LIMIT 10", 'SELECT', 'items'],
    ['SELECT COUNT(*) AS n FROM items WHERE id>0 AND (price>0 OR price IS NULL)', 'SELECT', 'items'],
    ["INSERT INTO shop.`items` (id,label) VALUES (1,'北京'), (2,'a,b')", 'INSERT', 'items'],
    ["UPDATE items SET price=price+1, label='it''s safe;' WHERE id = 1", 'UPDATE', 'items'],
    ['DELETE FROM items WHERE id=9', 'DELETE', 'items'],
  ] as const)('allows %s', (sql, command, table) => {
    expect(manualStatement(sql, 'mysql', 'shop')).toEqual({ command, table });
  });

  it('understands Postgres schema and returning columns, but never database.schema.table', () => {
    expect(manualStatement('UPDATE "public"."items" SET price=10 WHERE id=1 RETURNING id,price', 'postgresql', 'shop'))
      .toEqual({ command: 'UPDATE', table: 'items' });
    expect(() => manualStatement('DELETE FROM other.public.items', 'postgresql', 'shop')).toThrow();
    expect(() => manualStatement('UPDATE other.items SET price=1', 'mysql', 'shop')).toThrow();
  });

  it.each([
    '', ';', 'SELECT 1;;', 'SELECT 1; COMMIT', 'BEGIN', 'END', 'START TRANSACTION', 'ROLLBACK',
    'SET autocommit=1', 'SAVEPOINT s', 'RELEASE SAVEPOINT s', 'COMMIT AND CHAIN', 'SELECT 1 /* comment */',
    '/*! COMMIT */', 'SELECT 1 -- hidden', 'SELECT 1 # hidden', 'SELECT @n:=1',
    'DO x', 'CALL audit()', 'EXECUTE prepared', 'GRANT ALL', 'CREATE TEMPORARY TABLE tmp(id INT)',
    'TRUNCATE TABLE items', 'DROP TABLE items', "LOAD DATA LOCAL INFILE 'x' INTO TABLE items",
    "SELECT * FROM items INTO OUTFILE 'x'", "SELECT LOAD_FILE('x')", 'SELECT dangerous(1)', 'SELECT nextval(1)',
    'SELECT "malicious"(1)', 'SELECT pg_sleep(2)', 'SELECT * FROM items FOR UPDATE', 'SELECT $$;COMMIT$$',
    'SELECT t.id FROM items t', 'SELECT * FROM a JOIN b ON a.id=b.id', 'SELECT * FROM a,b',
    'INSERT INTO t SELECT * FROM s', 'WITH x AS (SELECT 1) DELETE FROM items',
    'UPDATE a,b SET b.p = 1', 'UPDATE a SET p=(SELECT p FROM b)', 'UPDATE a SET price=fn(1)',
    'DELETE FROM a USING b', 'UPDATE a SET x=1;DROP TABLE a', "SELECT 'bad\\quote'", "SELECT 'open",
  ])('refuses uncertain SQL %s', sql => {
    for (const engine of ['postgresql', 'mysql'] as const) expect(() => manualStatement(sql, engine, 'shop')).toThrow();
  });
});

function connection() {
  return {
    begin: vi.fn(async () => {}),
    execute: vi.fn<TransactionConnection['execute']>(async () => ({ names: ['id','id'], rows: [[1, 2]] })),
    finish: vi.fn(async (_commit: boolean) => {}),
    cancel: vi.fn(async () => {}),
    destroy: vi.fn(),
  };
}

async function fixture() {
  const db = connection();
  const sessions = new ManualSessions();
  sessions.enable();
  let lost!: () => void;
  const lease = await sessions.open('mysql', 'shop', async notify => { lost = notify; return db; });
  return { db, sessions, lease, lost };
}

describe('manual transaction lifetimes', () => {
  it('separates native parameters, masks deferred errors and rolls back invalid binding attempts', async () => {
    const { db, lease } = await fixture();
    const sql = 'UPDATE items SET label=? WHERE id=?';
    const sensitive = "secret'); COMMIT; --";
    const values = [sensitive, 4];
    const result = await lease.executeBound(sql, values);
    expect(db.execute).toHaveBeenCalledWith(sql, { command:'UPDATE', table:'items' }, expect.any(Function), values);
    expect(JSON.stringify(result)).not.toContain(sensitive);
    db.finish.mockRejectedValueOnce(Error(sensitive));
    await expect(lease.finish(true)).rejects.toThrow(/隐藏/);
    for (const invalid of [false, true]) {
      const { db, lease } = await fixture();
      db.execute.mockRejectedValueOnce(Error(sensitive));
      const failed = await lease.executeBound(sql, invalid ? [sensitive] : values);
      expect(failed.hasError).toBe(true);
      expect(JSON.stringify(failed)).not.toContain(sensitive);
      expect(db.execute).toHaveBeenCalledTimes(invalid ? 0 : 1);
      expect(db.finish).toHaveBeenCalledWith(false);
      expect(lease.active()).toBe(false);
    }
  });

  it('cancels pending bound transactions even if the driver stalls', async () => {
    const { db, lease } = await fixture();
    db.execute.mockImplementationOnce(() => new Promise(() => {}));
    const controller = new AbortController();
    const result = lease.executeBound('SELECT ?', [1], controller.signal);
    controller.abort();
    expect((await result).results[0].cancelled).toBe(true);
    expect(db.cancel).toHaveBeenCalledOnce();
    expect(lease.active()).toBe(false);
  });

  it('executes on one lease, preserves duplicate column values and destroys it once after commit', async () => {
    const { db, lease } = await fixture();
    expect(lease.active()).toBe(true);
    expect(db.begin).toHaveBeenCalledOnce();
    await lease.execute('UPDATE items SET price=10 WHERE id=1');
    expect((await lease.execute('SELECT 1 AS id, 2 AS id')).results[0].rows).toEqual([{ id: 1, 'id (2)': 2 }]);
    expect(db.execute).toHaveBeenCalledTimes(2);
    await lease.finish(true);
    expect(db.finish).toHaveBeenCalledWith(true);
    expect(db.destroy).toHaveBeenCalledOnce();
    expect(lease.active()).toBe(false);
    await expect(lease.finish(true)).rejects.toThrow();
    await lease.finish(false);
    expect(db.destroy).toHaveBeenCalledOnce();
  });

  it('rolls back the entire transaction if validation or driver execution fails', async () => {
    for (const sql of ['SELECT 1; COMMIT', 'UPDATE products SET price=123']) {
      const { db, lease } = await fixture();
      db.execute.mockRejectedValueOnce(Error('write failed'));
      expect((await lease.execute(sql)).hasError).toBe(true);
      expect(db.execute).toHaveBeenCalledTimes(sql.startsWith('SELECT') ? 0 : 1);
      expect(db.finish).toHaveBeenCalledWith(false);
      expect(db.destroy).toHaveBeenCalledOnce();
      expect(lease.active()).toBe(false);
      await expect(lease.finish(true)).rejects.toThrow();
    }
  });

  it('commit failure is never reported as success, including when connectivity is lost during commit', async () => {
    for (const lostDuringCommit of [false, true]) {
      const { db, lost, lease } = await fixture();
      if (lostDuringCommit) db.finish.mockImplementationOnce(async () => { lost(); });
      else db.finish.mockRejectedValueOnce(Error('failed commit'));
      await expect(lease.finish(true)).rejects.toThrow(/未能确认/);
      expect(lease.active()).toBe(false);
      expect(db.destroy).toHaveBeenCalledOnce();
    }
  });

  it('invalidates an idle lease on a socket error, including duplicate end/error notifications', async () => {
    const { db, lost, lease } = await fixture();
    lost();
    lost();
    expect(lease.active()).toBe(false);
    await expect(lease.execute('SELECT 1')).rejects.toThrow(/已关闭/);
    await expect(lease.finish(true)).rejects.toThrow(/已关闭/);
    expect(db.destroy).toHaveBeenCalledOnce();
  });

  it('pre-cancellation rolls back before sending a statement', async () => {
    const { db, lease } = await fixture();
    const result = await lease.execute('SELECT 1', AbortSignal.abort());
    expect(result.results[0].cancelled).toBe(true);
    expect(db.execute).not.toHaveBeenCalled();
    expect(db.finish).toHaveBeenCalledWith(false);
    expect(lease.active()).toBe(false);
  });

  it('blocks concurrent commands and stops even if the driver callback never arrives', async () => {
    const { db, lease } = await fixture();
    const controller = new AbortController();
    db.execute.mockImplementationOnce(() => new Promise(() => {}));
    db.cancel.mockRejectedValueOnce(Error('cancel failed'));
    const result = lease.execute('SELECT 1', controller.signal);
    await expect(lease.execute('SELECT 2')).rejects.toThrow();
    await expect(lease.finish(true)).rejects.toThrow();
    controller.abort();
    expect((await result).results[0].cancelled).toBe(true);
    expect(db.cancel).toHaveBeenCalledOnce();
    expect(db.destroy).toHaveBeenCalledOnce();
    expect(lease.active()).toBe(false);
  });

  it('disconnect rolls back idle sessions, cancels busy sessions and rejects late acquisitions', async () => {
    const { sessions, db, lease } = await fixture();
    const busy = connection(), late = connection();
    busy.execute.mockImplementationOnce(() => new Promise(() => {}));
    const second = await sessions.open('postgresql', 'shop', async () => busy);
    const executing = second.execute('SELECT 1');
    let resolve!: (db: TransactionConnection) => void;
    const opening = sessions.open('mysql', 'shop', () => new Promise(done => { resolve = done; }));
    await sessions.disconnect();
    resolve(late);
    await expect(opening).rejects.toThrow();
    expect(late.destroy).toHaveBeenCalledOnce();
    expect(late.begin).not.toHaveBeenCalled();
    expect((await executing).results[0].cancelled).toBe(true);
    expect(db.finish).toHaveBeenCalledWith(false);
    expect(busy.cancel).toHaveBeenCalledOnce();
    expect(second.active() || lease.active()).toBe(false);
    await expect(sessions.open('mysql', 'shop', async () => connection())).rejects.toThrow();
  });
});
