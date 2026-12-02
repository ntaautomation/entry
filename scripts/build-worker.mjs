import { build } from 'esbuild';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
await fs.mkdir(path.join(root, 'dist/worker'), { recursive: true });
await fs.cp(path.join(root, 'public'), path.join(root, 'dist/assets'), { recursive: true });
await fs.cp(path.join(root, 'docs/manual'), path.join(root, 'dist/assets/manual'), { recursive: true });
await build({
  entryPoints: [path.join(root, 'worker/index.js')],
  outfile: path.join(root, 'dist/worker/index.js'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  conditions: ['browser'],
  banner: { js: "import { createRequire as entryCreateRequire } from 'node:module'; const require = entryCreateRequire(import.meta.url);" },
  mainFields: ['browser', 'module', 'main'],
  external: ['node:*', 'cloudflare:*', '*.wasm'],
  alias: {
    'node:sqlite': path.join(root, 'worker/sqlite.js'),
    'node:fs': path.join(root, 'worker/filesystem.js'),
  },
  plugins: [{
    name: 'worker-ocr',
    setup(builder) {
      builder.onResolve({ filter: /\/ocr\.js$/ }, () => ({ path: path.join(root, 'worker/ocr.js') }));
      builder.onLoad({ filter: /sql-wasm-browser\.js$/ }, async ({ path: filename }) => ({
        contents: (await fs.readFile(filename, 'utf8')).replaceAll('self.location.href', "(globalThis.location?.href || 'file:///sql-wasm.js')"),
        loader: 'js',
      }));
    },
  }],
});
// Wrangler includes the precompiled module; Workers never compiles WASM at runtime.
await fs.copyFile(path.join(root, 'node_modules/sql.js/dist/sql-wasm.wasm'), path.join(root, 'dist/worker/sql-wasm.wasm'));
const output = path.join(root, 'dist/worker/index.js');
const text = await fs.readFile(output, 'utf8');
await fs.writeFile(output, text.replaceAll('"sql.js/dist/sql-wasm.wasm"', '"./sql-wasm.wasm"'));
