import { existsSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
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
