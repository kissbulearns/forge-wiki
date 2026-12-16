import * as esbuild from 'esbuild';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readdirSync } from 'node:fs';

// One bundle for the server (Node, CommonJS, no node_modules needed at run time) and one for the browser.
const test = process.argv.includes('--test');
const common = { bundle: true, logLevel: 'warning', sourcemap: true, loader: { '.sql': 'text', '.md': 'text' } };

if (test) {
  await esbuild.build({
    ...common,
    entryPoints: readdirSync('test').filter((f) => f.endsWith('.test.ts')).map((f) => `test/${f}`),
    outdir: 'dist-test',
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    sourcemap: 'inline',
    outExtension: { '.js': '.cjs' },
  });
  // Run the built tests here (explicit file list: works the same on Windows, no shell globbing needed).
  const files = readdirSync('dist-test').filter((f) => f.endsWith('.test.cjs')).map((f) => `dist-test/${f}`);
  const r = spawnSync(process.execPath, ['--test', '--test-concurrency=1', ...files], { stdio: 'inherit' });
  process.exit(r.status ?? 1);
} else {
  await Promise.all([
    esbuild.build({ ...common, entryPoints: ['src/server/main.ts'], outfile: 'dist/forgewiki.cjs', platform: 'node', format: 'cjs', target: 'node20' }),
    esbuild.build({ ...common, entryPoints: ['src/web/main.ts'], outfile: 'dist/web/app.js', platform: 'browser', format: 'iife', target: 'es2020', minify: true }),
    esbuild.build({ ...common, entryPoints: ['src/web/style.css'], outfile: 'dist/web/app.css', minify: true, sourcemap: false }),
  ]);
  mkdirSync('dist/web', { recursive: true });
  copyFileSync('src/web/index.html', 'dist/web/index.html');
}
