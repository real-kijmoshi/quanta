// Syntax-checks every source file: node scripts/check.mjs
import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const SOURCE_DIRS = ["packages/client", "packages/shared", "apps/web/client", "apps/web/scripts", "apps/web/tests", "apps/relay", "website", "scripts", "tests"];

async function walk(dir) {
  const files = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.name === "node_modules") continue;
    if (entry.isDirectory()) files.push(...(await walk(full)));
    else if ([".js", ".mjs"].includes(extname(entry.name))) files.push(full);
  }
  return files;
}

const files = (await Promise.all(SOURCE_DIRS.map(dir => walk(join(root, dir))))).flat();
let failed = 0;
for (const file of files) {
  try {
    await run(process.execPath, ["--check", file]);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${file.replace(root, ".")}\n${error.stderr ?? error.message}`);
  }
}
console.log(`${files.length - failed}/${files.length} files parse cleanly`);

// The server caches `vendor/...?v=` for a year, so that version has to be the
// locked package's: a dependency upgrade must change the URL.
const lock = JSON.parse(await readFile(join(root, "package-lock.json"), "utf8"));
const PACKAGES = { katex: "katex", pdfjs: "pdfjs-dist" };
for (const file of files.filter((name) => ["packages/client", "apps/web/client"].some((dir) => name.startsWith(join(root, dir))))) {
  const source = await readFile(file, "utf8");
  for (const [url, dir, version] of source.matchAll(/vendor\/([\w-]+)\/[^"'`\s]*\?v=([\w.-]+)/g)) {
    const expected = lock.packages[`node_modules/${PACKAGES[dir]}`]?.version;
    if (version === expected) continue;
    failed += 1;
    console.error(`FAIL ${file.replace(root, ".")}\n${url} should end in ?v=${expected}`);
  }
}
process.exit(failed ? 1 : 0);
