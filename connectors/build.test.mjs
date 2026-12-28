import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isBuiltin, createRequire } from 'node:module';
import { readdirSync, readFileSync } from 'node:fs';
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
    for (const flag of ['sql.safe-mutations', 'sql.cancel-query']) {
      assert.equal(runtime.profile.capabilities.includes(flag), db.capabilities?.[flag] === true);
    }
    assert.equal(runtime.profile.capabilities.includes('sql.manual-transaction'),
      typeof db.capabilities?.['sql.manual-transaction'] === 'function');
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
