import { build, context } from 'esbuild';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const args = new Set(process.argv.slice(2));
const production = args.has('--production');
const watch = args.has('--watch');
const common = { bundle: true, minify: production, sourcemap: production ? false : 'inline', logLevel: 'warning', target: 'es2022', legalComments: 'none' };

if (args.has('--tests')) {
  await build({
    ...common,
    entryPoints: readdirSync('test').filter((f) => f.endsWith('.test.ts')).map((f) => `test/${f}`),
    outdir: 'test/out',
    outExtension: { '.js': '.mjs' },
    format: 'esm',
    platform: 'node',
  });
  process.exit(0);
}

/** Bundles the worker and hands it to the webview as text, because a webview may only start workers from blobs. */
const inlineWorker = {
  name: 'inline-worker',
  setup(b) {
    b.onResolve({ filter: /^virtual:worker$/ }, () => ({ path: resolve('src/worker/entry.ts'), namespace: 'worker' }));
    b.onLoad({ filter: /.*/, namespace: 'worker' }, async ({ path }) => {
      const out = await build({ ...common, entryPoints: [path], format: 'iife', write: false, metafile: true, sourcemap: false });
      return { contents: out.outputFiles[0].text, loader: 'text', watchFiles: Object.keys(out.metafile.inputs).map((f) => resolve(f)) };
    });
  },
};

mkdirSync('dist', { recursive: true });
// One host bundle serves desktop (Node) and vscode.dev (web worker): it only uses the vscode API.
const host = { ...common, entryPoints: ['src/extension.ts'], outfile: 'dist/extension.js', format: 'cjs', external: ['vscode'], platform: 'browser' };
const webview = { ...common, entryPoints: { viewer: 'src/webview/main.ts' }, outdir: 'dist', format: 'iife', plugins: [inlineWorker] };
if (watch) for (const o of [host, webview]) await (await context(o)).watch();
else await Promise.all([build(host), build(webview)]);

// The bundles contain these libraries, and their licenses ask for the notice to travel along.
const notices = ['three', 'fflate'].map((name) => {
  const { version } = JSON.parse(readFileSync(`node_modules/${name}/package.json`, 'utf8'));
  return `${name} ${version}\n\n${readFileSync(`node_modules/${name}/LICENSE`, 'utf8').trim()}\n`;
});
writeFileSync('dist/THIRD_PARTY_NOTICES.txt', `This extension contains the following libraries.\n\n${notices.join(`\n${'-'.repeat(72)}\n\n`)}`);

if (production) {
  const { publisher, repository } = JSON.parse(readFileSync('package.json', 'utf8'));
  if (publisher === 'easy-3d-viewers') console.warn('Before publishing: set "publisher" in package.json to your own publisher ID.');
  if (repository.url.includes('/OWNER/')) console.warn('Before publishing: replace OWNER in the package.json links with your GitHub name.');
  if (/^Copyright \(c\) \d+\s*$/m.test(readFileSync('LICENSE', 'utf8'))) console.warn('Before publishing: add your name to the copyright line in LICENSE.');
}
