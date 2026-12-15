// Find (or download) cloudflared and open a Cloudflare quick tunnel to a local
// port. Used by scripts/tunnel.mjs (`quanta --tunnel`) and by the running server
// when the owner shares over the internet from the Share dialog.

import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { Resolver } from "node:dns/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const INSTALL_HINT = "Install cloudflared manually: winget install Cloudflare.cloudflared · brew install cloudflared · https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/";

export const quantaHome = (env = process.env) => env.QUANTA_HOME ?? join(homedir(), ".quanta");

function onPath(name) {
  return spawnSync(process.platform === "win32" ? "where" : "which", [name], { stdio: "ignore", windowsHide: true }).status === 0;
}

// cloudflared publishes a plain binary for Windows and Linux, and a .tgz for macOS.
function releaseAsset() {
  const arch = { x64: "amd64", arm64: "arm64", arm: "arm", ia32: "386" }[process.arch];
  if (process.platform === "win32") return `cloudflared-windows-${arch === "386" ? "386" : "amd64"}.exe`;
  if (process.platform === "darwin") return `cloudflared-darwin-${arch === "arm64" ? "arm64" : "amd64"}.tgz`;
  if (process.platform === "linux" && arch) return `cloudflared-linux-${arch}`;
  return null;
}

/** QUANTA_CLOUDFLARED, then PATH, then ~/.quanta/bin, then a download into it. */
export async function findCloudflared({ home = quantaHome(), signal, onDownload = () => {} } = {}) {
  const chosen = process.env.QUANTA_CLOUDFLARED;
  if (chosen) {
    if (!existsSync(chosen)) throw new Error(`QUANTA_CLOUDFLARED points to a missing file: ${chosen}`);
    return chosen;
  }
  if (onPath("cloudflared")) return "cloudflared";
  const binDir = join(home, "bin");
  const local = join(binDir, process.platform === "win32" ? "cloudflared.exe" : "cloudflared");
  if (existsSync(local)) return local;
  const asset = releaseAsset();
  if (!asset) throw new Error(`No cloudflared build for ${process.platform}/${process.arch}. Install it yourself and retry.`);
  onDownload(asset, binDir);
  let response, bytes;
  try {
    response = await fetch(`https://github.com/cloudflare/cloudflared/releases/latest/download/${asset}`, { signal });
    if (response.ok) bytes = Buffer.from(await response.arrayBuffer());
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error("cloudflared download failed. Check your internet connection.");
  }
  if (!response.ok) throw new Error(`cloudflared download failed (HTTP ${response.status}).`);
  mkdirSync(binDir, { recursive: true });
  if (asset.endsWith(".tgz")) {
    const archive = join(binDir, "cloudflared.tgz");
    writeFileSync(archive, bytes);
    const untar = spawnSync("tar", ["-xzf", archive, "-C", binDir], { stdio: "inherit" });
    rmSync(archive, { force: true });
    if (untar.status !== 0) throw new Error("Could not unpack cloudflared.");
  } else {
    writeFileSync(`${local}.part`, bytes);
    renameSync(`${local}.part`, local);
  }
  if (process.platform !== "win32") chmodSync(local, 0o755);
  return local;
}

// cloudflared applies any config.yml it finds (~/.cloudflared, /etc/cloudflared)
// to quick tunnels too, and the rules of somebody's named tunnel answer 404 for
// ours. So it always gets a config of our own (not empty, which it logs as ERR).
function quickTunnelConfig() {
  const home = quantaHome();
  mkdirSync(home, { recursive: true });
  const file = join(home, "quick-tunnel.yml");
  writeFileSync(file, "no-autoupdate: true\n");
  return file;
}

async function zoneServers() {
  const resolver = new Resolver({ timeout: 2000, tries: 2 });
  const names = await resolver.resolveNs("trycloudflare.com");
  resolver.setServers((await Promise.all(names.map((name) => resolver.resolve4(name)))).flat());
  return resolver;
}

/**
 * Cloudflare reports a tunnel before its name is in DNS, sometimes by half a
 * minute, and opening the link in that gap fails for another minute because the
 * failure is cached. Wait for the name, asking the zone's own servers so that
 * our asking caches nothing. A network that does not let us ask is not waited on.
 */
export async function waitForName(hostname, { resolver, stopped = () => false, timeout = 45000, interval = 700 } = {}) {
  const deadline = Date.now() + timeout;
  let unanswered = 0;
  try {
    resolver ??= await zoneServers();
  } catch { return false; }
  while (!stopped() && Date.now() < deadline) {
    try {
      await resolver.resolve4(hostname);
      return true;
    } catch (error) {
      if (error.code !== "ENOTFOUND" && error.code !== "ENODATA" && ++unanswered >= 3) return false;
    }
    await new Promise((done) => setTimeout(done, interval));
  }
  return false;
}

// How long to wait for cloudflared to say it is connected once it has a name.
const CONNECT_WAIT = 20000;

/**
 * Start a quick tunnel to 127.0.0.1:port. Resolves once cloudflared names the
 * public hostname, is connected and the name resolves, so the link works when it
 * is handed out;
 * with `closed` (exit code) and `stop()`. Aborting `signal` stops it. `timeout` of 0 waits for as long as cloudflared keeps running.
 */
export function openTunnel({ port, binary, signal, onLine, timeout = 0 }) {
  // A script stands in for cloudflared in tests.
  const script = /\.[cm]?js$/i.test(binary);
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("Sharing was cancelled."));
    const args = ["tunnel", "--config", quickTunnelConfig(), "--url", `http://127.0.0.1:${port}`, "--no-autoupdate"];
    const child = spawn(script ? process.execPath : binary, script ? [binary, ...args] : args, { windowsHide: true });
    const closed = new Promise((done) => child.once("exit", (code) => done(code)));
    const stop = () => { child.kill(); };
    let settled = false, lastError = "", link = null, connected = false, confirming = false, grace = null;
    const ready = async () => {
      if (settled || confirming) return;
      confirming = true;
      clearTimeout(grace);
      // A stand-in's made-up name never appears in DNS.
      if (!script) await waitForName(link.hostname, { stopped: () => settled });
      if (settled) return; // cancelled, or cloudflared exited meanwhile
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      resolve(link);
    };
    const fail = (message) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      stop();
      reject(new Error(message));
    };
    const timer = timeout ? setTimeout(() => fail(`Cloudflare did not answer in time. ${lastError}`.trim()), timeout) : null;
    signal?.addEventListener("abort", () => { stop(); fail("Sharing was cancelled."); }, { once: true });
    const onOutput = (data) => {
      const text = data.toString();
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        if (/\bERR\b|error/i.test(line)) lastError = line.trim().slice(0, 200);
        onLine?.(line);
      }
      // cloudflared also mentions its own api.trycloudflare.com endpoint.
      const match = text.match(/https:\/\/(?!api\.)([a-z0-9-]+\.trycloudflare\.com)/);
      if (match && !link && !settled) {
        link = { url: `https://${match[1]}`, hostname: match[1], child, closed, stop };
        clearTimeout(timer);
        grace = setTimeout(ready, CONNECT_WAIT);
      }
      if (/Registered tunnel connection/.test(text)) connected = true;
      if (link && connected) ready();
    };
    child.stdout.on("data", onOutput);
    child.stderr.on("data", onOutput);
    child.on("error", (error) => fail(`could not start cloudflared: ${error.message}`));
    child.on("exit", () => fail(`cloudflared exited before the link was ready. ${lastError}`.trim()));
  });
}
