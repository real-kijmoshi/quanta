// Shared by the optional browser checks and benchmark.
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { request as httpRequest } from "node:http";
import { existsSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const serverFile = join(root, "server", "index.mjs");
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

export function httpRaw(url, { method = "GET", headers = {}, body } = {}, timeout = 15000) {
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

export async function spawnServer(port, data, extraEnv = {}) {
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

export async function waitHealthy(base, timeout = 30000) {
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

export function resolvePlaywright() {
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

export function chromiumExecutable(chromium) {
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
