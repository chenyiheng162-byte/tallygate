// Bundles the page into dist/. The recorded runs go in as data, so the page needs no server.
import { build } from 'esbuild';
import { cp, mkdir, readFile, rm } from 'node:fs/promises';

const run = (name) => readFile(`evidence/${name}`, 'utf8').then(JSON.parse, (e) => (e.code === 'ENOENT' ? null : Promise.reject(e)));
await rm('dist', { recursive: true, force: true });
await mkdir('dist');
await build({
  entryPoints: ['web/app.js'], bundle: true, minify: true, format: 'esm', target: 'es2022', outfile: 'dist/app.js', legalComments: 'linked',
  define: { FORK_RUN: JSON.stringify(await run('fork-run.json')), REAL_PROOF_RUN: JSON.stringify(await run('real-proof/run.json')) },
});
for (const f of ['index.html', 'style.css', 'pitch.mp4']) await cp(`web/${f}`, `dist/${f}`);
