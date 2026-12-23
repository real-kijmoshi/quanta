// Assemble the static website with the same pen geometry used by the board,
// plus the real app at app/ running as an in-browser demo (no server).
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sampleSignature } from "../client/src/sample-signature.js";
import { demoBoards } from './demo-boards.mjs';

const root = new URL('../', import.meta.url);
const output = new URL('dist/site/', root);
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
await cp(new URL('../../website/', root), output, { recursive: true });
for (const ext of ['sh', 'ps1']) {
  await cp(new URL(`../../deployment/install/beta.${ext}`, root), new URL(`install.${ext}`, output));
}
// The app resolves ../../shared from app/src, which lands on the site's shared/.
await cp(new URL('shared/', root), new URL('shared/', output), { recursive: true });

const app = new URL('app/', output);
// QUANTA_DIAGNOSTICS=1 keeps the measuring pages, which need the shared modules too.
await cp(new URL('client/', root), app, { recursive: true, filter: (src) => process.env.QUANTA_DIAGNOSTICS === '1' || !src.includes('/diagnostics') });
// Copy only the common modules used by both clients. Edition-specific files stay local.
const common = [
  "client/favicon.svg",
  "client/src/account.js",
  "client/src/core.js",
  "client/src/dialog.js",
  "client/src/grid.js",
  "client/src/highlight.js",
  "client/src/icons.js",
  "client/src/ink-bar.js",
  "client/src/js-worker.js",
  "client/src/math.js",
  "client/src/mobile.js",
  "client/src/native-cursor.js",
  "client/src/plot.js",
  "client/src/present.js",
  "client/src/rich.js",
  "client/src/stroke.js",
  "client/src/switcher.js",
  "client/src/theme.js",
  "client/src/toolbar.js",
  "client/src/tray.js",
  "client/src/view.js",
  "client/styles/canvas.css",
  "client/styles/chrome.css",
  "client/styles/mobile.css",
  "client/styles/paper.css",
  "client/styles/share.css",
  "client/styles/styles.css",
  "client/styles/tokens.css",
  "client/styles/tray.css",
  "shared/content-search.js",
  "shared/harness.py",
  "shared/pen-path.js",
  "shared/result-series.js",
];
for (const path of common) {
  // A second copy here would be overwritten below, so an edit to it would never ship.
  if (existsSync(new URL(path, root))) throw new Error(`apps/web/${path} duplicates packages/${path}; edit the shared one`);
  const target = path.replace(/^client\//, 'app/');
  await cp(new URL('../../packages/' + path, root), new URL(target, output));
}
// Only the libraries the demo needs; handwriting recognition models stay out.
const vendor = {
  'katex/': 'node_modules/katex/dist/',
  'pdfjs/pdf.min.mjs': 'node_modules/pdfjs-dist/build/pdf.min.mjs',
  'pdfjs/pdf.worker.min.mjs': 'node_modules/pdfjs-dist/build/pdf.worker.min.mjs',
};
for (const [to, from] of Object.entries(vendor)) {
  await cp(new URL('../../' + from, root), new URL(`vendor/${to}`, app), { recursive: true });
}
const html = await readFile(new URL('index.html', app), 'utf8');
await writeFile(new URL('index.html', app), html.replace('<head>', '<head>\n  <link rel="manifest" href="manifest.webmanifest" /><meta name="quanta-demo" content="1" />\n  <meta name="robots" content="noindex" />'));
await mkdir(new URL('demo/', app), { recursive: true });
// Recognize old samples without shipping their contents or creating boards.
const boards = await Promise.all(demoBoards().map(async board => ({
  id: board.id, name: board.name, signature: await sampleSignature(board),
})));
await writeFile(new URL('demo/signatures.json', app), JSON.stringify({ boards }));
// Figures produced by the demo's code cards (npm run demo:bake).
await cp(new URL('../../scripts/demo-assets/', root), new URL('demo/', app), { recursive: true });
if (process.env.QUANTA_P2P_TEST === '1') {
  await appendFile(new URL('src/p2p-session.js', app), await readFile(new URL('tests/p2p/hooks.js', root)));
}
// The service worker's precache (client/sw.js): what the app may need offline.
const precache = [];
for (const dir of ['', '../shared/']) {
  const base = fileURLToPath(new URL(dir || './', app));
  for (const entry of await readdir(base, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) precache.push(dir + relative(base, join(entry.parentPath, entry.name)).replaceAll('\\', '/'));
  }
}
// Of KaTeX, only what rich.js loads; browsers with service workers use woff2.
const offline = precache.filter((file) => file !== 'sw.js'
  && !/^vendor\/katex\/(?!katex\.min\.(js|css)$|fonts\/.*\.woff2$)/.test(file)).sort();
// The version changes with any precached file or the worker itself, which is
// how browsers notice an update. QUANTA_BUILD_ID forces a new one.
const worker = await readFile(new URL('sw.js', app), 'utf8');
const hash = createHash('sha256').update(process.env.QUANTA_BUILD_ID ?? '').update(worker);
for (const file of offline) hash.update(file).update(await readFile(new URL(file, app)));
const version = hash.digest('hex').slice(0, 16);
await writeFile(new URL('sw.js', app), worker.replace('__QUANTA_BUILD__', version));
// index.html is precached as the folder URL: some hosts redirect /index.html.
await writeFile(new URL('sw-manifest.json', app), JSON.stringify({ version, files: offline.map((file) => (file === 'index.html' ? './' : file)) }));
console.log('Website built in dist/site (demo app in dist/site/app)');
