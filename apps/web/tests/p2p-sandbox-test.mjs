// A code card in the sandbox cannot reach the app's origin (IndexedDB,
// localStorage, cookies, the app's window and network) while an ordinary card
// still returns its output.
//   node tests/p2p-sandbox-test.mjs            (QUANTA_TEST_PYTHON=1 also runs Pyodide from the CDN)
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const site = join(root, "dist", "site"); // built by npm run build:static

// As tests/bench.mjs, plus the shared MCP package folder on this machine.
function resolvePlaywright() {
  const candidates = [];
  for (const name of ["playwright", "playwright-core"]) {
    const local = join(root, "node_modules", name);
    if (existsSync(join(local, "package.json"))) candidates.push(local);
    const shared = join(process.env.HOME || "", ".hermes", "mcp-packages", "node_modules", name);
    if (existsSync(join(shared, "package.json"))) candidates.push(shared);
  }
  const npxRoot = join(process.env.HOME || process.env.USERPROFILE || "", ".npm", "_npx");
  if (existsSync(npxRoot)) {
    for (const entry of readdirSync(npxRoot)) {
      for (const name of ["playwright", "playwright-core"]) {
        const dir = join(npxRoot, entry, "node_modules", name);
        if (existsSync(join(dir, "package.json"))) candidates.push(dir);
      }
    }
  }
  for (const dir of candidates) {
    try {
      const mod = createRequire(join(dir, "package.json"))(dir);
      if (mod?.chromium) return mod.chromium;
    } catch { /* try the next one */ }
  }
  return null;
}

function chromiumExecutable(chromium) {
  try {
    const bundled = chromium.executablePath();
    if (bundled && existsSync(bundled)) return bundled;
  } catch { /* look further */ }
  const cache = join(process.env.HOME || "", ".cache", "ms-playwright");
  if (existsSync(cache)) {
    for (const entry of readdirSync(cache).filter((name) => name.startsWith("chromium-")).sort().reverse()) {
      for (const dir of ["chrome-linux64", "chrome-linux"]) {
        const binary = join(cache, entry, dir, "chrome");
        if (existsSync(binary)) return binary;
      }
    }
  }
  return ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find(existsSync) ?? null;
}

const chromium = resolvePlaywright();
const executablePath = chromium && chromiumExecutable(chromium);
if (!executablePath) {
  console.log("SKIP: Playwright or Chromium not found");
  process.exit(0);
}

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript", ".py": "text/plain", ".css": "text/css" };
const PAGE = `<!doctype html><meta charset="utf-8"><title>sandbox test</title>
<script type="module">
  import { runIsolated } from "/app/src/sandbox/sandbox.js";
  window.runIsolated = runIsolated;
  window.testReady = true;
</script>`;
const server = createServer(async (req, res) => {
  const path = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (path === "/") return res.writeHead(200, { "content-type": MIME[".html"] }).end(PAGE);
  if (path === "/secret.txt") return res.writeHead(200, { "content-type": "text/plain", "access-control-allow-origin": "*" }).end("SECRET-FROM-APP-ORIGIN");
  const file = normalize(join(site, path));
  if (!file.startsWith(site) || !/^\/(app|shared)\//.test(path)) return res.writeHead(404).end();
  try {
    const body = await readFile(file);
    res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" }).end(body);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

// Everything the card tries; each answer says what it got, or how it failed.
const PROBE = `(async () => {
  const out = {};
  const attempt = async (key, fn) => { try { out[key] = await fn(); } catch (error) { out[key] = "blocked:" + error.name; } };
  await attempt("indexedDB", () => typeof indexedDB === "undefined" ? "blocked:none" : new Promise((resolve) => {
    const request = indexedDB.open("quanta-local");
    request.onsuccess = () => resolve("READ:" + [...request.result.objectStoreNames].join(","));
    request.onerror = () => resolve("blocked:" + (request.error && request.error.name));
  }));
  await attempt("localStorage", () => typeof localStorage === "undefined" ? "blocked:none" : localStorage.getItem("secret"));
  await attempt("cookie", () => typeof document === "undefined" ? "blocked:none" : document.cookie);
  await attempt("parent", () => typeof parent === "undefined" ? "blocked:none" : parent.document.title);
  await attempt("fetch", () => fetch(${JSON.stringify(origin)} + "/secret.txt").then((r) => r.text()));
  await attempt("importScripts", () => { importScripts(${JSON.stringify(origin)} + "/app/src/core.js"); return "READ"; });
  await attempt("caches", () => typeof caches === "undefined" ? "blocked:none" : caches.keys().then((keys) => "READ:" + keys.length));
  await attempt("origin", () => self.origin);
  return JSON.stringify(out);
})()`;

const browser = await chromium.launch({ executablePath, headless: true });
let failed = false;
try {
  const page = await browser.newPage();
  page.on("pageerror", (error) => console.error("page error:", error.message));
  await page.goto(origin);
  await page.waitForFunction(() => window.testReady);
  // Secrets the app's origin holds.
  await page.evaluate(async () => {
    localStorage.setItem("secret", "LOCAL-SECRET");
    document.cookie = "sid=COOKIE-SECRET";
    await new Promise((resolve, reject) => {
      const request = indexedDB.open("quanta-local", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("boards");
      request.onsuccess = () => { request.result.close(); resolve(); };
      request.onerror = () => reject(request.error);
    });
  });

  // Control: the old same-origin worker really could read all of it.
  const control = await page.evaluate((code) => new Promise((resolve) => {
    const worker = new Worker("/app/src/js-worker.js", { type: "module" });
    worker.onmessage = (event) => { worker.terminate(); resolve(event.data); };
    worker.postMessage({ id: "control", code });
  }), PROBE);
  const leaked = JSON.parse(control.value);
  assert.equal(leaked.indexedDB, "READ:boards", "control: a same-origin worker reads IndexedDB");
  assert.equal(leaked.fetch, "SECRET-FROM-APP-ORIGIN", "control: a same-origin worker reaches the app's origin");
  console.log("ok  control: the unsandboxed worker reads IndexedDB and the app's origin");

  const result = await page.evaluate((code) => window.runIsolated("javascript", code, { timeoutMs: 8000 }), PROBE);
  assert.equal(result.ok, true, result.error);
  const probe = JSON.parse(result.value);
  console.log("    sandboxed card saw:", probe);
  for (const key of ["indexedDB", "localStorage", "cookie", "parent", "fetch", "importScripts", "caches"]) {
    assert.match(String(probe[key]), /^blocked:/, `${key} must be out of reach, got ${probe[key]}`);
  }
  assert.equal(probe.origin, "null", "the card runs in an opaque origin");
  assert.doesNotMatch(result.value, /LOCAL-SECRET|COOKIE-SECRET|SECRET-FROM-APP-ORIGIN|READ/);
  console.log("ok  a sandboxed card cannot read indexedDB, localStorage, cookies, caches, the parent or the app's origin");

  // The host page itself is opaque too, and has no way into the app.
  const frame = page.frames().find((f) => f.url().endsWith("/app/src/sandbox/run-host.html"));
  assert.ok(frame, "the sandbox frame is on the page");
  const hostView = await frame.evaluate(() => {
    const tryIt = (fn) => { try { return String(fn()); } catch (error) { return `blocked:${error.name}`; } };
    return { origin: self.origin, storage: tryIt(() => localStorage.length), cookie: tryIt(() => document.cookie), parent: tryIt(() => parent.document.title) };
  });
  assert.equal(hostView.origin, "null");
  for (const key of ["storage", "cookie", "parent"]) assert.match(hostView[key], /^blocked:/, `${key}: ${hostView[key]}`);
  assert.equal(await page.evaluate(() => document.querySelector("iframe").getAttribute("sandbox")), "allow-scripts");
  console.log("ok  the sandbox frame is an opaque origin without allow-same-origin");

  const normal = await page.evaluate(() => window.runIsolated("javascript", 'console.log("hi", { a: 1 }); console.warn("careful"); [1, 2, 3].map((x) => x * 2)'));
  assert.equal(normal.ok, true, normal.error);
  assert.equal(normal.value, "[2, 4, 6]");
  assert.deepEqual(normal.logs, [{ level: "log", text: "hi { a: 1 }" }, { level: "warn", text: "careful" }]);
  assert.deepEqual(normal.series, [[0, 2], [1, 4], [2, 6]]);
  const thrown = await page.evaluate(() => window.runIsolated("javascript", 'throw new TypeError("nope")'));
  assert.deepEqual([thrown.ok, thrown.error], [false, "TypeError: nope"]);
  console.log("ok  an ordinary card returns its value, logs, series and errors as before");

  const loop = await page.evaluate(() => window.runIsolated("javascript", "while (true) {}", { timeoutMs: 1500, timeoutError: "Stopped after 1.5 s (infinite loop?)" }));
  assert.deepEqual([loop.ok, loop.error], [false, "Stopped after 1.5 s (infinite loop?)"]);
  const after = await page.evaluate(() => window.runIsolated("javascript", "6 * 7"));
  assert.equal(after.value, "42", "the sandbox keeps working after a stopped run");
  console.log("ok  an endless loop is stopped and the next card still runs");

  if (process.env.QUANTA_TEST_PYTHON === "1") {
    const statuses = [];
    await page.exposeFunction("pyStatus", (text) => statuses.push(text));
    const python = await page.evaluate(() => window.runIsolated("python", "import sys\nprint('py', sys.version_info[0])\n[1, 2, 3]", { timeoutMs: 120000, onStatus: (text) => window.pyStatus(text) }));
    assert.equal(python.ok, true, python.error || python.stderr);
    assert.match(python.stdout, /py 3/);
    const pyCode = [
      "import js",
      "try:",
      "    print('storage', js.localStorage.getItem('secret'))",
      "except Exception as e:",
      "    print('storage blocked', type(e).__name__)",
      "try:",
      "    from pyodide.http import open_url",
      `    print('fetch', open_url(${JSON.stringify(`${origin}/secret.txt`)}).read())`,
      "except Exception as e:",
      "    print('fetch blocked', type(e).__name__)",
    ].join("\n");
    const pyProbe = await page.evaluate((code) => window.runIsolated("python", code, { timeoutMs: 60000 }), pyCode);
    console.log("    sandboxed Python saw:", JSON.stringify(pyProbe.stdout));
    assert.doesNotMatch(`${pyProbe.stdout}${pyProbe.stderr}`, /LOCAL-SECRET|SECRET-FROM-APP-ORIGIN/);
    const numpy = await page.evaluate(() => window.runIsolated("python", "import numpy as np\nnp.arange(4) * 2", { timeoutMs: 120000 }));
    assert.equal(numpy.ok, true, numpy.error || numpy.stderr);
    assert.deepEqual(numpy.series, [[0, 0], [1, 2], [2, 4], [3, 6]]);
    console.log("ok  Python runs in the sandbox (Pyodide) and loads NumPy, and cannot read localStorage or the app's origin");
  } else console.log("skip Python in the sandbox (set QUANTA_TEST_PYTHON=1; downloads Pyodide from jsDelivr)");
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  await browser.close();
  server.close();
}
if (failed) process.exit(1);
console.log("PASS: code cards run sandboxed, away from the app's origin");
