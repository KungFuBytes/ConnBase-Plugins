import { createHash } from 'node:crypto';
import { x as extract } from 'tar';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const {version, sha256, urls} = JSON.parse(readFileSync(join(root, 'sdk.lock.json'), 'utf8'));
assert.match(version, /^\d+\.\d+\.\d+$/);
assert.match(sha256, /^[0-9a-f]{64}$/);
const suffix = '/releases/download/sdk-v' + version + '/connbase-sdk-' + version + '.tar.gz';
assert.deepEqual(urls, ['https://github.com/KungFuBytes/ConnBase', 'https://gitee.com/chaolemen/connbase'].map(u => u+suffix));
async function download() {
  for (const url of urls) {
    let result;
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(45000), credentials: 'omit' });
      if (!response.ok) { await response.body?.cancel(); continue; }
      result = Buffer.from(await response.arrayBuffer());
    } catch { continue; }
    assert.equal(createHash('sha256').update(result).digest('hex'), sha256, 'SDK 摘要不一致');
    return result;
  }
  throw new Error('无法下载指定 SDK，请检查网络后重试。');
}

const dest = join(root,'sdk');
const stage = mkdtempSync(join(root,'.sdk-'));
try {
  const archive = join(stage,'sdk.tar.gz');
  const dir = join(stage,'sdk');
  mkdirSync(dir);
  writeFileSync(archive, await download());
  // Windows' system tar may reject UTF-8 names under non-Chinese system locales.
  await extract({ file: archive, cwd: dir, strict: true });
  assert.equal(JSON.parse(readFileSync(join(dir,'package.json'),'utf8')).version, version);
  const files = path => readdirSync(path, {recursive:true}).sort().map(name => {
    const item = join(path,name);
    const stat = lstatSync(item);
    assert(!stat.isSymbolicLink());
    return [name,stat.isFile() ? createHash('sha256').update(readFileSync(item)).digest('hex') : ''];
  });
  if (existsSync(dest)) {
    assert(lstatSync(dest).isDirectory());
    assert.deepEqual(files(dir), files(dest), 'sdk 目录与锁定版本不一致。原目录已保留，请移走后重试。');
  } else renameSync(dir,dest);
  console.log('ConnBase SDK',version,'SHA-256 ✓');
} finally { rmSync(stage,{recursive:true,force:true}); }
