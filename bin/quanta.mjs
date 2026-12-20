#!/usr/bin/env node
// Quanta command line: `quanta --help`.
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, watchFile } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";
import { maintenanceUi, runMaintenance, ownsLauncher, removeLauncher } from "./maintenance.mjs";
import { glyphs } from "./style.mjs";
import { DEFAULT_PORT, invalidPort, nextSteps, parsePort, portInUse, portTaken, summaryLines } from "../server/startup.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

const symbol = glyphs(process.stdout);

// --------------------------------------------------------------------- help

const table = rows => rows.map(([left, right]) => `  ${left.padEnd(30)}${right}`.trimEnd()).join("\n");

const HELP = `Quanta ${pkg.version} - whiteboard and notebook for maths, physics, and code

Usage: quanta [command] [options]

Running:
${table([
  ["quanta", "Start in the background and open the dashboard"],
  ["", "(links, mode switching, logs, settings, updates)"],
  ["quanta --tunnel", "...and share it over the internet (Cloudflare quick tunnel)"],
  ["quanta --share", "...and share it on your local network"],
  ["ui", "Open the dashboard without starting anything"],
  ["stop", "Stop the background workspace"],
  ["restart", "Stop, then start again with the same options"],
  ["status", "Is it running? Prints its links"],
  ["open", "Open the running workspace in your browser"],
  ["logs [-f]", "Show the background log (-f keeps following)"],
])}

Defaults:
${table([
  ["config", "Show saved defaults"],
  ["config mode <m>", "local | share | tunnel  (what plain `quanta` starts)"],
  ["config open <on|off>", "Open the browser on start"],
  ["config port <n>", "Default port"],
  ["config autoupdate <on|off>", "Install new releases when Quanta starts (default on)"],
])}

More:
${table([
  ["update [--check]", "Install the latest release (keeps your boards)"],
  ["uninstall [--yes] [--dry-run]", "Remove Quanta; keep boards and settings"],
  ["setup", "Interactive server setup on Linux, with accounts and HTTPS"],
  ["backup [dir]", "Save a verified copy of your boards"],
  ["backup --verify <dir>", "Check a backup directory"],
  ["markdown <board.json>", "Convert a local board export to Markdown on stdout"],
  ["reset-password <email>", "Hosted mode only: set a new password (stop the server first)"],
  ["doctor", "Check Node.js, data folder, and optional tools"],
  ["version", "Print the version"],
  ["help [command]", "Help for one command (same as <command> --help)"],
])}

Options:
${table([
  ["-t, --tunnel", "Share over the internet (cloudflared is downloaded if missing)"],
  ["-s, --share", "Share on your local network"],
  ["-l, --local", "Only this computer (overrides a saved default)"],
  ["-f, --foreground", "Run in this terminal instead of the background (Ctrl+C stops)"],
  ["-o, --open / --no-open", "Open (or don't open) the browser"],
  ["    --no-ui", "Print the links and exit instead of opening the dashboard"],
  ["-p, --port <n>", `Port (default ${DEFAULT_PORT})`],
  ["-d, --data <dir>", "Data folder (default ~/.quanta/data, or ./data in a source checkout)"],
  ["-v, --version", "Print the version"],
  ["-h, --help", "Show help"],
])}

Examples:
${table([
  ["quanta --share --no-open", "Share on your network without opening a browser"],
  ["quanta -p 5000 -d ./boards", "Use another port and data folder"],
  ["quanta restart --tunnel", "Switch a running workspace to a public address"],
  ["quanta logs -f", "Follow the background log"],
  ["quanta backup ./my-backup", "Copy and verify your boards"],
  ["quanta markdown lesson.quanta.json > lesson.md", "Save an exported board as Markdown"],
])}

Exit codes:
${table([
  ["0", "Success"],
  ["1", "Something failed (port in use, data folder, server did not start)"],
  ["2", "Wrong usage: unknown command or option, missing or invalid value"],
  ["3", "The workspace is not running (status, open, restart)"],
])}

"start", "share" and "tunnel" still work as commands. Environment variables
such as ANTHROPIC_API_KEY or QUANTA_AI_PROVIDER are listed in the README.`;

const SETUP_HELP = `Usage: quanta setup [--directory PATH] [--domain DOMAIN --email EMAIL --yes]

Interactive Linux server setup with accounts and automatic HTTPS.
Asks for your domain and owner email, installs Docker if needed, and pulls published images.
--directory PATH  Configuration directory (default ~/.quanta/server)
--domain DOMAIN   Public hostname (for example board.example.com)
--email EMAIL     Owner's sign-in email
--yes             Accept the plan without prompting (requires domain and email on first setup)

Run this command on your Linux server with a domain pointing at it.`;

const START_OPTIONS = table([
  ["-l, --local", "Only this computer"],
  ["-s, --share", "Share on your local network"],
  ["-t, --tunnel", "Share over the internet"],
  ["-p, --port <n>", "Port"],
  ["-d, --data <dir>", "Data folder"],
  ["-f, --foreground", "Run in this terminal"],
  ["-o, --open / --no-open", "Open (or don't open) the browser"],
  ["    --no-ui", "Print the links instead of opening the dashboard"],
]);
const COMMAND_HELP = {
  start: ["quanta [start] [options]", "Start the workspace. In a terminal this also opens the dashboard.", START_OPTIONS],
  share: ["quanta share [options]", "Start and share on your local network (same as quanta --share).", START_OPTIONS],
  tunnel: ["quanta tunnel [options]", "Start and share over the internet (same as quanta --tunnel).", START_OPTIONS],
  ui: ["quanta ui", "Open the dashboard without starting anything. Needs an interactive terminal."],
  stop: ["quanta stop", "Stop the background workspace."],
  restart: ["quanta restart [options]", "Stop, then start again with the same mode, port and data folder; options change them.\nExits 3 when the workspace is not running.", START_OPTIONS],
  status: ["quanta status", "Say whether the workspace is running and print its links.\nExits 3 when it is not running."],
  open: ["quanta open", "Open the running workspace in your browser.\nExits 3 when it is not running."],
  logs: ["quanta logs [-f]", "Show the end of the background log. -f keeps following."],
  config: ["quanta config [mode|open|port|autoupdate <value>]", "Show or change saved defaults."],
  update: ["quanta update [--check] [--force]", "Install the latest release. Boards are kept and a running workspace restarts.\n--check only reports; --force reinstalls."],
  uninstall: ["quanta uninstall [--yes] [--dry-run]", "Remove the app and its launcher; keep boards and settings.\n--dry-run previews; --yes skips the question."],
  backup: ["quanta backup [dir]\n       quanta backup --verify <dir>", "Save a verified copy of your boards, or check an existing one."],
  markdown: ["quanta markdown <board.json>", "Convert a Quanta JSON board export to Markdown on stdout. Runs offline."],
  "reset-password": ["quanta reset-password <email>", "Hosted mode only: set a new password. Stop the server first."],
  doctor: ["quanta doctor", "Check Node.js, the data folder and optional tools."],
  version: ["quanta version", "Print the version (same as -v, --version)."],
  help: ["quanta help [command]", "Show help."],
};

function helpFor(topic) {
  if (!topic) return HELP;
  if (topic === "setup") return SETUP_HELP;
  if (topic === "dashboard") topic = "ui";
  if (!Object.hasOwn(COMMAND_HELP, topic)) return null;
  const [usage, about, options] = COMMAND_HELP[topic];
  return `Usage: ${usage}\n\n${about}${options ? `\n\nOptions:\n${options}` : ""}`;
}

// ------------------------------------------------------------------- errors

// Errors unwind to one handler. Calling process.exit() while a request is still
// closing aborts Node on Windows, so the process is left to drain instead.
class CliError extends Error {
  constructor(message, exitCode) { super(message); this.exitCode = exitCode; }
}
const fail = (message, exitCode = 1) => { throw new CliError(message, exitCode); };
const USAGE = 2, NOT_RUNNING = 3;

// ---------------------------------------------------------------- arguments

const FLAGS = {
  "-h": ["help", true], "--help": ["help", true],
  "-v": ["version", true], "--version": ["version", true],
  "-o": ["open", true], "--open": ["open", true], "--no-open": ["open", false],
  "-t": ["mode", "tunnel"], "--tunnel": ["mode", "tunnel"],
  "-s": ["mode", "share"], "--share": ["mode", "share"],
  "-l": ["mode", "local"], "--local": ["mode", "local"],
  "--foreground": ["foreground", true], "--fg": ["foreground", true],
  "--no-ui": ["ui", false], "--check": ["check", true],
  "--yes": ["yes", true], "-y": ["yes", true],
  "--dry-run": ["dryRun", true], "--force": ["force", true],
};
const VALUES = { "-p": "port", "--port": "port", "-d": "data", "--data": "data" };

function distance(a, b) {
  const row = [...Array(b.length + 1).keys()];
  for (let i = 1; i <= a.length; i++) {
    let diagonal = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = row[j];
      row[j] = Math.min(above + 1, row[j - 1] + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
      diagonal = above;
    }
  }
  return row[b.length];
}

function unknownOption(name) {
  const known = [...Object.keys(FLAGS), ...Object.keys(VALUES), "--verify"].filter(option => option.startsWith("--"));
  const [close] = name.length > 2 ? known.map(option => [distance(name.replace(/^-+/, ""), option.slice(2)), option]).sort((a, b) => a[0] - b[0]) : [];
  fail(`unknown option ${name}${close && close[0] <= 2 ? `. Did you mean ${close[1]}?` : '. Run "quanta --help".'}`, USAGE);
}

function parseArgs(argv) {
  const opts = {}, rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const equals = a.startsWith("--") ? a.indexOf("=") : -1;
    const name = equals === -1 ? a : a.slice(0, equals);
    if (Object.hasOwn(VALUES, name)) {
      const value = equals === -1 ? argv[i + 1] : a.slice(equals + 1);
      // A following option is not a value. "-1" is one, and is rejected later.
      if (!value || (equals === -1 && /^-(?!\d)/.test(value))) fail(`--${VALUES[name]} needs a value`, USAGE);
      opts[VALUES[name]] = value;
      if (equals === -1) i++;
    } else if (a === "-f") opts.follow = opts.foreground = true; // `logs -f` follows; otherwise foreground
    else if (Object.hasOwn(FLAGS, a)) opts[FLAGS[a][0]] = FLAGS[a][1];
    else if (a === "--verify") rest.push(a);
    else if (a.startsWith("-") && a.length > 1) unknownOption(name);
    else rest.push(a);
  }
  return { opts, rest };
}

const args = process.argv.slice(2);
// The standalone wizard owns its options, prompts, and help.
async function setup(rest = args.slice(1)) {
  if (rest.includes("--help") || rest.includes("-h")) return console.log(SETUP_HELP);
  if (process.platform !== "linux") fail("quanta setup runs on your Linux server. Use quanta for a local workspace.");
  process.exitCode = await new Promise(done => {
    const child = spawn("bash", [join(root, "deploy/install.sh"), ...rest], { stdio: "inherit" });
    child.on("error", error => { console.error(`quanta: could not start the server wizard: ${error.message}`); done(1); });
    child.on("exit", code => done(code ?? 1));
    for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
  });
}

// ----------------------------------------------------------------- settings

const inCheckout = existsSync(join(root, ".git"));
const home = process.env.QUANTA_HOME ?? join(homedir(), ".quanta");
const configFile = join(home, "config.json");
const runFile = join(home, "run.json");
const logFile = join(home, "quanta.log");

const readJson = file => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };
const config = { mode: "local", open: true, autoUpdate: true, ...readJson(configFile) };
// QUANTA_CLI lets the server offer "remember this way of sharing" (it saves `config mode`).
const env = { ...process.env, QUANTA_HOME: home, QUANTA_CLI: "1" };
let opts = {}, command = "start", extra = [], port, mode;

function ensureHome() {
  try { mkdirSync(home, { recursive: true }); }
  catch (error) { fail(`cannot write to ${home} (${error.code}). Set QUANTA_HOME to a folder you can write to.`); }
}

// Only commands that start something read the port and mode, so a bad saved or
// environment value never blocks `stop`, `status` or `config`.
function useSettings(previous) {
  const given = opts.port !== undefined;
  if (given && parsePort(opts.port) === null) fail(invalidPort(opts.port), USAGE);
  const raw = opts.port ?? previous?.port ?? config.port ?? (process.env.PORT || DEFAULT_PORT);
  if (parsePort(raw) === null) fail(invalidPort(raw));
  port = String(raw);
  env.PORT = port;
  mode = opts.mode ?? previous?.mode ?? config.mode;
  if (!["local", "share", "tunnel"].includes(mode)) fail(`unknown mode "${mode}" (use local, share or tunnel)`);
}

const dataDir = () => env.QUANTA_DATA ?? join(root, "data");

function run(script, scriptArgs = [], extraEnv = {}) {
  const child = spawn(process.execPath, [join(root, script), ...scriptArgs], {
    cwd: root, env: { ...env, ...extraEnv }, stdio: "inherit", windowsHide: true
  });
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
  child.on("error", error => { console.error(`quanta: ${error.message}`); process.exitCode = 1; });
  child.on("exit", (code, signal) => { process.exitCode = code ?? (signal ? 1 : 0); });
  return child;
}

function openBrowser(url) {
  const [cmd, cmdArgs] = process.platform === "win32" ? ["cmd", ["/c", "start", "", url]]
    : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  spawn(cmd, cmdArgs, { stdio: "ignore", detached: true, windowsHide: true }).on("error", () => {}).unref();
}

const sleep = ms => new Promise(done => setTimeout(done, ms));
async function fetchHealth(p) {
  try {
    const response = await fetch(`http://127.0.0.1:${p}/health`, { signal: AbortSignal.timeout(2000) });
    return response.ok ? await response.json() : null;
  } catch { return null; }
}
const healthy = async p => (await fetchHealth(p)) !== null;
const samePath = (a, b) => {
  const [x, y] = [a, b].map(path => process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path));
  return x === y;
};

async function requireFreePort() {
  if (!await portTaken(+port, env.HOST)) return;
  fail(await healthy(port) ? `something is already serving port ${port}. Stop it, or pick another port with --port.` : portInUse(port));
}

// Options that a running workspace cannot take on without a restart.
function requireSameOptions(current) {
  if (opts.port !== undefined && +opts.port !== current.port) {
    fail(`already running on port ${current.port}, not ${opts.port}. Run "quanta restart --port ${opts.port}" to switch.`);
  }
  if (opts.data && current.data && !samePath(opts.data, current.data)) {
    fail(`already running with data folder ${current.data}, not ${resolve(opts.data)}. Run "quanta restart --data <dir>" to switch.`);
  }
}
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; } };

function running() {
  const info = readJson(runFile);
  if (info?.pid && alive(info.pid)) return info;
  if (info) rmSync(runFile, { force: true });
  return null;
}

function killTree(pid) {
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  else {
    try { process.kill(-pid, "SIGTERM"); } catch { try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ } }
  }
}

async function printLinks(info) {
  const health = await fetchHealth(info.port);
  const url = `http://localhost:${info.port}`;
  const sharing = info.mode !== "local";
  const extraRows = info.ownerUrl ? [["Owner", `${info.ownerUrl}   (keep private)`]] : [];
  extraRows.push(["Logs", logFile]);
  console.log(`Quanta is running (${info.mode}, pid ${info.pid})`);
  for (const line of summaryLines({
    url, sharing, data: info.data, runtimes: health?.runtimes, extra: extraRows,
    shareUrls: info.publicUrl ? [info.publicUrl] : info.mode === "share" ? health?.lan ?? [] : [],
    next: [...nextSteps({ url, sharing }), "Stop it with: quanta stop"],
  })) console.log(`  ${line}`);
}

// The foreground runner: what the background process actually executes.
async function startForeground() {
  const other = running();
  if (other && other.pid !== process.pid) fail(`already running in the background (pid ${other.pid}). Run "quanta stop" first.`);
  await requireFreePort();
  ensureHome();
  writeFileSync(runFile, JSON.stringify({ pid: process.pid, port: +port, mode, startedAt: Date.now(), data: dataDir() }, null, 2));
  const cleanup = () => { if (readJson(runFile)?.pid === process.pid) rmSync(runFile, { force: true }); };
  process.on("exit", cleanup);
  // The server updates run.json when sharing is changed from the app.
  if (mode === "tunnel") return run("scripts/tunnel.mjs", [], { QUANTA_RUN_FILE: runFile });
  return run("server/index.mjs", mode === "share" ? ["--share"] : [], { QUANTA_RUN_FILE: runFile });
}

async function startBackground() {
  const open = opts.open ?? config.open;
  const existing = running();
  if (existing) {
    requireSameOptions(existing);
    if (opts.mode && opts.mode !== existing.mode) fail(`already running in ${existing.mode} mode. Run "quanta restart --${opts.mode}" to switch.`);
    await printLinks(existing);
    if (open) openBrowser(`http://localhost:${existing.port}`);
    return;
  }
  await requireFreePort();
  ensureHome();
  const log = openSync(logFile, "a");
  const logStart = statSync(logFile).size;
  const childArgs = [fileURLToPath(import.meta.url), "start", "--foreground", `--${mode}`, "--port", port];
  if (opts.data) childArgs.push("--data", resolve(opts.data));
  const child = spawn(process.execPath, childArgs, { cwd: root, env, detached: true, stdio: ["ignore", log, log], windowsHide: true });
  child.unref();
  closeSync(log);
  // Dots animate a terminal; a pipe or log file gets the one line.
  const dots = process.stdout.isTTY;
  process.stdout.write(mode === "tunnel" ? "Starting Quanta and opening a tunnel" : "Starting Quanta");
  // A tunnel needs cloudflared (maybe a download) and a hostname before the server starts.
  const deadline = Date.now() + (mode === "tunnel" ? 120000 : 30000);
  let info = null;
  while (Date.now() < deadline) {
    await sleep(400);
    if (dots) process.stdout.write(".");
    if (!alive(child.pid)) break;
    info = readJson(runFile);
    if (info && await healthy(port) && (mode !== "tunnel" || info.publicUrl)) break;
    info = null;
  }
  process.stdout.write("\n");
  if (!info) {
    killTree(child.pid);
    // Only this attempt's output: the log also keeps earlier runs.
    const lines = readFileSync(logFile).subarray(logStart).toString("utf8").trimEnd().split(/\r?\n/);
    const reason = lines.find(line => line.startsWith("quanta: "));
    if (reason) fail(reason.slice("quanta: ".length));
    fail(`workspace did not start. Last log lines:\n${lines.slice(-15).join("\n")}`);
  }
  await printLinks(info);
  if (open) openBrowser(`http://localhost:${port}`);
}

function stop(quiet = false) {
  const info = running();
  if (!info) { console.log("Quanta is not running."); return false; }
  killTree(info.pid);
  rmSync(runFile, { force: true });
  if (!quiet) console.log(`Stopped Quanta (pid ${info.pid}).`);
  return info;
}

// --------------------------------------------------------------------- update

const REPO = process.env.QUANTA_REPO ?? "real-kijmoshi/quanta";
const newer = (a, b) => {
  const [x, y] = [a, b].map(v => v.replace(/^v/, "").split(/[.-]/).map(n => parseInt(n, 10) || 0));
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
};

async function latestVersion(limit = 10000) {
  if (process.env.QUANTA_UPDATE_LATEST) return process.env.QUANTA_UPDATE_LATEST; // tests
  const response = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, { headers: { accept: "application/vnd.github+json", "user-agent": "quanta-cli" }, signal: AbortSignal.timeout(limit) });
  if (response.ok) return (await response.json()).tag_name.replace(/^v/, "");
  // The API is rate limited; the release page redirect carries the tag too.
  const page = await fetch(`https://github.com/${REPO}/releases/latest`, { redirect: "manual", signal: AbortSignal.timeout(limit) });
  const tag = page.headers.get("location")?.match(/\/tag\/v?([^/]+)$/)?.[1];
  if (!tag) throw new Error(`could not find the latest release (HTTP ${response.status})`);
  return tag;
}

function runChild(cmd, cmdArgs, options = {}) {
  return new Promise(done => {
    const child = spawn(cmd, cmdArgs, { stdio: "inherit", windowsHide: true, ...options });
    child.on("error", error => { console.error(`quanta: ${error.message}`); done(1); });
    child.on("exit", code => done(code ?? 1));
  });
}

async function update() {
  const ui = maintenanceUi("Update");
  let latest;
  try { latest = await ui.step("Check latest release", latestVersion); }
  catch (error) { fail(`update check failed: ${error.message}`); }
  const available = newer(latest, pkg.version);
  if (!available && !opts.force) { ui.note(`Quanta ${pkg.version} is up to date.\n`); return; }
  ui.note(available ? `Quanta ${latest} is available (you have ${pkg.version}).` : `Reinstalling Quanta ${latest}.`);
  ui.note(`Version   ${pkg.version} ${symbol.arrow} ${latest}`);
  ui.note(`Boards    ${dataDir()} (kept)`);
  if (opts.check) { ui.note("Install it with: quanta update\n"); return; }
  if (inCheckout) {
    ui.note("This is a source checkout. Update it with:  git pull && npm ci\n");
    return;
  }

  const installer = resolve(root) === resolve(home, "app");
  const was = running();
  const work = mkdtempSync(join(tmpdir(), "quanta-update-"));
  try {
    let file;
    if (installer) {
      file = await ui.step("Download installer", async () => {
        const script = process.platform === "win32" ? "install.ps1" : "install.sh";
        const response = await fetch(`https://github.com/${REPO}/releases/download/v${latest}/${script}`, { signal: AbortSignal.timeout(30000) });
        if (!response.ok) throw new Error(`could not download the ${latest} installer (HTTP ${response.status})`);
        const path = join(work, script);
        writeFileSync(path, Buffer.from(await response.arrayBuffer()));
        return path;
      });
    }
    // Keep the workspace available while checking and downloading the installer.
    if (was) await ui.step("Stop running workspace", async () => { stop(true); await waitForStop(was); });
    await ui.step("Install release and dependencies (this may take a minute)", async () => {
      if (installer) {
        const installEnv = { ...process.env, QUANTA_VERSION: latest, QUANTA_HOME: home };
        if (process.platform === "win32") {
          await runMaintenance("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", file], { cwd: work, env: installEnv });
        } else await runMaintenance("sh", [file], { cwd: work, env: installEnv });
      } else {
        await runMaintenance("npm", ["install", "-g", `https://github.com/${REPO}/releases/download/v${latest}/quanta.tgz`], { cwd: work, shell: process.platform === "win32" });
      }
    });
    await ui.step("Verify installed version", async () => {
      const actual = await runMaintenance(process.execPath, [join(root, "bin", "quanta.mjs"), "--version"], { cwd: work });
      if (actual !== latest) throw new Error(`expected ${latest}, found ${actual}`);
    });
    if (was) {
      await ui.step(`Restart workspace (${was.mode})`, async () => {
        const restartArgs = [join(root, "bin", "quanta.mjs"), `--${was.mode}`, "--no-open", "--no-ui", "--port", String(was.port)];
        if (was.data) restartArgs.push("--data", was.data);
        await runMaintenance(process.execPath, restartArgs, { cwd: tmpdir(), env: { ...env, QUANTA_SKIP_UPDATE: "1" } });
      });
    }
    ui.note(`Updated to Quanta ${latest}. Your boards were not touched.`);
    ui.note(was ? `Workspace ready at http://localhost:${was.port}\n` : "Start your workspace: quanta\n");
  } catch (error) {
    if (was) ui.note(`Start the installed version again with: quanta --${was.mode}`);
    console.error(`quanta: update failed: ${error.message}`);
    process.exitCode = 1;
  } finally { rmSync(work, { recursive: true, force: true }); }
}

async function waitForStop(info) {
  for (let i = 0; i < 100 && alive(info.pid); i++) await sleep(100);
  if (alive(info.pid)) throw new Error(`workspace ${info.pid} is still stopping; try again shortly`);
}

async function uninstall() {
  const ui = maintenanceUi("Uninstall");
  if (extra.length) fail(`unknown uninstall argument: ${extra[0]}`, USAGE);
  if (inCheckout) {
    if (!opts.dryRun) fail("this is a source checkout. Remove its directory yourself; no files were changed.");
    ui.note("This is a source checkout: uninstall would not remove anything.");
    ui.note("Preview only. Nothing was removed.\n");
    return;
  }
  const installer = resolve(root) === resolve(home, "app");
  let npmRoot;
  if (!installer) {
    npmRoot = await runMaintenance("npm", ["root", "-g"], { shell: process.platform === "win32" });
    if (resolve(root) !== resolve(npmRoot, pkg.name)) fail("this is not a managed or global npm installation. Remove it with the tool that installed it.");
  }
  const cli = join(root, "bin", "quanta.mjs");
  const binDirs = new Set([process.env.QUANTA_BIN, join(homedir(), ".local", "bin"), join(home, "bin"), ...(process.env.PATH ?? "").split(process.platform === "win32" ? ";" : ":")].filter(Boolean));
  const launchers = installer ? [...binDirs].map(dir => join(dir, process.platform === "win32" ? "quanta.cmd" : "quanta")).filter(file => ownsLauncher(file, cli)) : [];
  ui.note(`Remove    ${root}`);
  for (const file of launchers) ui.note(`Launcher  ${file}`);
  ui.note(`Keep      ${home} (boards, settings and backups)`);
  ui.note("Custom data folders and hosted Docker servers are kept.");
  if (opts.dryRun) { ui.note("Preview only. Nothing was removed.\n"); return; }
  if (!opts.yes) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) fail("not an interactive terminal. Run quanta uninstall --yes to confirm, or --dry-run to preview.");
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    let answer;
    try { answer = await prompt.question("\n  Uninstall Quanta? [y/N] "); } finally { prompt.close(); }
    if (!/^y(es)?$/i.test(answer.trim())) { ui.note("Cancelled. Nothing was removed.\n"); return; }
  }
  const was = running();
  if (was) await ui.step("Stop running workspace", async () => { stop(true); await waitForStop(was); });
  // Do not hold the installation directory open on Windows.
  process.chdir(tmpdir());
  if (installer) {
    if (process.platform === "win32" && launchers.includes(join(home, "bin", "quanta.cmd")) && readdirSync(join(home, "bin")).every(name => name === "quanta.cmd")) {
      await ui.step("Remove launcher from user PATH", async () => {
        const bin = join(home, "bin").replace(/'/g, "''");
        const script = `$bin = '${bin}'; $p = [Environment]::GetEnvironmentVariable('Path', 'User'); $parts = @($p -split ';' | Where-Object { $_.TrimEnd('\\') -ine $bin.TrimEnd('\\') }); [Environment]::SetEnvironmentVariable('Path', ($parts -join ';'), 'User')`;
        await runMaintenance("powershell", ["-NoProfile", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")]);
      });
    }
    await ui.step("Remove app and launchers", async () => {
      for (const file of launchers) removeLauncher(file, cli);
      rmSync(root, { recursive: true, force: true });
    });
  } else {
    await ui.step("Remove global npm package", () => runMaintenance("npm", ["uninstall", "-g", pkg.name], { shell: process.platform === "win32" }));
  }
  ui.note("Quanta uninstalled. Your boards and settings were kept.");
  if (process.platform === "win32") ui.note("Open a new terminal to refresh PATH.");
  ui.note("Reinstall Quanta anytime to use your boards again.\n");
}

// Before starting, install a newer release if there is one. Skipped while a
// workspace is already running, so nobody is disconnected (and a tunnel keeps
// its address); the check is cached and gives up quickly when offline.
// Resolves to true when the updated CLI has already run the command.
async function autoUpdate() {
  if (process.env.QUANTA_SKIP_UPDATE || config.autoUpdate === false || inCheckout || running()) return;
  const cacheFile = join(home, "update-check.json");
  let cached = readJson(cacheFile);
  if (!cached?.latest || Date.now() - cached.at > 6 * 3600e3) {
    try {
      cached = { at: Date.now(), latest: await latestVersion(3000) };
      ensureHome();
      writeFileSync(cacheFile, JSON.stringify(cached));
    } catch { return; }
  }
  if (!newer(cached.latest, pkg.version)) return;
  console.log(`Updating Quanta ${pkg.version} ${symbol.arrow} ${cached.latest} (turn this off with: quanta config autoupdate off)`);
  const self = fileURLToPath(import.meta.url);
  const code = await runChild(process.execPath, [self, "update"], { cwd: tmpdir(), env: { ...process.env, QUANTA_NO_UI: "1" } });
  if (code !== 0) { console.error("quanta: the update failed; starting the installed version."); return; }
  // Continue with the freshly installed code.
  process.exitCode = await runChild(process.execPath, [self, ...args], { cwd: process.cwd(), env: { ...process.env, QUANTA_SKIP_UPDATE: "1" } });
  return true;
}

async function dashboard(autoStart) {
  ensureHome();
  const { runTui } = await import("./tui.mjs");
  await runTui({
    pkg, home, runFile, logFile, configFile, env, readJson, alive, openBrowser, newer, latestVersion,
    cli: fileURLToPath(import.meta.url), port, mode, open: opts.open ?? config.open,
    data: opts.data ? resolve(opts.data) : null, autoStart, requestedMode: opts.mode,
  });
}

const notRunning = () => { console.log("Quanta is not running. Start it with: quanta"); process.exitCode = NOT_RUNNING; };

// The wizard passes its own options through, so find `setup` after any global
// options before handing the remaining arguments to it.
function setupArgs(argv) {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "setup") return argv.slice(i + 1);
    if (a === "-h" || a === "--help" || a === "-v" || a === "--version") return null;
    if (a === "-f" || Object.hasOwn(FLAGS, a)) continue;
    const name = a.startsWith("--") && a.includes("=") ? a.slice(0, a.indexOf("=")) : a;
    if (Object.hasOwn(VALUES, name)) { if (name === a) i++; continue; }
    return null;
  }
  return null;
}

async function main() {
  const setupRest = setupArgs(args);
  if (setupRest !== null) return setup(setupRest);
  const parsed = parseArgs(args);
  opts = parsed.opts;
  const [first, ...others] = parsed.rest;
  if (opts.help || first === "help") {
    const topic = first === "help" ? others[0] : first;
    const text = helpFor(topic);
    if (text === null) fail(`unknown command "${topic}". Run "quanta --help".`, USAGE);
    return console.log(text);
  }
  if (opts.version) return console.log(pkg.version);
  if (+process.versions.node.split(".")[0] < 22) fail(`this needs Node.js 22 or newer (found ${process.versions.node}).`);

  [command, extra] = [first ?? "start", others];
  if (command === "share" || command === "tunnel") { opts.mode ??= command; command = "start"; }
  if (command === "dashboard") command = "ui";
  if (!Object.hasOwn(COMMAND_HELP, command)) fail(`unknown command "${command}". Run "quanta --help".`, USAGE);
  if (command !== "backup" && parsed.rest.includes("--verify")) unknownOption("--verify");

  // The server runs from the install folder, so that is what a relative QUANTA_DATA means.
  if (opts.data) env.QUANTA_DATA = resolve(opts.data);
  else if (env.QUANTA_DATA) env.QUANTA_DATA = resolve(root, env.QUANTA_DATA);
  else if (!inCheckout) env.QUANTA_DATA = join(home, "data");

  // In a real terminal, plain `quanta` (and `quanta ui`) opens the dashboard.
  const interactive = process.stdin.isTTY && process.stdout.isTTY && opts.ui !== false && !process.env.QUANTA_NO_UI && !process.env.CI;

  switch (command) {
    case "ui": {
      if (!interactive) fail("the dashboard needs an interactive terminal. Try: quanta status");
      useSettings();
      const existing = running();
      if (existing) requireSameOptions(existing);
      await dashboard(false);
      break;
    }
    case "start": {
      useSettings();
      if (opts.foreground) {
        const server = await startForeground();
        const exited = () => server.exitCode !== null || server.signalCode !== null;
        if (opts.open ?? false) (async () => {
          for (let i = 0; i < 60 && !exited() && !(await healthy(port)); i++) await sleep(500);
          if (!exited()) openBrowser(`http://localhost:${port}`);
        })();
        break;
      }
      const existing = running();
      if (existing) requireSameOptions(existing);
      else await requireFreePort(); // before anything is written
      if (await autoUpdate()) break;
      if (interactive) await dashboard(true);
      else await startBackground();
      break;
    }
    case "stop":
      stop();
      break;
    case "restart": {
      const previous = running();
      if (!previous) return notRunning();
      // Same mode, port and data folder unless an option says otherwise.
      useSettings(previous);
      if (!opts.data && previous.data) env.QUANTA_DATA = opts.data = previous.data;
      // Do not stop a working server for a port that cannot be used.
      if (+port !== previous.port) await requireFreePort();
      stop();
      await waitForStop(previous);
      for (let i = 0; i < 20 && await portTaken(previous.port, env.HOST); i++) await sleep(100);
      opts.open ??= false;
      await startBackground();
      break;
    }
    case "status": {
      const info = running();
      if (!info) return notRunning();
      await printLinks(info);
      break;
    }
    case "open": {
      const info = running();
      if (!info) return notRunning();
      openBrowser(`http://localhost:${info.port}`);
      break;
    }
    case "logs": {
      if (!existsSync(logFile)) { console.log("No log yet."); break; }
      let printed = statSync(logFile).size;
      process.stdout.write(readFileSync(logFile, "utf8").split("\n").slice(-60).join("\n"));
      if (opts.follow) watchFile(logFile, { interval: 500 }, () => {
        const text = readFileSync(logFile);
        if (text.length > printed) process.stdout.write(text.subarray(printed));
        printed = text.length;
      });
      break;
    }
    case "config": {
      const [key, value] = extra;
      if (!key) { console.log(JSON.stringify(config, null, 2)); console.log(`(${configFile})`); break; }
      const next = { ...readJson(configFile) };
      if (key === "mode") {
        if (!["local", "share", "tunnel"].includes(value)) fail("usage: quanta config mode local|share|tunnel", USAGE);
        next.mode = value;
      } else if (key === "open") {
        if (!["on", "off", "true", "false"].includes(value)) fail("usage: quanta config open on|off", USAGE);
        next.open = value === "on" || value === "true";
      } else if (key === "autoupdate") {
        if (!["on", "off", "true", "false"].includes(value)) fail("usage: quanta config autoupdate on|off", USAGE);
        next.autoUpdate = value === "on" || value === "true";
      } else if (key === "port") {
        if (parsePort(value) === null) fail("usage: quanta config port <1-65535>", USAGE);
        next.port = +value;
      } else fail(`unknown setting "${key}" (mode, open, port, autoupdate)`, USAGE);
      ensureHome();
      writeFileSync(configFile, JSON.stringify(next, null, 2));
      console.log(`Saved: ${key} = ${key === "autoupdate" ? (next.autoUpdate ? "on" : "off") : next[key]}`);
      break;
    }
    case "uninstall":
      try { await uninstall(); }
      catch (error) { if (error instanceof CliError) throw error; fail(`uninstall failed: ${error.message}`); }
      break;
    case "update":
      await update();
      break;
    case "backup": {
      if (extra[0] === "--verify") {
        if (!extra[1]) fail("usage: quanta backup --verify <directory>", USAGE);
        run("scripts/backup.mjs", ["--verify", resolve(extra[1])]);
      } else {
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        run("scripts/backup.mjs", [resolve(extra[0] ?? join(home, "backups", stamp))]);
      }
      break;
    }
    case "markdown": {
      if (extra.length !== 1) fail("usage: quanta markdown <board.json>", USAGE);
      const [file] = extra;
      let source;
      try { source = readFileSync(file, "utf8"); }
      catch (error) { fail(`cannot read board export "${file}" (${error.code})`); }
      let board;
      try { board = JSON.parse(source.replace(/^\uFEFF/, "")); }
      catch { fail(`invalid JSON in board export "${file}"`, USAGE); }
      if (typeof board?.name !== "string" || !board.objects || typeof board.objects !== "object" || Array.isArray(board.objects)) {
        fail(`"${file}" is not a Quanta board export`, USAGE);
      }
      const { boardMarkdown } = await import("../client/src/markdown-export.js");
      process.stdout.write(boardMarkdown(board));
      break;
    }
    case "reset-password":
      if (!extra[0]) fail("usage: quanta reset-password <email>   (set QUANTA_AUTH=1 and QUANTA_PUBLIC_URL first)", USAGE);
      run("scripts/reset-password.mjs", [extra[0]]);
      break;
    case "doctor": {
      const data = dataDir();
      const tool = name => new Promise(done => {
        const probe = spawn(process.platform === "win32" ? "where" : "which", [name], { stdio: "ignore" });
        probe.on("error", () => done(false));
        probe.on("exit", code => done(code === 0));
      });
      const bundled = existsSync(join(home, "bin", process.platform === "win32" ? "cloudflared.exe" : "cloudflared"));
      console.log(`Quanta      ${pkg.version}`);
      console.log(`Node.js     ${process.versions.node} ok`);
      console.log(`Install     ${root}`);
      console.log(`Data        ${data}${existsSync(data) ? "" : " (created on first start)"}`);
      console.log(`Running     ${running() ? "yes" : "no"}`);
      console.log(`cloudflared ${await tool("cloudflared") || bundled ? "found" : "not found (downloaded automatically by quanta --tunnel)"}`);
      console.log(`claude CLI  ${await tool("claude") ? "found" : "not found (optional AI provider)"}`);
      console.log(`codex CLI   ${await tool("codex") ? "found" : "not found (optional AI provider)"}`);
      console.log(`ollama      ${await tool("ollama") ? "found" : "not found (optional local models)"}`);
      break;
    }
    case "version":
      console.log(pkg.version);
      break;
  }
}

try { await main(); }
catch (error) {
  console.error(`quanta: ${error.message}`);
  process.exitCode = error.exitCode ?? 1;
}
