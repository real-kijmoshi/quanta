import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "../..");
const require = createRequire(import.meta.url);
export const syncFiles = ["p2p", "board-merge", "p2p-sync"];
export const timeoutMs = 180_000;

// Optionally exercise another committed client without merging or changing the checkout.
function clientSource() {
  const ref = process.env.QUANTA_CONTRACT_REF;
  if (!ref) {
    const built = path => join(root, "dist/site", path.replace(/^client\//, "app/"));
    return { has: path => existsSync(built(path)), read: path => readFileSync(built(path)) };
  }
  const git = (...args) => execFileSync("git", args, { cwd: root, timeout: 5000 });
  const files = new Map(), cache = new Map();
  for (const revision of ref.split(",")) {
    const sha = git("rev-parse", "--verify", "--end-of-options", revision + "^{commit}").toString().trim();
    const paths = git("ls-tree", "-r", "--name-only", sha, "--", "client/src", "shared");
    for (const path of paths.toString().split("\n")) {
      if (!files.has(path)) files.set(path, sha);
    }
    console.log("Browser sources from", sha);
  }
  return {
    has: path => files.has(path),
    read(path) {
      if (!cache.has(path)) cache.set(path, git("show", files.get(path) + ":" + path));
      return cache.get(path);
    },
  };
}

function directories(path) {
  try { return readdirSync(path).map(name => join(path, name)); }
  catch { return []; }
}

function resolvePlaywright() {
  const bases = [root, ...directories(join(homedir(), ".npm/_npx")),
    ...directories(join(process.env.LOCALAPPDATA || join(homedir(), "AppData/Local"), "npm-cache/_npx")),
    "/home/t3dev/.hermes/mcp-packages"];
  for (const base of bases) {
    for (const name of ["playwright", "playwright-core"]) {
      try {
        const { chromium } = require(join(base, "node_modules", name));
        if (chromium) return chromium;
      } catch { /* try the next installation */ }
    }
  }
  throw Error("Playwright missing from node_modules, npx and Hermes caches");
}

function chromiumExecutable(chromium) {
  const builds = directories(join(homedir(), ".cache/ms-playwright")).reverse();
  const paths = [chromium.executablePath(),
    ...builds.flatMap(dir => ["chrome-linux64/chrome", "chrome-linux/chrome",
      "chrome-headless-shell-linux64/chrome-headless-shell", "chrome-linux/headless_shell"].map(file => join(dir, file))),
    ...["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge"].map(file => join("/usr/bin", file)),
    ...["Google Chrome", "Chromium", "Microsoft Edge"].map(name => `/Applications/${name}.app/Contents/MacOS/${name}`),
    ...[process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA].filter(Boolean)
      .flatMap(dir => [join(dir, "Google/Chrome/Application/chrome.exe"), join(dir, "Microsoft/Edge/Application/msedge.exe")])];
  const found = paths.find(path => existsSync(path));
  assert(found, "No Chromium executable found");
  return found;
}

// Each page gets a separate storage partition. Serve only local modules, with
// a secure loopback origin for Web Crypto. WebSockets go to the actual relay.
export async function contract(name, files, run, { partial = false } = {}) {
  const source = clientSource();
  const available = files.filter(file => source.has("client/src/" + file + ".js"));
  const missing = files.filter(file => !available.includes(file)).map(file => `client/src/${file}.js`);
  const result = () => console.log(missing.length ? `SKIP ${name} missing ${missing.join(", ")}` : `PASS ${name}`);
  if (missing.length && (!partial || !available.length)) return result();

  const watchdog = setTimeout(() => {
    console.error(`FAIL ${name} timed out after ${timeoutMs} ms`);
    process.exit(1);
  }, timeoutMs);
  const site = createServer((req, res) => {
    const { pathname } = new URL(req.url, "http://localhost");
    if (pathname === "/") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end("<!doctype html><title>Quanta contract</title>");
    }
    if (/^\/(src|shared)\/[\w./-]+\.m?js$/.test(pathname)) {
      const file = pathname.startsWith("/src/") ? "client" + pathname : pathname.slice(1);
      if (source.has(file)) return res.writeHead(200, { "content-type": "text/javascript" }).end(source.read(file));
    }
    res.writeHead(404).end();
  });
  let browser, relay;
  try {
    site.listen(0, "127.0.0.1");
    await once(site, "listening");
    const { createSignalServer } = await import("../../../relay/server.mjs");
    relay = createSignalServer({ host: "127.0.0.1", port: 0 });
    const upgrades = [];
    relay.server.on("upgrade", req => upgrades.push(new URL(req.url, "http://localhost")));
    await once(relay.server, "listening");
    const host = `127.0.0.1:${relay.address().port}`;
    const signalUrl = `ws://${host}/signal`;
    const chromium = resolvePlaywright();
    browser = await chromium.launch({ executablePath: chromiumExecutable(chromium), headless: true,
      args: ["--disable-dev-shm-usage", "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"] });
    const errors = [];
    async function page() {
      const p = await browser.newPage();
      p.on("pageerror", error => errors.push(error.stack || error.message));
      await p.goto(`http://127.0.0.1:${site.address().port}/`);
      return p;
    }
    await run({ page, signalUrl, upgrades, available });
    assert.deepEqual(errors, [], "Uncaught browser errors: " + errors.join("\n"));
  } finally {
    await browser?.close();
    site.close();
    site.closeAllConnections();
    await relay?.close();
    clearTimeout(watchdog);
  }
  result();
}
