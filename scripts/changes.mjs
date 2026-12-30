import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { loadAll } from 'js-yaml';
import semver from 'semver';

const root = fileURLToPath(new URL('../', import.meta.url));
const groups = { connectors: 'connector', tools: 'tool' };
const validVersion = value => typeof value === 'string' && value.length <= 64 &&
  /^[0-9]/.test(value) && value.trim() === value && semver.valid(value);

function readCatalog(files, readJson) {
  const paths = new Set(files);
  const ids = new Set();
  const names = new Set();
  const releases = [];
  for (const path of files) {
    const match = /^(connectors|tools)\/([^/]+)\/manifest\.json$/.exec(path);
    if (!match) continue;
    const [, group, name] = match;
    const { id, kind, schemaVersion, version, minAppVersion, extension } = readJson(path);
    if (groups[group] !== kind || schemaVersion !== '1.3' || !validVersion(version) || !validVersion(minAppVersion) ||
        typeof id !== 'string' || id.length > 100 || !/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(id) ||
        !/^[a-z][a-z0-9-]*$/.test(name)) throw new Error('清单标识、类型、契约或版本不合法：' + path);
    if (ids.has(id) || names.has(name)) throw new Error('插件标识或输出名称重复：' + path);
    ids.add(id);
    names.add(name);
    const folder = group + '/' + name;
    const pkg = folder + '/package.json';
    const metadata = paths.has(pkg) ? readJson(pkg) : undefined;
    if (metadata && metadata.version !== version) throw new Error(pkg + ' 的版本必须与清单一致');
    // The Dameng vendor driver must never be included in a distributable archive.
    if (name === 'dameng' || id === 'drivers.dameng' || extension?.runtime?.driver === 'dameng') continue;
    const drivers = Object.keys(metadata?.dependencies ?? {})
      .filter(key => key.startsWith('@connbase/driver-'))
      .map(key => 'drivers/' + key.slice('@connbase/driver-'.length) + '/');
    releases.push({ id, version, name, kind, tag: id + '-v' + version, folder, drivers });
  }
  return releases.sort((a, b) => a.id.localeCompare(b.id, 'en'));
}

export function localCatalog() {
  const files = [];
  for (const group of Object.keys(groups)) {
    for (const entry of readdirSync(join(root, group), { withFileTypes: true })) {
      if (!entry.isDirectory() || ['node_modules', 'shared'].includes(entry.name)) continue;
      const folder = group + '/' + entry.name;
      const items = readdirSync(join(root, folder));
      if (!items.includes('manifest.json')) throw new Error('缺少清单：' + folder);
      files.push(folder + '/manifest.json');
      if (items.includes('package.json')) files.push(folder + '/package.json');
    }
  }
  return readCatalog(files, name => JSON.parse(readFileSync(join(root, name), 'utf8')));
}

function git(...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
}

function snapshot(ref) {
  const sha = git('rev-parse', '--verify', '--end-of-options', ref + '^{commit}').trim();
  const paths = git('ls-tree', '-rz', '--name-only', sha, '--', 'connectors', 'tools').split('\0')
    .filter(path => /^(connectors|tools)\/[^/]+\/(manifest|package)\.json$/.test(path));
  const plugins = readCatalog(paths, path => JSON.parse(git('show', sha + ':' + path)));
  return { sha, plugins };
}

const relevant = file => !/\.(md|mdx)$/i.test(file) && !/\.(test|spec)\.[a-z]+$/.test(file) && !file.includes('/tests/');

function affected(plugin, path) {
  if (['drivers/tableStream.ts', 'drivers/verifiedMerge.ts', 'drivers/verifiedReplace.ts', 'drivers/verifiedDelete.ts', 'drivers/verifiedBatch.ts', 'drivers/schemaSession.ts', 'drivers/schemaCreate.ts', 'drivers/schemaCycle.ts', 'drivers/catalogSearch.ts'].includes(path)) return plugin.kind === 'connector' &&
    ['mysql','oceanbase','postgresql','kingbase','opengauss','sqlite'].includes(plugin.name);
  if (path === 'drivers/manualSql.ts' && plugin.name === 'mssql') return true;
  if (path === 'drivers/manualSql.ts' || path === 'drivers/manualTransaction.ts' || path === 'drivers/routines.ts') {
    return plugin.drivers.some(prefix => prefix === 'drivers/mysql/' || prefix === 'drivers/postgresql/');
  }
  if (path === 'drivers/sqlGrid.ts' || path === 'drivers/boundSql.ts') return plugin.kind === 'connector' &&
    ['mysql', 'oceanbase', 'postgresql', 'kingbase', 'opengauss', 'sqlite', 'mssql'].includes(plugin.name);
  if (path.startsWith(plugin.folder + '/')) return true;
  if (path.startsWith('drivers/')) return plugin.drivers.some(prefix => path.startsWith(prefix));
  if (path.startsWith('tools/shared/')) return plugin.kind === 'tool' &&
    (path === 'tools/shared/build.mjs' || plugin.name !== 'binlog');
  if (path === 'connectors/build.mjs') return plugin.kind === 'connector';
  return ['sdk.lock.json', 'scripts/build.mjs', 'pnpm-workspace.yaml'].includes(path);
}

// Follow each workspace's runtime graph only. A test runner upgrade never changes a CBP.
function dependencies(lock, folder) {
  const importer = lock.importers[folder];
  const result = new Map();
  function visit(name, version) {
    const key = name + '@' + version;
    if (result.has(key) || version.startsWith('link:')) return;
    const snapshot = lock.snapshots[key];
    if (!snapshot) throw new Error('无法解析锁文件依赖：' + key);
    result.set(key, lock.packages[key.split('(')[0]]?.resolution);
    for (const [child, ref] of Object.entries({ ...snapshot.dependencies, ...snapshot.optionalDependencies })) {
      visit(child, ref);
    }
  }
  if (folder === '.') visit('esbuild', importer.devDependencies.esbuild.version);
  else for (const [name, ref] of Object.entries({ ...importer?.dependencies, ...importer?.optionalDependencies })) {
    visit(name, ref.version);
  }
  return result;
}

export function lockChanges(base, head) {
  const [before, after] = [base, head].map(text => loadAll(text).at(-1));
  return Object.keys(after.importers)
    .filter(folder => !isDeepStrictEqual(dependencies(before, folder), dependencies(after, folder)))
    .map(folder => folder === '.' ? 'scripts/build.mjs' : folder + '/package.json');
}

/** Compare complete commits, even on CI where HEAD may be a synthetic merge commit. */
export function changedPlugins(before, after, paths) {
  const prior = new Map(before.map(item => [item.id, item.version]));
  const files = paths.filter(relevant);
  const changed = after.filter(item => !prior.has(item.id) || files.some(path => affected(item, path)));
  const unchanged = changed.filter(item => prior.has(item.id) && !semver.gt(item.version, prior.get(item.id)));
  if (unchanged.length) throw new Error('以下插件需要递增版本：' + unchanged.map(p => p.id).join(', '));
  return changed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args[0] === '--') args.shift();
  const [base, head = 'HEAD'] = args;
  if (!base || args.length > 2 || (base === '--all' && args.length > 1)) {
    throw new Error('用法：pnpm changes <base> [head] 或 pnpm changes --all');
  }
  let selected;
  if (base === '--all') {
    selected = localCatalog();
  } else {
    const start = snapshot(base);
    const end = snapshot(head);
    const paths = git('diff', '--no-renames', '--name-only', '-z', start.sha, end.sha, '--').split('\0');
    if (start.plugins.length && paths.includes('pnpm-lock.yaml')) {
      paths.push(...lockChanges(git('show', start.sha + ':pnpm-lock.yaml'), git('show', end.sha + ':pnpm-lock.yaml')));
    }
    selected = changedPlugins(start.plugins, end.plugins, paths);
  }
  console.log(JSON.stringify(selected.map(({ id, version, name, kind, tag }) => ({ id, version, name, kind, tag }))));
}
