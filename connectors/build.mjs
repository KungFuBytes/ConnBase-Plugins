import { build } from 'esbuild';
import { isBuiltin } from 'node:module';
import { join } from 'node:path';

// Vendor packages probe these optional native accelerators / auth providers with
// try-require. Preserve their "not installed" path without probing the host.
const optionalPeers = new Set([
  'cpu-features', './crypto/build/Release/sshcrypto.node', 'pg-native',
  'snappy', 'snappyjs', 'kerberos', '@mongodb-js/zstd', '@aws-sdk/credential-providers',
  'gcp-metadata', 'socks', 'mongodb-client-encryption',
]);
const portable = {
  name: 'portable-dependencies',
  setup(builder) {
    builder.onResolve({ filter: /.*/ }, ({ path }) => {
      if (optionalPeers.has(path)) return { path, namespace: 'optional' };
    });
    builder.onLoad({ filter: /.*/, namespace: 'optional' }, ({ path }) => ({
      contents: 'throw Object.assign(new Error(' + JSON.stringify('Optional driver dependency not installed: ' + path)
        + '), {code:"MODULE_NOT_FOUND"});',
    }));
  },
};

/** Produce a single CommonJS entry. Nothing can be installed at driver load time. */
export async function bundleDriver(directory) {
  const result = await build({
    entryPoints: [join(directory, 'index.ts')],
    write: false, bundle: true, metafile: true,
    format: 'cjs', platform: 'node', target: 'node22',
    loader: { '.wasm': 'dataurl' },
    minifyWhitespace: true, legalComments: 'inline',
    plugins: [portable],
  });
  for (const output of Object.values(result.metafile.outputs)) {
    for (const item of output.imports) {
      if (!isBuiltin(item.path)) throw new Error('Unbundled driver dependency: ' + item.path);
    }
  }
  return Buffer.from(result.outputFiles[0].contents);
}
