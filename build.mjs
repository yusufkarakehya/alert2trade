// dist/: main.cjs, preload.cjs and ui/. Electron runs this.
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { build } from 'esbuild';
import { build as vite } from 'vite';

rmSync('dist', { recursive: true, force: true });
const common = { bundle: true, platform: 'node', format: 'cjs', target: 'node22', external: ['electron', '@ngrok/ngrok'], logLevel: 'warning', legalComments: 'none' };
const { metafile } = await build({ ...common, entryPoints: ['src/main/main.ts'], outfile: 'dist/main.cjs', metafile: true });
await build({ ...common, entryPoints: ['src/main/preload.ts'], outfile: 'dist/preload.cjs' });
await vite({ configFile: 'vite.config.ts', logLevel: 'warn' });
if (existsSync('build/icon.png')) cpSync('build/icon.png', 'dist/icon.png');
for (const f of ['trayTemplate.png', 'trayTemplate@2x.png']) cpSync(`build/${f}`, `dist/${f}`);

// Distribute bundled library license texts with the app.
const packages = new Set(['react', 'react-dom', 'scheduler', 'lightweight-charts', 'fancy-canvas', '@ngrok/ngrok'].map((n) => `node_modules/${n}`));
for (const file of Object.keys(metafile.inputs)) {
  const dir = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(file)?.[1];
  if (dir) packages.add(dir);
}
const notices = [...packages].sort().map((dir) => {
  const { name, version, license, author } = JSON.parse(readFileSync(`${dir}/package.json`, 'utf8'));
  const texts = readdirSync(dir).filter((f) => /^(licen[sc]e|notice|copying)/i.test(f)).map((f) => readFileSync(`${dir}/${f}`, 'utf8').trim());
  return [`${name} ${version} (${license})`, ...(texts.length ? texts : [`By ${author?.name ?? author ?? name}. License text: https://spdx.org/licenses/${license}.html`])].join('\n\n');
});
writeFileSync('dist/THIRD-PARTY-LICENSES.txt', notices.join(`\n\n${'='.repeat(80)}\n\n`) + '\n');
