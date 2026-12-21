// The static app installs, opens offline and updates: builds the site, serves it
// under /quanta/ like GitHub Pages and drives it with Playwright.
//   node tests/pwa-test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const site = join(root, "dist", "site");
const app = join(site, "app");

const build = (id) => execFileSync(process.execPath, [join(root, "scripts", "build-site.mjs")], {
  cwd: root,
  env: { ...process.env, QUANTA_BUILD_ID: id ?? "" },
  stdio: ["ignore", "ignore", "inherit"],
});
const precache = () => JSON.parse(readFileSync(join(app, "sw-manifest.json"), "utf8"));

// ------------------------------------------------------ manifest and precache

build();
const manifest = JSON.parse(readFileSync(join(app, "manifest.webmanifest"), "utf8"));
for (const field of ["name", "short_name", "start_url", "scope", "display", "theme_color", "background_color", "icons"]) {
  assert.ok(manifest[field]?.length, `the manifest has ${field}`);
}
assert.equal(manifest.start_url, "./", "start_url works under a sub-path");
assert.equal(manifest.scope, "./", "scope works under a sub-path");
const tokens = readFileSync(join(root, "client", "styles", "tokens.css"), "utf8");
for (const color of [manifest.theme_color, manifest.background_color]) assert.ok(tokens.includes(color), `${color} is a token`);
for (const icon of manifest.icons) {
  const bytes = readFileSync(join(app, icon.src));
  if (icon.type === "image/svg+xml") { assert.equal(icon.sizes, "any"); continue; }
  assert.equal(bytes.subarray(1, 4).toString(), "PNG", `${icon.src} is a PNG`);
  assert.equal(`${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)}`, icon.sizes, `${icon.src} has its declared size`);
}
for (const size of ["192x192", "512x512"]) assert.ok(manifest.icons.some((i) => i.sizes === size && !i.purpose), `a ${size} icon`);
assert.ok(manifest.icons.some((i) => i.purpose === "maskable"), "a maskable icon");

const first = precache();
for (const file of first.files) assert.ok(existsSync(join(app, file)), `precached ${file} exists`);
for (const file of ["./", "src/main.js", "src/pwa.js", "styles/tokens.css", "demo/boards.json", "../shared/pen-path.js", "vendor/pdfjs/pdf.worker.min.mjs", "vendor/katex/katex.min.js"]) {
  assert.ok(first.files.includes(file), `${file} is precached`);
}
assert.ok(!first.files.some((f) => f === "sw.js" || /\.ttf$|diagnostics/.test(f)), "nothing unneeded is precached");
assert.ok(readFileSync(join(app, "sw.js"), "utf8").includes(`const BUILD = "${first.version}"`), "sw.js is stamped");
build();
assert.equal(precache().version, first.version, "the same files give the same version");
console.log(`PASS: manifest, ${manifest.icons.length} icons, ${first.files.length} precached files`);

// ------------------------------------------------------------------- browser

function resolvePlaywright() {
  const dirs = [join(root, "node_modules")];
  const npx = join(homedir(), ".npm", "_npx");
  if (existsSync(npx)) dirs.push(...readdirSync(npx).map((entry) => join(npx, entry, "node_modules")));
  dirs.push("/home/t3dev/.hermes/mcp-packages/node_modules");
  for (const dir of dirs) {
    for (const name of ["playwright", "playwright-core"]) {
      const path = join(dir, name);
      if (!existsSync(join(path, "package.json"))) continue;
      try {
        const mod = createRequire(join(path, "package.json"))(path);
        if (mod?.chromium) return mod.chromium;
      } catch { /* try the next one */ }
    }
  }
  return null;
}

function chromiumExecutable(chromium) {
  const cache = join(homedir(), ".cache", "ms-playwright");
  const paths = [];
  try { paths.push(chromium.executablePath()); } catch { /* not downloaded */ }
  // A build from another Playwright version still runs these tests.
  if (existsSync(cache)) {
    for (const entry of readdirSync(cache).filter((name) => /^chromium-\d+$/.test(name)).sort().reverse()) {
      paths.push(join(cache, entry, "chrome-linux64", "chrome"), join(cache, entry, "chrome-linux", "chrome"));
    }
  }
  paths.push("/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser");
  return paths.find((path) => path && existsSync(path)) ?? null;
}

const chromium = resolvePlaywright();
const executablePath = chromium && chromiumExecutable(chromium);
if (!executablePath) {
  console.log("SKIP: Playwright or Chromium not found; offline and update behaviour NOT TESTED");
  process.exit(0);
}

const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json", ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2",
};
// /quanta/ is the built site; /node/ is client/ unbuilt, as the Node server serves it.
async function handle(req, res) {
  const { pathname } = new URL(req.url, "http://localhost");
  if (pathname === "/node/blank.html") return res.writeHead(200, { "content-type": TYPES[".html"] }).end("<!doctype html><title>Node edition</title>");
  const [base, folder] = pathname.startsWith("/quanta/") ? ["/quanta/", site] : ["/node/", join(root, "client")];
  let file = normalize(join(folder, decodeURIComponent(pathname.slice(base.length))));
  if (file.endsWith(sep)) file += "index.html";
  try {
    if (!pathname.startsWith(base) || !file.startsWith(folder)) throw new Error("outside");
    const body = await readFile(file);
    // Like GitHub Pages: the HTTP cache may keep files for ten minutes.
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": "max-age=600" }).end(body);
  } catch {
    res.writeHead(404).end("Not found");
  }
}
const listen = (server, port = 0) => new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(server.address().port)));
const server = createServer(handle);
const port = await listen(server);
const stopServer = () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
// A second origin, standing in for fonts, CDNs and the relay.
const other = createServer((req, res) => res.writeHead(200, { "access-control-allow-origin": "*" }).end("elsewhere"));
const elsewhere = `http://127.0.0.1:${await listen(other)}/asset.js`;

const origin = `http://127.0.0.1:${port}`;
const home = `${origin}/quanta/app/`;
const browser = await chromium.launch({ executablePath, headless: true, args: ["--disable-dev-shm-usage"] });
const errors = [];

async function newContext() {
  const context = await browser.newContext();
  await context.route(/^https?:\/\/(?!127\.0\.0\.1)/, (route) => route.abort());
  // index.html and main.js do not register yet, so the test does.
  await context.addInitScript(() => {
    if (!location.pathname.startsWith("/quanta/")) return;
    localStorage.setItem("quanta:identity:named", "true");
    window.__updates = 0;
    addEventListener("DOMContentLoaded", async () => {
      const pwa = await import(new URL("src/pwa.js", document.baseURI).href);
      window.__applyUpdate = pwa.applyUpdate;
      window.__registration = await pwa.registerApp({ onUpdate: () => window.__updates++ });
      window.__doc = await import(new URL("src/doc.js", document.baseURI).href);
    });
  });
  return context;
}

/** Wait until the app has a board open and the worker controls the page. */
const booted = (page) => page.waitForFunction(() => window.__doc?.state.board && !document.body.classList.contains("booting")
  && window.__registration?.active?.state === "activated" && navigator.serviceWorker.controller, null, { timeout: 30000 });
const cacheNames = (page) => page.evaluate(() => caches.keys());
const cacheFor = (version) => `quanta-app ${home} ${version}`;
const text = (page, path) => page.evaluate((url) => fetch(url).then((r) => r.text()), path);
const notes = (page) => page.evaluate(() => Object.values(window.__doc.state.board.objects)
  .map((o) => o.text).filter((t) => t.startsWith("pwa-test")));
const addNote = (page, label) => page.evaluate(async (value) => {
  window.__doc.addObject({ type: "note", x: 0, y: 0, text: value });
  await window.__doc.flushSave();
}, label);
const goOffline = async (context) => {
  await context.setOffline(true);
  // The server stops too: setOffline need not reach the service worker.
  await stopServer();
};
const goOnline = async (context) => {
  await listen(server, port);
  await context.setOffline(false);
};

try {
  const context = await newContext();
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(home);
  await booted(page);
  assert.deepEqual(await cacheNames(page), [cacheFor(first.version)]);
  assert.equal(await page.evaluate(() => window.__updates), 0, "a first install is not an update");

  // Chrome reads the manifest without complaint once it is linked.
  await page.evaluate(() => document.head.append(Object.assign(document.createElement("link"), { rel: "manifest", href: "manifest.webmanifest" })));
  const cdp = await context.newCDPSession(page);
  const parsed = await cdp.send("Page.getAppManifest");
  assert.equal(parsed.url, `${home}manifest.webmanifest`);
  assert.deepEqual(parsed.errors, []);

  // Neither other origins nor unlisted requests are ever stored.
  assert.equal(await text(page, elsewhere), "elsewhere");
  await text(page, "health?relay=1");
  const keys = await page.evaluate(async (name) => (await (await caches.open(name)).keys()).map((r) => r.url), cacheFor(first.version));
  assert.equal(keys.length, first.files.length);
  assert.ok(keys.every((url) => url.startsWith(`${origin}/quanta/`)), "only this site is cached");

  await addNote(page, "pwa-test online");
  const boardId = await page.evaluate(() => new URL(location.href).searchParams.get("board"));

  // Offline: the shell, the boards and the lazy parts all still load.
  await goOffline(context);
  await page.reload();
  await booted(page);
  assert.deepEqual(await notes(page), ["pwa-test online"]);
  await addNote(page, "pwa-test offline");
  await page.goto(`${home}index.html?board=${boardId}`);
  await booted(page);
  assert.deepEqual((await notes(page)).sort(), ["pwa-test offline", "pwa-test online"]);
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector(".toast")).position), "fixed", "stylesheets apply");
  const lazy = await page.evaluate(async () => {
    const load = async (path) => (await fetch(path)).status;
    const worker = new Worker(new URL("src/js-worker.js", document.baseURI), { type: "module" });
    const ran = await new Promise((resolve, reject) => {
      worker.onmessage = (event) => resolve(event.data.value);
      worker.onerror = () => reject(new Error("the code worker did not load"));
      worker.postMessage({ id: 1, code: "6 * 7" });
    });
    worker.terminate();
    const pdfjs = await import(new URL("vendor/pdfjs/pdf.min.mjs?v=4.10.38", document.baseURI).href);
    return {
      ran,
      pdf: typeof pdfjs.getDocument,
      statuses: await Promise.all([
        "vendor/katex/katex.min.js?v=0.19.1", "vendor/katex/katex.min.css?v=0.19.1",
        "vendor/katex/fonts/KaTeX_Main-Regular.woff2", "vendor/pdfjs/pdf.worker.min.mjs?v=4.10.38",
        "demo/ramp-mu.png", "../shared/harness.py",
      ].map(load)),
    };
  });
  assert.deepEqual(lazy, { ran: "42", pdf: "function", statuses: [200, 200, 200, 200, 200, 200] });
  await assert.rejects(text(page, elsewhere), "other origins need the network");
  console.log("PASS: reload offline under /quanta/app/ with boards, code worker, KaTeX and PDF.js");

  // A new build waits until applied, and the old one keeps serving its files.
  await goOnline(context);
  build("next");
  const next = precache();
  assert.notEqual(next.version, first.version);
  writeFileSync(join(app, "styles", "tokens.css"), "/* second build */\n", { flag: "a" });
  await page.reload();
  await booted(page);
  await page.waitForFunction(() => window.__updates === 1);
  assert.ok(await page.evaluate(() => Boolean(window.__registration.waiting)));
  assert.deepEqual((await cacheNames(page)).sort(), [cacheFor(first.version), cacheFor(next.version)].sort());
  assert.ok(!(await text(page, "styles/tokens.css")).includes("second build"), "cache first until applied");
  const tab = await context.newPage();
  await tab.goto(home);
  await booted(tab);
  await tab.waitForFunction(() => window.__updates === 1);

  await Promise.all([page.waitForEvent("load"), page.evaluate(() => window.__applyUpdate())]);
  await booted(page);
  assert.deepEqual(await cacheNames(page), [cacheFor(next.version)], "old caches are removed");
  assert.ok((await text(page, "styles/tokens.css")).includes("second build"), "the new version serves");
  assert.equal(await page.evaluate(() => window.__updates), 0);
  assert.equal(await page.evaluate(() => window.__registration.waiting), null);
  await tab.waitForFunction(() => window.__updates === 2);
  await Promise.all([tab.waitForEvent("load"), tab.evaluate(() => window.__applyUpdate())]);
  await tab.close();
  assert.deepEqual((await notes(page)).sort(), ["pwa-test offline", "pwa-test online"], "boards survive an update");
  console.log("PASS: onUpdate fires, applyUpdate activates the new version, other tabs are told");

  // A newer index.html than the worker's brings its own files with it.
  const html = readFileSync(join(app, "index.html"), "utf8");
  writeFileSync(join(app, "index.html"), html.replace("<head>", '<head><meta name="newer-page" />'));
  writeFileSync(join(app, "styles", "tokens.css"), "/* third build */\n", { flag: "a" });
  await page.reload();
  await booted(page);
  assert.equal(await page.locator("meta[name=newer-page]").count(), 1, "index.html is network first");
  assert.ok((await text(page, "styles/tokens.css")).includes("third build"), "no new page with old files");
  await goOffline(context);
  await page.reload();
  await booted(page);
  assert.equal(await page.locator("meta[name=newer-page]").count(), 0, "offline uses the kept page");
  assert.ok(!(await text(page, "styles/tokens.css")).includes("third build"), "and the files kept with it");
  await goOnline(context);
  await context.close();
  console.log("PASS: network-first page never mixes builds");

  // The Node server edition: nothing registers, and the unbuilt worker is inert.
  const node = await newContext();
  const plain = await node.newPage();
  await plain.goto(`${origin}/node/blank.html`);
  const inert = await plain.evaluate(async () => {
    const { registerApp } = await import("/node/src/pwa.js");
    const skipped = (await registerApp()) === null && (await navigator.serviceWorker.getRegistrations()).length === 0;
    await navigator.serviceWorker.register("sw.js");
    await navigator.serviceWorker.ready;
    return { skipped, caches: await caches.keys() };
  });
  assert.deepEqual(inert, { skipped: true, caches: [] });
  await goOffline(node);
  await assert.rejects(plain.reload(), "the unbuilt worker serves nothing");
  await goOnline(node);
  await node.close();
  console.log("PASS: inert in the Node server edition");
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  if (server.listening) await stopServer();
  other.close();
  build(); // leave dist/site as a normal build
}
