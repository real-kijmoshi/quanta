// CLI smoke test: node tests/cli-test.mjs
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { glyphs, noColor, useColor } from "../bin/style.mjs";

const cli = fileURLToPath(new URL("../bin/quanta.mjs", import.meta.url));
const pkg = (await import("../package.json", { with: { type: "json" } })).default;
const exec = promisify(execFile);
const work = await mkdtemp(join(tmpdir(), "quanta-cli-"));
// Keep run state, config and logs away from the developer's real ~/.quanta.
const env = { ...process.env, QUANTA_HOME: join(work, "home") };
const quanta = (...args) => exec(process.execPath, [cli, ...args], { windowsHide: true, env });
const freePort = () => new Promise(resolve => {
  const probe = createServer().listen(0, "127.0.0.1", () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
});

assert.equal((await quanta("--version")).stdout.trim(), pkg.version);
assert.match((await quanta("-v")).stdout, new RegExp(`^${pkg.version.replaceAll(".", "\\.")}\\s*$`));
assert.match((await quanta("--help")).stdout, /Usage: quanta/);
assert.match((await quanta("--help")).stdout, /setup\s+Interactive server setup/);
assert.match((await quanta("setup", "--help")).stdout, /Usage: quanta setup/);
assert.match((await quanta("--no-ui", "setup", "--help")).stdout, /Usage: quanta setup/);
{
  const help = (await quanta("--help")).stdout;
  assert.match(help, /Examples:/);
  assert.match(help, /Exit codes:/);
  assert.match(help, /-v, --version/);
  assert.match(help, /quanta -p 5000 -d \.\/boards/);
  assert.match(help, /markdown <board\.json>/);
  assert.match((await quanta("status", "--help")).stdout, /Usage: quanta status/);
  assert.match((await quanta("uninstall", "--help")).stdout, /--dry-run/);
  assert.match((await quanta("markdown", "--help")).stdout, /Usage: quanta markdown <board\.json>/);
}
{
  const file = join(work, "study notes.quanta.json");
  const source = JSON.stringify({ name: "Study notes", objects: {
    note: { id: "note", type: "note", text: "Read this", x: 0, y: 0, w: 100, h: 50 },
  } });
  await writeFile(file, source);
  const { stdout, stderr } = await quanta("markdown", file);
  assert.equal(stdout, "# Study notes\n\nRead this\n");
  assert.equal(stderr, "");
  assert.equal(await readFile(file, "utf8"), source);
  assert.deepEqual(await readdir(work), ["study notes.quanta.json"]);

  const invalid = (code, message) => error => error.code === code && message.test(error.stderr) && error.stdout === "";
  await assert.rejects(quanta("markdown"), invalid(2, /usage: quanta markdown/));
  await assert.rejects(quanta("markdown", file, "extra.json"), invalid(2, /usage: quanta markdown/));
  await assert.rejects(quanta("markdown", join(work, "missing.json")), invalid(1, /cannot read board export/));
  await writeFile(file, "{");
  await assert.rejects(quanta("markdown", file), invalid(2, /invalid JSON/));
  await writeFile(file, '{"name":"Wrong shape","objects":[]}');
  await assert.rejects(quanta("markdown", file), invalid(2, /not a Quanta board export/));
}
if (process.platform !== "linux") {
  await assert.rejects(quanta("setup"), error => /Linux server/.test(error.stderr));
  await assert.rejects(quanta("--no-ui", "setup"), error => /Linux server/.test(error.stderr));
}
assert.match((await quanta("doctor")).stdout, /Node\.js/);
await assert.rejects(quanta("nonsense"), error => /unknown command/.test(error.stderr));
await assert.rejects(quanta("start", "--port", "99999"), error => error.code === 2 && /invalid port/.test(error.stderr));
for (const option of ["--port", "--data"]) {
  await assert.rejects(quanta(option), error => error.code === 2 && new RegExp(`quanta: ${option} needs a value`).test(error.stderr));
}
await assert.rejects(quanta("--prot"), error => error.code === 2 && /unknown option --prot\. Did you mean --port\?/.test(error.stderr));

const port = await new Promise(resolve => {
  const probe = createServer().listen(0, "127.0.0.1", () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
});
await assert.rejects(quanta("config", "mode", "sideways"), error => /usage/.test(error.stderr));
await quanta("config", "mode", "share");
assert.match((await quanta("config")).stdout, /"mode": "share"/);
await quanta("config", "mode", "local");
await assert.rejects(quanta("config", "autoupdate", "maybe"), error => /usage/.test(error.stderr));
assert.match((await quanta("config", "autoupdate", "off")).stdout, /autoupdate = off/);
assert.match((await quanta("config")).stdout, /"autoUpdate": false/);
await quanta("config", "autoupdate", "on");
{
  const withLatest = latest => exec(process.execPath, [cli, "update", "--check"], { windowsHide: true, env: { ...env, QUANTA_UPDATE_LATEST: latest } });
  assert.match((await withLatest("0.0.1")).stdout, /is up to date/);
  assert.match((await withLatest(pkg.version)).stdout, /is up to date/);
  assert.match((await withLatest("99.0.0")).stdout, /Quanta 99\.0\.0 is available/);
  const checkout = await exec(process.execPath, [cli, "update"], { windowsHide: true, env: { ...env, QUANTA_UPDATE_LATEST: "99.0.0" } });
  assert.match(checkout.stdout, /source checkout/, "a git checkout is never overwritten by the installer");
}
await assert.rejects(quanta("status"), error => error.code === 3 && /not running/.test(error.stdout));
await assert.rejects(quanta("--port", "0", "status"), error => error.code === 3 && /not running/.test(error.stdout));
await assert.rejects(quanta("restart"), error => error.code === 3 && /not running/.test(error.stdout));

// NO_COLOR per no-color.org: any non-empty value disables colour; ASCII when piped.
assert.equal(noColor({}), false);
assert.equal(noColor({ NO_COLOR: "" }), false);
assert.equal(noColor({ NO_COLOR: "1" }), true);
assert.equal(useColor({ isTTY: true }, {}), true);
assert.equal(useColor({ isTTY: true }, { NO_COLOR: "1" }), false);
assert.equal(useColor({ isTTY: false }, {}), false);
assert.equal(glyphs({ isTTY: true }).brand, "◆");
assert.equal(glyphs({ isTTY: false }).brand, "*");
{
  const piped = await quanta("uninstall", "--dry-run");
  assert.ok(!/\x1b\[/.test(piped.stdout), "piped output carries no colour");
  assert.match(piped.stdout, /^\s*\* quanta\s/m, "piped output uses ASCII symbols");
  assert.equal((piped.stdout.match(/Preview only\. Nothing was removed\./g) ?? []).length, 1, "no duplicated lines when piped");
}
{
  const progress = await exec(process.execPath, [cli, "update", "--check"], { windowsHide: true, env: { ...env, QUANTA_UPDATE_LATEST: pkg.version } });
  assert.equal((progress.stdout.match(/Check latest release/g) ?? []).length, 1, "piped progress is printed once");
  assert.ok(!/\x1b\[/.test(progress.stdout), "piped progress carries no colour");
}

// A listener that never answers: the health probe gives up quickly instead of hanging.
{
  const sockets = new Set();
  const hang = createServer(socket => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise(resolve => hang.listen(0, "127.0.0.1", resolve));
  const hangPort = hang.address().port;
  const started = Date.now();
  await assert.rejects(quanta("--no-open", "--port", String(hangPort), "--data", join(work, "timeout-data")),
    error => error.code === 1 && new RegExp(`port ${hangPort} is already in use`).test(error.stderr));
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 5000, `pre-start health check gave up in ${elapsed} ms`);
  for (const socket of sockets) socket.destroy();
  hang.close();
}

// Background start returns once the server is healthy; status and stop manage it.
{
  const bgPort = await new Promise(resolve => {
    const probe = createServer().listen(0, "127.0.0.1", () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
  });
  const started = await quanta("--no-open", "--port", String(bgPort), "--data", join(work, "bg-data"));
  assert.match(started.stdout, /Quanta is running \(local/);
  assert.ok((await fetch(`http://127.0.0.1:${bgPort}/health`)).ok, "background server answers /health");
  assert.match((await quanta("status")).stdout, new RegExp(`localhost:${bgPort}`));
  assert.match((await quanta("--no-open", "--port", String(bgPort))).stdout, /already|is running/, "a second start reuses the running one");
  let otherPort = await freePort();
  while (otherPort === bgPort) otherPort = await freePort();
  await assert.rejects(quanta("--no-open", "--port", String(otherPort), "--data", join(work, "bg-data")),
    error => new RegExp(`already running on port ${bgPort}, not ${otherPort}`).test(error.stderr), "a different port is explained");
  await assert.rejects(quanta("--no-open", "--port", String(bgPort), "--data", join(work, "bg-other-data")),
    error => /already running with data folder/.test(error.stderr), "a different data folder is explained");
  assert.match((await quanta("stop")).stdout, /Stopped Quanta/);
  let down = false;
  for (let i = 0; i < 40 && !down; i++) { try { await fetch(`http://127.0.0.1:${bgPort}/health`); await new Promise(done => setTimeout(done, 250)); } catch { down = true; } }
  assert.ok(down, "quanta stop shuts the server down");
}

const server = spawn(process.execPath, [cli, "start", "--foreground", "--port", String(port), "--data", join(work, "data")], { stdio: "ignore", windowsHide: true, env });
try {
  let healthy = false;
  for (let i = 0; i < 60 && !healthy; i++) {
    try { healthy = (await fetch(`http://127.0.0.1:${port}/health`)).ok; } catch { await new Promise(done => setTimeout(done, 250)); }
  }
  assert.ok(healthy, "server started through the CLI answers /health");
  const base = `http://127.0.0.1:${port}`;
  const page = await fetch(base);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /<title>Quanta/);
  const resources = [...html.matchAll(/(?:src|href)="([^"#]+)"/g)]
    .map(match => new URL(match[1], base))
    .filter(url => url.origin === base);
  for (const url of resources) {
    assert.equal((await fetch(url)).status, 200, `application resource ${url.pathname} loads`);
  }
  for (const [path, type] of [
    ["/shared/content-search.js", "text/javascript"],
    ["/shared/harness.py", "text/plain"],
    ["/src/py-worker.js", "text/javascript"],
    ["/diagnostics/canvas-profile.html", "text/html"],
    ["/vendor/katex/katex.min.js", "text/javascript"],
  ]) {
    const response = await fetch(`${base}${path}`);
    assert.equal(response.status, 200, `${path} loads`);
    assert.ok(response.headers.get("content-type").startsWith(type), `${path} has the correct MIME type`);
  }
  for (const path of ["/server/index.mjs", "/server/auth.mjs", "/tests/cli-test.mjs", "/scripts/backup.mjs", "/package.json", "/.env", "/.git/config", "/data/index.json"]) {
    assert.equal((await fetch(`${base}${path}`)).status, 404, `${path} is outside the public application`);
  }
} finally {
  server.kill();
  await new Promise(done => server.once("exit", done));
  await rm(work, { recursive: true, force: true });
}
console.log("CLI checks passed");
