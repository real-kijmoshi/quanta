// Repeatable performance benchmark for Quanta.
// Usage: npm run bench [-- --runs 3] [-- --json] [-- --no-browser]
// Not part of `npm test`. Writes only under the OS temp directory.
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { request as httpRequest } from "node:http";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { openLive } from "./live-helper.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const serverFile = join(root, "server", "index.mjs");
const args = process.argv.slice(2);
const argRuns = args.find((arg) => /^--runs=?\d+$/.test(arg));
const runs = Math.max(1, Number(argRuns ? argRuns.replace(/\D/g, "") : process.env.BENCH_RUNS || 3));
const jsonOnly = args.includes("--json");
const skipBrowser = args.includes("--no-browser") || process.env.BENCH_NO_BROWSER === "1";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const median = (values) => {
  const list = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!list.length) return null;
  const mid = Math.floor(list.length / 2);
  return list.length % 2 ? list[mid] : (list[mid - 1] + list[mid]) / 2;
};
const quantile = (values, q) => {
  const list = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!list.length) return null;
  return list[Math.min(list.length - 1, Math.max(0, Math.ceil(list.length * q) - 1))];
};
const round = (value, digits = 2) => (value == null ? null : Number(value.toFixed(digits)));

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function httpRaw(url, { method = "GET", headers = {}, body } = {}, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method, headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.setTimeout(timeout, () => req.destroy(new Error("Request timed out")));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const serverEnv = (port, data, extra = {}) => ({
  ...process.env,
  PORT: String(port),
  HOST: "127.0.0.1",
  QUANTA_DATA: data,
  QUANTA_AUTH: "0",
  QUANTA_SKIP_UPDATE: "1",
  ANTHROPIC_API_KEY: "",
  ANTHROPIC_AUTH_TOKEN: "",
  OPENAI_API_KEY: "",
  OPENROUTER_API_KEY: "",
  ...extra,
});

async function spawnServer(port, data, extraEnv = {}) {
  const child = spawn(process.execPath, [serverFile], {
    cwd: root,
    env: serverEnv(port, data, extraEnv),
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let log = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { log += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { log += chunk; });
  const exited = new Promise((resolve) => child.once("close", (code, signal) => resolve({ code, signal })));
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) { await exited; return; }
    child.kill();
    const killer = setTimeout(() => child.kill("SIGKILL"), 5000);
    await exited;
    clearTimeout(killer);
  };
  return { child, exited, stop, log: () => log };
}

async function waitHealthy(base, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const response = await httpRaw(`${base}/health`, {}, 500);
      if (response.status === 200) return true;
    } catch { /* still starting */ }
    await sleep(20);
  }
  return false;
}

async function measureColdStart() {
  const samples = [];
  for (let i = 0; i < runs; i += 1) {
    const data = await mkdtemp(join(tmpdir(), "quanta-bench-cold-"));
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const started = performance.now();
    const server = await spawnServer(port, data);
    try {
      let elapsed = null;
      const deadline = Date.now() + 30000;
      while (Date.now() < deadline) {
        try {
          const response = await httpRaw(`${base}/health`, {}, 400);
          if (response.status === 200) { elapsed = performance.now() - started; break; }
        } catch { /* connection not listening yet */ }
        await sleep(3);
      }
      if (elapsed == null) throw new Error(`Server did not return 200: ${server.log()}`);
      samples.push(elapsed);
    } finally {
      await server.stop();
      await rm(data, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  }
  return samples;
}

// ---------------------------------------------------------------- page assets

const isLocalRef = (value) => {
  if (!value) return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("data:") || trimmed.startsWith("blob:") || trimmed.startsWith("javascript:")) return false;
  if (/^(https?:)?\/\//i.test(trimmed)) return false;
  return true;
};

function htmlRefs(text) {
  const refs = [];
  for (const match of text.matchAll(/<link\b[^>]*>/gi)) {
    const tag = match[0];
    const rel = /\brel=["']([^"']+)["']/i.exec(tag)?.[1]?.toLowerCase() ?? "";
    const href = /\bhref=["']([^"']+)["']/i.exec(tag)?.[1];
    if (!href || !isLocalRef(href)) continue;
    if (rel.includes("preconnect") || rel.includes("dns-prefetch")) continue;
    if (rel.includes("stylesheet") || rel.includes("icon") || rel.includes("preload") || rel.includes("modulepreload")) refs.push(href);
  }
  for (const match of text.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi)) {
    if (isLocalRef(match[1])) refs.push(match[1]);
  }
  return refs;
}

function cssRefs(text) {
  const refs = [];
  for (const match of text.matchAll(/@import\s+(?:url\(\s*)?["']?([^"')\s;]+)/gi)) if (isLocalRef(match[1])) refs.push(match[1]);
  for (const match of text.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/gi)) if (isLocalRef(match[1])) refs.push(match[1]);
  return refs;
}

function jsRefs(text) {
  const refs = [];
  const patterns = [
    /(?:^|[;\n}])\s*(?:import|export)\s+(?:[^'"`;]*?\s+from\s+)?["']([^"']+)["']/g,
    /(?:^|[;\n}])\s*import\s*["']([^"']+)["']/g,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const ref = match[1];
      if (ref && (ref.startsWith("./") || ref.startsWith("../") || ref.startsWith("/")) && isLocalRef(ref)) refs.push(ref);
    }
  }
  return refs;
}

async function crawlPageAssets(base) {
  const seen = new Map(); // url -> { type, raw, compressed, encoding, status }
  const queue = [new URL("/", base).href];
  const origin = new URL(base).origin;
  while (queue.length) {
    const url = queue.shift();
    const parsed = new URL(url);
    if (parsed.origin !== origin || seen.has(parsed.href)) continue;
    const rawResponse = await httpRaw(parsed.href, { headers: { "accept-encoding": "identity" } });
    if (rawResponse.status !== 200) continue;
    const compressedResponse = await httpRaw(parsed.href, { headers: { "accept-encoding": "br, gzip" } });
    const contentType = String(rawResponse.headers["content-type"] ?? "");
    const ext = parsed.pathname.split(".").pop().toLowerCase();
    seen.set(parsed.href, {
      path: parsed.pathname,
      type: ext,
      raw: rawResponse.body.length,
      compressed: compressedResponse.body.length,
      encoding: compressedResponse.headers["content-encoding"] ?? null,
    });
    const text = rawResponse.body.toString("utf8");
    let refs = [];
    if (ext === "html" || contentType.includes("text/html")) refs = htmlRefs(text);
    else if (ext === "css" || contentType.includes("text/css")) refs = cssRefs(text);
    else if (["js", "mjs"].includes(ext) || contentType.includes("javascript")) refs = jsRefs(text);
    for (const ref of refs) {
      const resolved = new URL(ref, parsed);
      resolved.hash = "";
      if (resolved.origin === origin && !seen.has(resolved.href)) queue.push(resolved.href);
    }
  }
  const resources = [...seen.values()];
  const encodings = [...new Set(resources.map((r) => r.encoding).filter(Boolean))];
  return {
    requests: resources.length,
    rawBytes: resources.reduce((sum, r) => sum + r.raw, 0),
    compressedBytes: resources.reduce((sum, r) => sum + r.compressed, 0),
    encodings,
    resources,
  };
}

// ------------------------------------------------------------------- browser

function resolvePlaywright() {
  const candidates = [];
  for (const name of ["playwright", "playwright-core"]) {
    const local = join(root, "node_modules", name, "package.json");
    if (existsSync(local)) candidates.push(join(root, "node_modules", name));
  }
  const localAppData = process.env.LOCALAPPDATA || join(process.env.USERPROFILE || "", "AppData", "Local");
  const npxRoots = [join(localAppData, "npm-cache", "_npx"), join(process.env.HOME || process.env.USERPROFILE || "", ".npm", "_npx")];
  for (const npxRoot of npxRoots) {
    if (!existsSync(npxRoot)) continue;
    let entries = [];
    try { entries = readdirSync(npxRoot); } catch { continue; }
    for (const entry of entries) {
      for (const name of ["playwright", "playwright-core"]) {
        const dir = join(npxRoot, entry, "node_modules", name);
        if (existsSync(join(dir, "package.json"))) candidates.push(dir);
      }
    }
  }
  for (const dir of candidates) {
    try {
      const require = createRequire(join(dir, "package.json"));
      const mod = require(dir);
      if (mod?.chromium) return { chromium: mod.chromium, path: dir };
    } catch { /* try next */ }
  }
  return null;
}

function chromiumExecutable(chromium) {
  try {
    const bundled = chromium.executablePath();
    if (bundled && existsSync(bundled)) return bundled;
  } catch { /* fall back to system Chrome */ }
  const paths = process.platform === "win32"
    ? [
        join(process.env.PROGRAMFILES ?? "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
        join(process.env["PROGRAMFILES(X86)"] ?? "C:\\Program Files (x86)", "Google", "Chrome", "Application", "chrome.exe"),
        join(process.env.LOCALAPPDATA ?? "", "Google", "Chrome", "Application", "chrome.exe"),
        join(process.env["PROGRAMFILES(X86)"] ?? "C:\\Program Files (x86)", "Microsoft", "Edge", "Application", "msedge.exe"),
        join(process.env.PROGRAMFILES ?? "C:\\Program Files", "Microsoft", "Edge", "Application", "msedge.exe"),
      ]
    : process.platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
          "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        ]
      : ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge"];
  return paths.find((candidate) => candidate && existsSync(candidate)) ?? null;
}

async function seedBenchmarkBoard(browser, base, boardId) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
  await context.addInitScript(() => {
    try {
      localStorage.setItem("quanta:theme", "paper");
      localStorage.setItem("quanta:identity:named", "true");
    } catch { /* ignore */ }
  });
  const page = await context.newPage();
  await page.goto(`${base}/?board=${encodeURIComponent(boardId)}`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForFunction(async (id) => {
    const doc = await import("/src/doc.js");
    return doc.state.board?.id === id;
  }, boardId, { timeout: 30000 });
  await page.evaluate(async () => {
    const doc = await import("/src/doc.js");
    const colors = ["yellow", "blue", "green", "pink", "purple", "plain"];
    const now = Date.now();
    doc.beginGesture();
    for (let i = 0; i < 300; i += 1) {
      const col = i % 20;
      const row = Math.floor(i / 20);
      const x = col * 340 + 40;
      const y = row * 280 + 40;
      if (i < 210) {
        doc.addObject({
          id: `bench_o_${i}`, type: "note", x, y, w: 240, h: 160, z: i + 1,
          text: `Benchmark note ${i}\n- First line\n- **Bold** point\nPlain paragraph ${i % 7}`,
          props: { color: colors[i % colors.length] },
        });
      } else if (i < 260) {
        doc.addObject({
          id: `bench_o_${i}`, type: "shape", x, y, w: 200, h: 140, z: i + 1,
          text: `Shape ${i}`,
          props: { kind: ["rect", "ellipse", "diamond", "triangle"][i % 4], color: "plain" },
        });
      } else if (i < 290) {
        doc.addObject({
          id: `bench_o_${i}`, type: "code", x, y, w: 360, h: 200, z: i + 1,
          text: `// benchmark ${i}\nconst values = [1, 2, 3, 4].map((n) => n * 2);\nconsole.log(values.reduce((a, b) => a + b, 0));`,
          props: { lang: i % 2 ? "javascript" : "python" },
        });
      } else {
        doc.addObject({
          id: `bench_o_${i}`, type: "plot", x, y, w: 360, h: 240, z: i + 1,
          text: "f(x) = sin(x)\nx: -6..6\ny: -2..2",
          props: {},
        });
      }
    }
    doc.endGesture();
    const strokes = [];
    for (let i = 0; i < 2000; i += 1) {
      const col = i % 100;
      const row = Math.floor(i / 100);
      const x = col * 64 + 20;
      const y = row * 210 + 30;
      const points = [];
      for (let j = 0; j < 6; j += 1) {
        points.push([
          Math.round((x + j * 10) * 10) / 10,
          Math.round((y + Math.sin((i + j) * 0.8) * 14) * 10) / 10,
          0.5,
        ]);
      }
      const highlight = i % 10 === 0;
      strokes.push({
        id: `bench_s_${i}`, tool: highlight ? "highlighter" : "pen",
        color: highlight ? "#ffe14d" : "#274f99", size: highlight ? 6 : 3,
        style: "ballpoint", sim: false, createdAt: now + i, updatedAt: now + i, points,
      });
    }
    doc.addStrokes(strokes);
    const saved = await doc.flushSave();
    if (saved === false) throw new Error(`Benchmark board save failed: ${doc.state.status}`);
  });
  const persisted = await fetch(`${base}/api/boards/${encodeURIComponent(boardId)}`).then((r) => r.json());
  if (!persisted.objects?.bench_o_0 || Object.keys(persisted.strokes ?? {}).length < 2000) {
    throw new Error(`Benchmark board was not persisted (${Object.keys(persisted.objects ?? {}).length} objects, ${Object.keys(persisted.strokes ?? {}).length} strokes)`);
  }
  await context.close();
}

async function measureBrowser(browser, base, boardId) {
  const iterations = [];
  for (let run = 0; run < runs; run += 1) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
    await context.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
    await context.addInitScript(({ id }) => {
      try {
        localStorage.setItem("quanta:theme", "paper");
        localStorage.setItem("quanta:identity:named", "true");
        localStorage.setItem(`quanta:view:${id}`, JSON.stringify({ x: -80, y: -60, zoom: 0.55 }));
      } catch { /* ignore */ }
      window.__bench = { fcp: null, tti: null };
      try {
        new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) if (entry.name === "first-contentful-paint") window.__bench.fcp = entry.startTime;
        }).observe({ type: "paint", buffered: true });
      } catch { /* older browsers */ }
      const check = () => {
        if (window.__bench.tti == null) {
          const toolbar = document.querySelector("#toolbar");
          const canvas = document.querySelector("#inkCanvas");
          const world = document.querySelector("#world");
          const ready = document.body && !document.body.classList.contains("booting")
            && window.__bench.fcp != null
            && toolbar && toolbar.getClientRects().length > 0
            && canvas && canvas.width > 0
            && world && world.querySelector(".obj");
          if (ready) { window.__bench.tti = performance.now(); return; }
        }
        if (performance.now() < 30000) requestAnimationFrame(check);
      };
      requestAnimationFrame(check);
    }, { id: boardId });
    const page = await context.newPage();
    const pageErrors = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    try {
      await page.goto(`${base}/?board=${encodeURIComponent(boardId)}`, { waitUntil: "domcontentloaded", timeout: 30000 });
      await page.waitForFunction(() => window.__bench && window.__bench.tti != null, null, { timeout: 45000 });
      // Paint entries are committed after the frame that first paints.
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const startup = await page.evaluate(() => {
        const paint = performance.getEntriesByType("paint").find((entry) => entry.name === "first-contentful-paint");
        return {
          fcp: paint?.startTime ?? window.__bench.fcp ?? null,
          tti: window.__bench.tti,
          renderedObjects: document.querySelectorAll("#world .obj").length,
        };
      });
      if (startup.fcp == null) startup.fcp = startup.tti;

      const box = await page.locator("#canvasShell").boundingBox();
      await page.locator('[data-tool="hand"]').click();
      await sleep(120);
      const cx = box.x + box.width / 2;
      const cy = box.y + box.height / 2;
      await page.evaluate(() => {
        window.__panDone = new Promise((resolve) => {
          const deltas = [];
          let previous = performance.now();
          const start = previous;
          const tick = (now) => {
            deltas.push(now - previous);
            previous = now;
            if (now - start < 2200) requestAnimationFrame(tick);
            else resolve(deltas);
          };
          requestAnimationFrame(tick);
        });
      });
      await page.mouse.move(cx - 280, cy);
      await page.mouse.down();
      for (let step = 1; step <= 85; step += 1) {
        await page.mouse.move(cx - 280 + step * 6.5, cy + Math.sin(step / 6) * 46);
        await sleep(15);
      }
      await page.mouse.up();
      const deltas = await page.evaluate(() => window.__panDone);
      const frameDeltas = deltas.slice(1);
      iterations.push({
        fcpMs: startup.fcp,
        ttiMs: startup.tti,
        panMedianMs: median(frameDeltas),
        panP95Ms: quantile(frameDeltas, 0.95),
        panFrames: frameDeltas.length,
        renderedObjects: startup.renderedObjects,
        errors: pageErrors,
      });
    } finally {
      await context.close();
    }
  }
  return {
    fcpMs: iterationMedian(iterations, "fcpMs"),
    ttiMs: iterationMedian(iterations, "ttiMs"),
    panMedianMs: iterationMedian(iterations, "panMedianMs"),
    panP95Ms: iterationMedian(iterations, "panP95Ms"),
    fps: round(1000 / iterationMedian(iterations, "panMedianMs"), 1),
    iterations,
  };
}

const iterationMedian = (iterations, key) => median(iterations.map((item) => item[key]));

// ----------------------------------------------------------- WebSocket latency

async function measureWsEditLatency(base, boardId) {
  const snapshot = await fetch(`${base}/api/boards/${boardId}`).then((r) => r.json());
  const baseObject = snapshot.objects.bench_o_0;
  if (!baseObject) throw new Error("Benchmark object missing");
  const samples = [];
  let stamp = Date.now() + 60_000;
  for (let run = 0; run < runs; run += 1) {
    const sender = await openLive(`${base}/api/events?board=${encodeURIComponent(boardId)}&client=bench-sender-${run}`);
    const peer = await openLive(`${base}/api/events?board=${encodeURIComponent(boardId)}&client=bench-peer-${run}`);
    try {
      for (let edit = 0; edit < 8; edit += 1) {
        stamp += 1000;
        const updatedAt = stamp;
        const object = { ...baseObject, text: `benchmark edit ${run}-${edit}`, updatedAt };
        const received = peer.next((message) =>
          message.type === "ops" && message.ops?.objects?.bench_o_0?.updatedAt === updatedAt);
        const started = performance.now();
        const response = fetch(`${base}/api/boards/${encodeURIComponent(boardId)}/ops`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ clientId: `bench-sender-${run}`, ops: { objects: { bench_o_0: object } } }),
        });
        await received;
        samples.push(performance.now() - started);
        const result = await response;
        if (!result.ok) throw new Error(`Ops POST failed: ${result.status}`);
        await result.json();
      }
    } finally {
      await sender.close();
      await peer.close();
    }
  }
  return { medianMs: median(samples), samples };
}

// ---------------------------------------------------------------------- main

const tempDirs = [];
let server;
let browser;
try {
  const coldStartSamples = await measureColdStart();
  const coldStartMs = median(coldStartSamples);

  const sharedData = await mkdtemp(join(tmpdir(), "quanta-bench-shared-"));
  tempDirs.push(sharedData);
  const sharedPort = await freePort();
  const base = `http://127.0.0.1:${sharedPort}`;
  server = await spawnServer(sharedPort, sharedData);
  if (!(await waitHealthy(base))) throw new Error(`Benchmark server did not become healthy: ${server.log()}`);

  const pageAssets = await crawlPageAssets(base);

  const boardResponse = await fetch(`${base}/api/boards`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Benchmark board" }),
  });
  if (!boardResponse.ok) throw new Error(`Could not create benchmark board: ${boardResponse.status}`);
  const boardId = (await boardResponse.json()).id;

  let browserResult = null;
  let browserSkipReason = null;
  if (skipBrowser) browserSkipReason = "disabled by flag";
  else {
    const resolved = resolvePlaywright();
    if (!resolved) browserSkipReason = "Playwright not found in node_modules or the npx cache";
    else {
      const executablePath = chromiumExecutable(resolved.chromium);
      if (!executablePath) browserSkipReason = "Chromium/Chrome executable not found";
      else {
        try {
          browser = await resolved.chromium.launch({
            executablePath,
            headless: true,
            args: [
              "--disable-dev-shm-usage",
              "--disable-background-timer-throttling",
              "--disable-renderer-backgrounding",
              "--disable-backgrounding-occluded-windows",
            ],
          });
          await seedBenchmarkBoard(browser, base, boardId);
          browserResult = await measureBrowser(browser, base, boardId);
          browserResult.executable = executablePath;
        } catch (error) {
          browserSkipReason = `browser run failed: ${error.message}`;
        }
      }
    }
  }

  const wsLatency = await measureWsEditLatency(base, boardId);

  const result = {
    runs,
    coldStartMs: round(coldStartMs),
    coldStartSamples: coldStartSamples.map((value) => round(value)),
    page: {
      requests: pageAssets.requests,
      rawBytes: pageAssets.rawBytes,
      compressedBytes: pageAssets.compressedBytes,
      encodings: pageAssets.encodings,
    },
    browser: browserResult && {
      fcpMs: round(browserResult.fcpMs),
      ttiMs: round(browserResult.ttiMs),
      panMedianMs: round(browserResult.panMedianMs),
      panP95Ms: round(browserResult.panP95Ms),
      fps: browserResult.fps,
      iterations: browserResult.iterations.map((item) => ({
        fcpMs: round(item.fcpMs), ttiMs: round(item.ttiMs),
        panMedianMs: round(item.panMedianMs), panP95Ms: round(item.panP95Ms),
        renderedObjects: item.renderedObjects, errors: item.errors,
      })),
    },
    browserSkipped: browserSkipReason,
    wsEditPeerMs: round(wsLatency.medianMs),
  };

  if (jsonOnly) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    const rows = [
      ["server cold start to first 200 (ms)", result.coldStartMs, result.coldStartSamples.join(", ")],
      ["page / requests", result.page.requests, ""],
      ["page / bytes raw (KB)", round(result.page.rawBytes / 1024, 1), `${result.page.rawBytes} B`],
      ["page / bytes compressed (KB)", round(result.page.compressedBytes / 1024, 1), result.page.encodings.join(", ") || "no compression"],
    ];
    if (result.browser) {
      rows.push(
        ["browser FCP (ms)", result.browser.fcpMs, ""],
        ["browser TTI toolbar+canvas (ms)", result.browser.ttiMs, ""],
        ["pan frame median (ms)", result.browser.panMedianMs, `${result.browser.fps} fps`],
        ["pan frame p95 (ms)", result.browser.panP95Ms, ""],
      );
    }
    rows.push(["WebSocket edit-to-peer latency (ms)", result.wsEditPeerMs, ""]);
    console.log(`\nQuanta benchmark (${runs} runs, medians)`);
    console.log("Metric".padEnd(42) + "Median".padStart(10) + "   Detail");
    console.log("-".repeat(78));
    for (const [label, value, detail] of rows) {
      console.log(`${label.padEnd(42)}${String(value ?? "n/a").padStart(10)}   ${detail}`);
    }
    if (result.browserSkipped) console.log(`\nBrowser metrics skipped: ${result.browserSkipped}`);
    console.log("");
  }
} finally {
  if (browser) await browser.close().catch(() => {});
  if (server) await server.stop().catch(() => {});
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => {});
}
