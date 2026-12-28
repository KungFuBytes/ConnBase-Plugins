import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundleDriver } from '../connectors/build.mjs';
import { buildTool } from '../tools/shared/build.mjs';
import { localCatalog } from './changes.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));
const output = join(project, 'dist');
const cli = join(project, 'sdk', 'cli.cjs');
const args = process.argv.slice(2);
if (args[0] === '--') args.shift();
if (args.length && (args.length !== 2 || args[0] !== '--only' || !args[1])) {
  throw new Error('用法：pnpm build:plugins [--only mysql]');
}
const selected = localCatalog().filter(p => !args.length || p.name === args[1]);
if (!selected.length) throw new Error('找不到可分发的插件，请检查目录名。达梦驱动禁止再分发。');
const { CONNBASE_SIGNING_KEY, ...env } = process.env;
if (selected.some(p => p.kind === 'connector') && !CONNBASE_SIGNING_KEY) {
  throw new Error('连接器打包需要显式指定仓库外的 CONNBASE_SIGNING_KEY。工具可用 --only 单独构建。');
}

mkdirSync(output, { recursive: true });
const stage = mkdtempSync(join(output, '.build-'));
try {
  for (const { id, version, kind, folder, name } of selected) {
    const source = join(project, folder);
    const dir = join(stage, name);
    mkdirSync(dir);
    const manifest = join(source, 'manifest.json');
    copyFileSync(manifest, join(dir, 'manifest.json'));
    const connector = kind === 'connector';
    if (connector) writeFileSync(join(dir, 'driver.cjs'), await bundleDriver(source));
    else buildTool(dir, source, JSON.parse(readFileSync(manifest, 'utf8')));

    const archive = join(stage, name + '.cbp');
    const run = (options, ...commands) => execFileSync(process.execPath, [cli, ...commands], {
      cwd: stage, env: options, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8',
    });
    run(connector ? { ...env, CONNBASE_SIGNING_KEY: resolve(CONNBASE_SIGNING_KEY) } : env, 'pack', dir, archive);
    // The SDK verifies the signed bytes against its pinned public key, without executing guest code.
    const checked = JSON.parse(run(env, 'check', archive));
    if (checked.id !== id || checked.version !== version) throw new Error('插件打包结果与清单不符：' + name);
    console.log(id, version, '→', name + '.cbp');
  }
  for (const { name } of selected) {
    const file = name + '.cbp';
    renameSync(join(stage, file), join(output, file));
  }
} finally {
  rmSync(stage, { recursive: true, force: true });
}
