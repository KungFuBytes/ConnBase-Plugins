import { buildSync } from 'esbuild';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function buildTool(dir, source, manifest) {
  if (existsSync(join(source, 'index.mjs'))) {
    copyFileSync(join(source, 'index.mjs'), join(dir, 'index.mjs'));
  } else {
    buildSync({
      entryPoints: [join(source, 'index.ts')], bundle: true, format: 'esm',
      platform: 'neutral', target: 'es2022', charset: 'utf8', outfile: join(dir, 'index.mjs'),
    });
  }
  if (!manifest.extension.ui) return;
  if (existsSync(join(source, 'panel.html'))) {
    copyFileSync(join(source, 'panel.html'), join(dir, 'panel.html'));
    return;
  }
  const panel = readFileSync(new URL('./panel.html', import.meta.url), 'utf8');
  const labels = JSON.parse(readFileSync(join(source, 'panel.json'), 'utf8'));
  const fields = {name:manifest.name, description:manifest.description, ...labels};
  writeFileSync(join(dir, 'panel.html'), panel.replace(/\{\{(\w+)\}\}/g, (_, key) => fields[key]));
}
