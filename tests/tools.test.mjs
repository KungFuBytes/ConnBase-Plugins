import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { buildTool } from '../tools/shared/build.mjs';
import { localCatalog } from '../scripts/changes.mjs';

const { CONNBASE_SIGNING_KEY: unused, ...env } = process.env;
const fixtures = {
  json: { text: '!compact\n{ "id": 9007199254740993 }', expected: '{"id":9007199254740993}' },
  base64: { text: '!decode\n5L2g5aW9', expected: '你好' },
  url: { text: 'a+b/c', expected: 'a%2Bb%2Fc' },
  binlog: {
    text: '', events: [
      { database: 'test', table: 'books', operation: 'INSERT', position: 4, endPosition: 12 },
      { database: 'test', table: 'books', operation: 'INSERT', position: 12, endPosition: 20 },
    ], expected: [['test.books', 'INSERT', 2, 16, 4, 20]],
  },
};
for (const tool of localCatalog().filter(tool => tool.kind === 'tool')) {
  test(tool.id + ' builds independently and passes SDK validation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'connbase-tools-'));
    try {
      const file = join(tool.folder, 'manifest.json');
      copyFileSync(file, join(dir, 'manifest.json'));
      buildTool(dir, tool.folder, JSON.parse(readFileSync(file, 'utf8')));
      const check = JSON.parse(execFileSync(process.execPath, ['sdk/cli.cjs', 'check', dir],
        { encoding: 'utf8', env, windowsHide: true }));
      assert.equal(check.id, tool.id);
      assert.equal(check.version, tool.version);
      const { run } = await import(pathToFileURL(join(dir, 'index.mjs')).href);
      const { expected, ...input } = fixtures[tool.name];
      const result = run(input);
      assert.deepEqual(result.type === 'table' ? result.rows : result.text, expected);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('release packaging rejects a restricted driver, unknown selection and absent signing key', () => {
  for (const [name, message] of [['dameng', /禁止再分发/], ['../mysql', /找不到/], ['mysql', /CONNBASE_SIGNING_KEY/]]) {
    const result = spawnSync(process.execPath, ['scripts/build.mjs', '--only', name],
      { env, encoding: 'utf8', windowsHide: true });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, message);
  }
});
