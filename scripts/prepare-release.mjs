// Run only after a clean build from a reviewed commit. Publish the CBP and its digest together.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, lstatSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { localCatalog } from './changes.mjs';
import './build-notices.mjs';

const root = fileURLToPath(new URL('../',import.meta.url));
const out = join(root, 'dist');
const plugins = localCatalog().map(({ id, version, name, tag }) => {
  const file = name + '.cbp';
  const path = join(out,file);
  assert(lstatSync(path).isFile());
  const result = JSON.parse(execFileSync(process.execPath, [join(root,'sdk','cli.cjs'), 'check', path],
    { cwd: root, encoding: 'utf8', windowsHide: true }));
  assert.equal(result.id,id);
  assert.equal(result.version,version);
  const sha256 = createHash('sha256').update(readFileSync(path)).digest('hex');
  writeFileSync(path + '.sha256', sha256 + '  ' + file + '\n');
  return { id, version, file, sha256, urls: [
    'https://github.com/KungFuBytes/ConnBase-Plugins/releases/download/' + tag + '/' + file,
    'https://gitee.com/chaolemen/connbase-plugins/releases/download/' + tag + '/' + file,
  ] };
});
writeFileSync(join(out,'bundled-plugins.lock.json'), JSON.stringify({ plugins }, null, 2) + '\n');
console.log('已校验 ' + plugins.length + ' 个可分发插件，生成 CBP 摘要和候选锁文件。');
