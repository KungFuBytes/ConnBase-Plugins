import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isBuiltin, createRequire } from 'node:module';
import { readdirSync, readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileFunction } from 'node:vm';
import { bundleDriver } from './build.mjs';

// No workspace resolution. This has the same input as an installed driver.
const nativeRequire = createRequire(import.meta.url);
function loadBuiltin(name) {
  if (!isBuiltin(name)) throw new Error('Driver needs an external module: ' + name);
  return nativeRequire(name);
}
for (const entry of readdirSync(import.meta.dirname, {withFileTypes: true})) {
  if (!entry.isDirectory() || entry.name === 'node_modules') continue;
  const dir = join(import.meta.dirname, entry.name);
  test(entry.name + ' runs from its CommonJS payload alone', async () => {
    const {extension: {runtime}} = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
    const data = await bundleDriver(dir);
    const mod = {exports: {}};
    compileFunction(data.toString(), ['require', 'module', 'exports', '__filename', '__dirname'])(
      loadBuiltin, mod, mod.exports, 'driver.cjs', '.');
    const db = mod.exports.createAdapter({
      type: entry.name, host: '127.0.0.1', ssl: {enabled: false}, ssh: {enabled: false},
    }, '127.0.0.1', runtime.defaultPort, false);
    assert.equal(db.kind, runtime.profile.kind);
    for (const flag of ['sql.safe-mutations', 'sql.cancel-query', 'sql.committed-stream']) {
      assert.equal(runtime.profile.capabilities.includes(flag), db.capabilities?.[flag] === true);
    }
    assert.equal(runtime.profile.capabilities.includes('sql.manual-transaction'),
      typeof db.capabilities?.['sql.manual-transaction'] === 'function');
    assert.equal(runtime.profile.capabilities.includes('sql.bound-query'),
      typeof db.capabilities?.['sql.bound-query'] === 'function');
    const canMerge = ['mysql','postgresql','sqlite'].includes(entry.name);
    assert.equal(runtime.profile.capabilities.includes('sql.schema-session'), canMerge);
    assert.equal(typeof db.capabilities?.['sql.schema-session'] === 'function', canMerge);
    assert.equal(runtime.profile.capabilities.includes('sql.schema-create'), canMerge);
    assert.equal(typeof db.capabilities?.['sql.schema-create'] === 'function', canMerge);
    assert.equal(runtime.profile.capabilities.includes('sql.catalog-search'), canMerge);
    assert.equal(typeof db.capabilities?.['sql.catalog-search'] === 'function', canMerge);
    const routines = ['mysql','postgresql'].includes(runtime.driver);
    assert.equal(runtime.profile.capabilities.includes('sql.routines'), routines);
    assert.equal(typeof db.capabilities?.['sql.routines'] === 'function', routines);
    assert.equal(runtime.profile.capabilities.includes('sql.verified-merge'), canMerge);
    assert.equal(typeof db.capabilities?.['sql.verified-merge'] === 'function', canMerge);
    assert.equal(runtime.profile.capabilities.includes('sql.verified-replace'), canMerge);
    assert.equal(runtime.profile.capabilities.includes('sql.verified-delete'), canMerge);
    assert.equal(typeof db.capabilities?.['sql.verified-replace'] === 'function', canMerge);
    assert.equal(typeof db.capabilities?.['sql.verified-delete'] === 'function', canMerge);
    assert.equal(runtime.profile.capabilities.includes('sql.verified-batch'), canMerge);
    assert.equal(typeof db.capabilities?.['sql.verified-batch'] === 'function', canMerge);
    assert.equal(runtime.profile.capabilities.includes('sql.schema-cycle'),canMerge);
    assert.equal(typeof db.capabilities?.['sql.schema-cycle']==='function',canMerge);
    if (canMerge) {
      const read = mod.exports.createAdapter({
        type: entry.name, readOnly: true, host: '127.0.0.1', ssl: {enabled: false}, ssh: {enabled: false},
      }, '127.0.0.1', runtime.defaultPort, false);
      assert.equal(read.capabilities['sql.verified-merge'], undefined);
      assert.equal(read.capabilities['sql.verified-replace'], undefined);
      assert.equal(read.capabilities['sql.verified-delete'], undefined);
      assert.equal(read.capabilities['sql.verified-batch'], undefined);
      assert.equal(read.capabilities['sql.schema-cycle'], undefined);
      assert.equal(typeof read.capabilities['sql.schema-session'], 'function');
      assert.equal(typeof read.capabilities['sql.schema-create'], 'function');
      assert.equal(typeof read.capabilities['sql.catalog-search'], 'function');
      assert.equal(read.capabilities['sql.committed-stream'] === true, entry.name === 'sqlite');
      assert.equal(typeof db.capabilities['sql.verified-append'], 'function');
      assert.notEqual(db.capabilities['sql.verified-append'], db.capabilities['sql.verified-merge']);
    }
    if (['mysql','oceanbase','postgresql','kingbase','opengauss','sqlite','mssql'].includes(entry.name)) {
      const bound = db.capabilities['sql.bound-query'];
      assert.equal(typeof bound, 'function');
      await assert.rejects(bound('SELECT 1; SELECT 2', [1]), /原生参数/);
      await assert.rejects(bound('SELECT 1', undefined), /原生参数/);
    }
    if (runtime.profile.capabilities.includes('sql.manual-transaction')) {
      assert.equal(typeof db.capabilities['sql.manual-transaction'], 'function');
      assert.equal(db.capabilities['sql.safe-mutations'], true);
      assert.equal(db.capabilities['sql.cancel-query'], true);
      const read = mod.exports.createAdapter({
        type: entry.name, readOnly: true, host: '127.0.0.1', ssl: {enabled: false}, ssh: {enabled: false},
      }, '127.0.0.1', runtime.defaultPort, false);
      assert.equal(read.capabilities['sql.manual-transaction'], undefined);
    }
    if (runtime.profile.capabilities.includes('ssh.tunnel')) assert.equal(typeof mod.exports.createSshTunnel, 'function');
    if (runtime.profile.capabilities.includes('mysql.binlog.read')) {
      for (const method of ['probe', 'list', 'read', 'scan'])
        assert.equal(typeof db.capabilities['mysql.binlog.read'][method], 'function');
    }
    if (entry.name === 'sqlite') {
      await verifySqliteBindings(mod.exports.createAdapter);
      try {
        await db.connect();
        const query = await db.executeQuery('SELECT 41 + 1 AS answer');
        assert.deepEqual(query.results[0].rows, [{answer: 42}]);
        const aliases = await db.executeQuery('SELECT 1 AS id, 2 AS id, 3 AS "id (2)", 4 AS "__proto__"');
        const result = aliases.results[0];
        assert.deepEqual(result.columns.map(c => c.name), ['id', 'id (3)', 'id (2)', '__proto__']);
        assert.deepEqual(Object.values(result.rows[0]), [1, 2, 3, 4]);
        await db.executeQuery("CREATE TABLE demo (id INTEGER PRIMARY KEY, val TEXT COLLATE NOCASE); INSERT INTO demo VALUES (1, 'A'), (2, NULL)");
        const change = (original, after) => ({
          type:'update', primaryKeys:{id:1}, originalValues:{val:original}, changes:{val:after}
        });
        const apply = mutations => db.applyMutations({database:'main', table:'demo', mutations});
        assert.equal(db.capabilities['sql.safe-mutations'], true);
        assert.equal((await apply([change('A',"B's")])).affectedRows, 1);
        const failed = await apply([{type:'delete',primaryKeys:{id:2},originalValues:{val:null}}, change("b's",'C')]);
        assert.equal(failed.success, false);
        assert.equal(failed.affectedRows, 0);
        assert.equal((await apply([{type:'delete',primaryKeys:{id:2}}])).success, false);
        assert.deepEqual((await db.executeQuery('SELECT val FROM demo ORDER BY id')).results[0].rows, [{val:"B's"},{val:null}]);
        const modify = {table:'demo', database:'main', columns:[{status:'modified', name:'val', originalName:'val', type:'INTEGER', nullable:true, primaryKey:false, defaultValue:null}]};
        assert.throws(() => db.previewDDL(modify), /重建/);
        assert.equal((await db.applyDDL(modify)).success, false);
      } finally {
        await db.disconnect();
      }
    }
  });
}

async function verifySqliteBindings(createAdapter) {
  const dir = mkdtempSync(join(tmpdir(), 'connbase-sqlitedb-'));
  const file = join(dir,'bound.sqlite');
  const make = (filePath, readOnly = false) => createAdapter({type:'sqlite', filePath, readOnly},'',0,false);
  try {
    for (const path of [':memory:', file]) {
      const db = make(path);
      await db.connect();
      try {
        const run = db.capabilities['sql.bound-query'];
        const secret = "a'; DROP TABLE t; -- ?";
        const query = "SELECT ? AS v, ? AS v, ? AS n, ? AS flag, '?;' AS literal";
        const result = (await run(query, [secret, 2.5, null, true])).results[0];
        assert.equal(result.sql, query);
        assert.deepEqual(result.rows, [{v:secret,'v (2)':2.5,n:null,flag:1,literal:'?;'}]);
        assert.equal((await db.executeQuery("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT UNIQUE); INSERT INTO t VALUES (1,'one'), (2,'two')")).hasError,false);
        const read = async () => (await run('SELECT v FROM t WHERE id=?',[1])).results[0].rows[0].v;
        assert.equal((await db.executeQuery("BEGIN; UPDATE t SET v='pending' WHERE id=1")).hasError,false);
        assert.equal(await read(), 'pending');
        const mutation = { type:'update',primaryKeys:{id:2}, originalValues:{v:'two'}, changes:{v:'edited'} };
        const grid = () => db.applyMutations({database:'main', table:'t', mutations:[mutation]});
        assert.equal((await grid()).success, false);
        assert.equal(await read(), 'pending');
        const ddl = {database:'main', table:'t', columns:[{status:'added',name:'n',type:'INTEGER',nullable:true}]};
        assert.ok(db.previewDDL(ddl).length);
        assert.equal((await db.applyDDL(ddl)).success,false);
        assert.equal(await read(), 'pending');
        await assert.rejects(db.capabilities['sql.verified-append']({database:'main',table:'t',fields:['id','v'],keys:['id']},
          async push => push([{id:3, v:'three'}]), new AbortController().signal), /事务/);
        const update = 'UPDATE t SET v=? WHERE id=?';
        assert.equal((await run(update, [secret,2])).hasError,true);
        assert.equal(await read(), 'pending');
        assert.equal((await db.executeQuery('ROLLBACK')).hasError,false);
        assert.equal(await read(), 'one');
        assert.equal((await grid()).success,true);
        assert.equal((await run(update,[secret,1])).results[0].affectedRows, 1);
        assert.equal(await read(),secret);
        const duplicate = await run(update,[secret,2]);
        assert.equal(duplicate.hasError, true);
        assert.ok(!JSON.stringify(duplicate).includes(secret));
        assert.equal((await run('EXPLAIN QUERY PLAN SELECT v FROM t WHERE id=?',[1])).hasError,false);
        const cancel = new AbortController();
        const pending = run('WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i<?) SELECT * FROM c',
          [50000], 'main', cancel.signal);
        setImmediate(() => cancel.abort());
        assert.equal((await pending).results[0].cancelled,true);
        assert.equal((await db.executeQuery("BEGIN; UPDATE t SET v='retained' WHERE id=1")).hasError,false);
        assert.equal((await db.executeQuery('COMMIT')).hasError,false);
        for (const [setup,cleanup,scope] of [
          ["CREATE TEMP TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t VALUES(1,'temporary')", 'DROP TABLE temp.t', 'temp'],
          ["ATTACH ':memory:' AS other; CREATE TABLE other.t (id INTEGER PRIMARY KEY,v TEXT); INSERT INTO other.t VALUES(1,'temporary')", 'DETACH other','other'],
        ]) {
          const setupResult = await db.executeQuery(setup);
          if (path === file) assert.match(setupResult.results.at(-1).error,/未写入文件/);
          else assert.equal(setupResult.hasError,false);
          const blocked = await run(update, [secret,1]);
          assert.match(blocked.results[0].error,/临时对象或附加库/);
          assert.match((await grid()).error,/临时对象或附加库/);
          assert.match((await db.applyDDL(ddl)).error,/临时对象或附加库/);
          await assert.rejects(db.capabilities['sql.verified-append']({database:'main',table:'t',fields:['id','v'],keys:['id']},
            async push => push([{id:3,v:'three'}]),new AbortController().signal),/临时对象或附加库/);
          assert.deepEqual((await run('SELECT v FROM main.t WHERE id=?',[1])).results[0].rows,[{v:'retained'}]);
          assert.deepEqual((await run('SELECT v FROM '+scope+'.t WHERE id=?',[1])).results[0].rows,[{v:'temporary'}]);
          assert.equal((await db.executeQuery(cleanup)).hasError,false);
        }
      } finally { await db.disconnect(); }
    }
    const readOnly = make(file, true);
    try {
      await readOnly.connect();
      const run = readOnly.capabilities['sql.bound-query'];
      assert.equal((await run('DELETE FROM t WHERE id=?',[1])).hasError,true);
      assert.deepEqual((await run('SELECT v FROM t WHERE id=?',[1])).results[0].rows, [{v:'retained'}]);
    } finally { await readOnly.disconnect(); }
  } finally { rmSync(dir, {recursive:true, force:true}); }
}
