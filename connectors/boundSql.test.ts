import { describe, expect, it } from 'vitest';
import { validateBoundSql } from '../drivers/boundSql';
import { manualStatement } from '../drivers/manualSql';

describe('native binding boundary', () => {
  it.each([
    ['mysql', "SELECT 'literal ?;' AS v, ? FROM t WHERE id=?; -- ?"],
    ['mysql', 'EXPLAIN SELECT * FROM t WHERE a=? AND b=?'],
    ['sqlite', 'EXPLAIN QUERY PLAN SELECT * FROM [a?] WHERE id=? AND flag=?'],
    ['postgresql', 'SELECT $tag$;$3$tag$, $1::text, $2 /* $4 */;'],
    ['postgresql', 'EXPLAIN VERBOSE SELECT x FROM t WHERE id=$1 AND flag=$2'],
    ['mssql', 'SELECT [v@cb2] FROM t WHERE id=@cb1 AND flag=@cb2'],
  ] as const)('checks %s markers outside SQL literals and comments', (engine, sql) => {
    const values = ["私密'; DELETE FROM t; --", true];
    const validated = validateBoundSql(sql, values, engine);
    expect(validated.values).toEqual(values);
    expect(validated.values).not.toBe(values);
  });

  it.each([
    ['mysql','SELECT ?; UPDATE t SET a=1'], ['mysql','SELECT ?;;'], ['mysql','SELECT ? --bad'],
    ['mysql','SELECT ? # test\n; DELETE FROM t'], ['mysql','SELECT ? /*! 1 */'],
    ['mysql','SELECT ? /*'], ['mysql','SELECT ?2'], ['mysql','SELECT ?, :other'],
    ['sqlite','SELECT ?; /* comment */ SELECT 1'], ['sqlite','SELECT ?123'], ['sqlite','SELECT ?,$1'],
    ['postgresql','SELECT $1, $1'], ['postgresql','SELECT $2'], ['postgresql','SELECT $01'],
    ['postgresql','SELECT $1, ?'], ['postgresql','SELECT $1a'], ['postgresql','SELECT $1, $$'],
    ['postgresql','SELECT $1 /* outer /* inner */ */'], ['postgresql','EXPLAIN ANALYZE SELECT $1'],
    ['postgresql','EXPLAIN VERBOSE DELETE FROM t WHERE id=$1'],
    ['mssql','SELECT @cb01'], ['mssql','SELECT @cb1, @id'], ['mssql','SELECT @cb1; DROP TABLE t'],
  ] as const)('refuses unsafe or ambiguous %s input %s', (engine, sql) => {
    expect(() => validateBoundSql(sql, [1], engine)).toThrow(/原生参数/);
  });

  it('validates primitive values, payload bytes, UTF-16 and count before binding', () => {
    for (const invalid of [undefined, null, {}, [], [Infinity], [NaN], [2**53], [1n], [[]],
      [{toPostgres: () => 42}], ['\uD800'], ['\uDC00'], ['\0'], ['a'.repeat(16385)]]) {
      expect(() => validateBoundSql('SELECT ?', invalid, 'sqlite')).toThrow();
    }
    const sql = (n:number) => 'SELECT ' + Array(n).fill('?').join(',');
    expect(validateBoundSql(sql(1024), Array(1024).fill(-1.25), 'sqlite').values).toHaveLength(1024);
    expect(() => validateBoundSql(sql(1025), Array(1025).fill(true), 'mysql')).toThrow();
    expect(() => validateBoundSql(sql(100), Array(100).fill('词'.repeat(16384)), 'mysql')).toThrow();
    expect(() => validateBoundSql(sql(1) + ' '.repeat(4*1024*1024 - 9), [0], 'sqlite')).toThrow();
    expect(validateBoundSql(sql(2), ['😀', null], 'sqlite').values).toEqual(['😀',null]);
  });

  it('permits native parameters only in expressions and in explicitly bound transactions', () => {
    for (const [engine, sql, count] of [
      ['mysql','INSERT INTO t VALUES (?,?), (?,?)',4],
      ['postgresql','UPDATE t SET a=a+$1 WHERE id=$2 RETURNING id',2],
      ['postgresql','SELECT * FROM t WHERE id IN ($1, $2) LIMIT $3 OFFSET $4',4],
      ['mssql','SELECT TOP (@cb1) [v] FROM [dbo].[t] WHERE [id]=@cb2',2],
    ] as const) {
      expect(() => manualStatement(sql,engine,'db',count)).not.toThrow();
      expect(() => manualStatement(sql,engine,'db')).toThrow();
    }
    for (const sql of ['SELECT * FROM ?', 'SELECT ? AS ?', 'SELECT a FROM t ORDER BY ?',
      'SELECT ?; COMMIT', 'SELECT ?, sleep(1)', 'SELECT ? /* hint */', 'UPDATE t SET ?=1']) {
      expect(() => manualStatement(sql,'mysql','db',1)).toThrow();
    }
    expect(() => manualStatement('SELECT @cb1 DELETE FROM t','mssql','db',1)).toThrow();
  });
});
