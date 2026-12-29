import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { changedPlugins, localCatalog, lockChanges } from '../scripts/changes.mjs';

const before = localCatalog();
const after = before.map(item => ({ ...item, version: '3.0.0' }));
const affected = (...paths) => changedPlugins(before, after, paths).map(p => p.name);

test('initial release includes the redistributable catalog only', () => {
  assert.deepEqual(changedPlugins([], before, []), before);
  assert.equal(before.filter(p => p.kind === 'connector').length, 12);
  assert.equal(before.filter(p => p.kind === 'tool').length, 4);
  assert.ok(!before.some(p => p.name === 'dameng'));
  assert.ok(before.every(p => p.tag === p.id + '-v' + p.version));
});

test('a local implementation, panel or manifest selects only its own package', () => {
  assert.deepEqual(affected('connectors/mysql/binlog.ts'), ['mysql']);
  assert.deepEqual(affected('tools/binlog/index.mjs'), ['binlog']);
  assert.deepEqual(affected('tools/json/panel.json', 'tools/json/manifest.json'), ['json']);
  assert.deepEqual(affected('connectors/dameng/adapter.ts'), []);
});

test('shared driver changes affect every declared consumer', () => {
  assert.deepEqual(affected('drivers/tableStream.ts'), ['kingbase','mysql','oceanbase','opengauss','postgresql','sqlite']);
  assert.deepEqual(affected('drivers/verifiedMerge.ts'), affected('drivers/tableStream.ts'));
  assert.deepEqual(affected('drivers/verifiedReplace.ts'), affected('drivers/tableStream.ts'));
  assert.deepEqual(affected('drivers/verifiedBatch.ts'), affected('drivers/tableStream.ts'));
  assert.deepEqual(affected('drivers/schemaSession.ts'), affected('drivers/tableStream.ts'));
  assert.deepEqual(affected('drivers/schemaCreate.ts'), affected('drivers/tableStream.ts'));
  assert.deepEqual(affected('drivers/schemaCycle.ts'), affected('drivers/tableStream.ts'));
  assert.deepEqual(affected('drivers/catalogSearch.ts'), affected('drivers/tableStream.ts'));
  assert.deepEqual(affected('drivers/manualTransaction.ts'), ['kingbase', 'mysql', 'oceanbase', 'opengauss', 'postgresql']);
  assert.deepEqual(affected('drivers/manualSql.ts'), ['kingbase','mssql','mysql','oceanbase','opengauss','postgresql']);
  assert.deepEqual(affected('drivers/boundSql.ts'), ['kingbase','mssql','mysql','oceanbase','opengauss','postgresql','sqlite']);
  assert.deepEqual(affected('drivers/mysql/adapter.ts'), ['mysql', 'oceanbase']);
  assert.deepEqual(affected('drivers/postgresql/package.json'), ['kingbase', 'opengauss', 'postgresql']);
  assert.equal(affected('connectors/build.mjs').length, 12);
});

test('shared panel changes spare headless tools, and release infrastructure is tracked', () => {
  assert.deepEqual(affected('tools/shared/panel.html'), ['base64', 'json', 'url']);
  assert.deepEqual(affected('tools/shared/textTools.ts'), ['base64', 'json', 'url']);
  assert.deepEqual(affected('tools/shared/build.mjs'), ['base64', 'binlog', 'json', 'url']);
  assert.equal(affected('sdk.lock.json').length, before.length);
  assert.deepEqual(affected('README.md', 'tools/json/README.md', 'connectors/mssql/adapter.test.ts'), []);
  assert.deepEqual(affected('package.json'), []);
});

test('lock changes target consumers of the changed dependency only', () => {
  const lock = readFileSync('pnpm-lock.yaml', 'utf8');
  assert.deepEqual(lockChanges(lock, lock), []);
  const change = name => lock.replace(new RegExp('(\\n  ' + name + '@[^\\n]+\\n    resolution: \\{integrity: )'), '$1changed-');
  assert.notEqual(change('vitest'), lock);
  assert.deepEqual(lockChanges(lock, change('vitest')), []);
  assert.deepEqual(affected(...lockChanges(lock, change('mysql2'))), ['mysql', 'oceanbase']);
  assert.deepEqual(affected(...lockChanges(lock, change('ioredis'))), ['redis']);
});

test('all affected releases need a newer SemVer, including indirect dependents', () => {
  const paths = ['drivers/mysql/adapter.ts'];
  const old = before.find(p => p.name === 'oceanbase');
  for (const version of [old.version, old.version + '+rebuilt', '1.0.0', old.version + '-rc.1']) {
    const partial = after.map(p => p.name === old.name ? { ...p, version } : p);
    assert.throws(() => changedPlugins(before, partial, paths), /drivers\.oceanbase/);
  }
  assert.equal(changedPlugins(before, after, paths).length, 2);
});
