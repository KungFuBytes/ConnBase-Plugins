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
      } finally {
        await db.disconnect();
      }
    }
  });
}
