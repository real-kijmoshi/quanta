// Server startup summary and failure checks: node tests/startup-test.mjs
import assert from "node:assert/strict";
import { stopServer } from "./stop-server.mjs";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const server = fileURLToPath(new URL("../server/index.mjs", import.meta.url));
const root = dirname(dirname(server));
const work = await mkdtemp(join(tmpdir(), "quanta-startup-"));
const baseEnv = { ...process.env, NO_COLOR: "1", TERM: "dumb", QUANTA_SKIP_UPDATE: "1" };
const sleep = ms => new Promise(done => setTimeout(done, ms));

const freePort = () => new Promise(resolve => {
  const probe = createServer().listen(0, "127.0.0.1", () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
});

function start(env = {}) {
  const child = spawn(process.execPath, [server], {
    cwd: root, env: { ...baseEnv, ...env }, stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true,
  });
  const output = { stdout: "", stderr: "" };
  child.stdout.setEncoding("utf8").on("data", text => { output.stdout += text; });
  child.stderr.setEncoding("utf8").on("data", text => { output.stderr += text; });
  const exited = new Promise(done => child.on("exit", (code, signal) => done({ code, signal })));
  return { child, output, exited };
}

async function waitHealthy(port, run, timeout = 120000) {
  for (const deadline = Date.now() + timeout; Date.now() < deadline;) {
    if (run.child.exitCode !== null) return false;
    try { if ((await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(500) })).ok) return true; } catch { /* still starting */ }
    await sleep(250);
  }
  return false;
}

async function waitExit(run, timeout = 30000) {
  const timer = setTimeout(() => run.child.kill(), timeout);
  const status = await run.exited;
  clearTimeout(timer);
  return status;
}

async function stop(run) { await stopServer(run.child, run.exited); }
const lines = text => text.trimEnd().split(/\r?\n/).filter(Boolean);

// A healthy start prints one summary: both URLs on the same host, an absolute
// data path with the board count, unique code-card languages and next steps.
{
  const data = join(work, "data");
  const port = await freePort();
  const run = start({ PORT: String(port), HOST: "127.0.0.1", QUANTA_DATA: data });
  try {
    assert.ok(await waitHealthy(port, run), `server became healthy: ${run.output.stderr}`);
    await sleep(100);
    const text = run.output.stdout;
    assert.match(text, new RegExp(`^App\\s+http://localhost:${port}$`, "m"));
    assert.match(text, new RegExp(`^MCP endpoint\\s+http://localhost:${port}/mcp$`, "m"), "MCP is on the same host");
    const dataLine = lines(text).find(line => line.startsWith("Data"));
    assert.ok(dataLine?.includes(resolve(data)), `data path is absolute: ${dataLine}`);
    assert.match(dataLine, /\(1 board\)$/, "board count is shown");
    const cards = lines(text).find(line => line.startsWith("Code cards"));
    assert.ok(cards, "code-card line is present");
    const languages = cards.slice("Code cards".length).trim().split(", ").filter(Boolean);
    assert.ok(languages.includes("JavaScript"), `JavaScript runtime is listed: ${cards}`);
    assert.equal(new Set(languages).size, languages.length, `languages are unique: ${cards}`);
    assert.match(text, new RegExp(`^Next\\s+Open http://localhost:${port} in your browser\\.$`, "m"));
  } finally { await stop(run); }
}

// Sharing prints the public share URL and the invitation step.
{
  const data = join(work, "share-data");
  const port = await freePort();
  const shareUrl = "https://quanta-test.trycloudflare.com";
  const run = start({ PORT: String(port), HOST: "127.0.0.1", QUANTA_DATA: data, QUANTA_TUNNEL_URL: shareUrl });
  try {
    assert.ok(await waitHealthy(port, run), `sharing server became healthy: ${run.output.stderr}`);
    await sleep(100);
    const text = run.output.stdout;
    const shareLine = lines(text).find(line => line.startsWith("Share"));
    assert.ok(shareLine?.includes(shareUrl), `share URL is printed: ${shareLine}`);
    assert.match(text, new RegExp(`^MCP endpoint\\s+http://localhost:${port}/mcp$`, "m"));
    assert.match(text, /Let others in: open a board, then Share > Create invite link\./);
  } finally { await stop(run); }
}

// Invalid port: one actionable line, exit 1, nothing written.
{
  const data = join(work, "invalid-data");
  const run = start({ PORT: "99999", HOST: "127.0.0.1", QUANTA_DATA: data });
  const status = await waitExit(run);
  assert.equal(status.code, 1, `invalid PORT exits 1: ${JSON.stringify(status)}`);
  const failure = lines(run.output.stderr);
  assert.equal(failure.length, 1, `one line, no stack trace:\n${run.output.stderr}`);
  assert.equal(failure[0], 'quanta: invalid port "99999". Use a number from 1 to 65535.');
  assert.equal(existsSync(data), false, "nothing is written before the port check");
}

// Port already in use: one actionable line, exit 1, no data folder created.
{
  const listener = createServer();
  await new Promise(done => listener.listen(0, "127.0.0.1", done));
  const taken = listener.address().port;
  const data = join(work, "never-created");
  const run = start({ PORT: String(taken), HOST: "127.0.0.1", QUANTA_DATA: data });
  try {
    const status = await waitExit(run);
    assert.equal(status.code, 1, `busy port exits 1: ${JSON.stringify(status)}`);
    const failure = lines(run.output.stderr);
    assert.equal(failure.length, 1, `one line, no stack trace:\n${run.output.stderr}`);
    assert.equal(failure[0], `quanta: port ${taken} is already in use. Stop what is using it, or pick another port with --port or PORT.`);
    assert.equal(existsSync(data), false, "nothing is written before the port check");
  } finally { listener.close(); }
}

// Unwritable data folder: one actionable line naming the folder and reason.
{
  const blocker = join(work, "blocker");
  await writeFile(blocker, "not a folder");
  const run = start({ PORT: String(await freePort()), HOST: "127.0.0.1", QUANTA_DATA: blocker });
  const status = await waitExit(run);
  assert.equal(status.code, 1, `unwritable data folder exits 1: ${JSON.stringify(status)}`);
  const failure = lines(run.output.stderr);
  assert.equal(failure.length, 1, `one line, no stack trace:\n${run.output.stderr}`);
  assert.ok(failure[0].startsWith("quanta: cannot write to the data folder "), failure[0]);
  assert.ok(failure[0].includes(blocker), failure[0]);
  assert.match(failure[0], /\((ENOTDIR|EEXIST|EACCES|EPERM|EROFS)\)\./, failure[0]);
}

// A second process on the same data folder names the process that owns it.
{
  const data = join(work, "locked");
  const ownerPort = await freePort();
  const owner = start({ PORT: String(ownerPort), HOST: "127.0.0.1", QUANTA_DATA: data });
  try {
    assert.ok(await waitHealthy(ownerPort, owner), `lock owner became healthy: ${owner.output.stderr}`);
    const second = start({ PORT: String(await freePort()), HOST: "127.0.0.1", QUANTA_DATA: data });
    const status = await waitExit(second);
    assert.equal(status.code, 1, `locked workspace exits 1: ${JSON.stringify(status)}`);
    const failure = lines(second.output.stderr);
    assert.equal(failure.length, 1, `one line, no stack trace:\n${second.output.stderr}`);
    assert.match(failure[0], /^quanta: this workspace is already open in Quanta process \d+ \(data folder .+\)\. Use that server, or choose another folder with --data or QUANTA_DATA\.$/, failure[0]);
  } finally { await stop(owner); }
}

await rm(work, { recursive: true, force: true });
console.log("Startup checks passed");
