// The server under test: the Quanta Rust binary. Provider addresses point at a
// closed port so a run never reaches the network; a test's own env values still win.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stopServer } from "./stop-server.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const exe = process.platform === "win32" ? "quanta.exe" : "quanta";
const candidates = process.env.QUANTA_BIN
  ? [process.env.QUANTA_BIN]
  : [join(root, "target", "release", exe), join(root, "target", "debug", exe)];
export const binary = candidates.find((path) => existsSync(path));
if (!binary) {
  throw new Error(`No Quanta binary found. Build it with cargo, or set QUANTA_BIN. Tried: ${candidates.join(", ")}`);
}

const closedPort = () => new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.once("error", reject);
  probe.listen(0, "127.0.0.1", () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});
const dead = `http://127.0.0.1:${await closedPort()}`;

// Never the real ~/.quanta: a test run must not touch this computer's own workspace.
const home = mkdtempSync(join(tmpdir(), "quanta-parity-home-"));
process.once("exit", () => rmSync(home, { recursive: true, force: true }));

export function launch({ env = {}, stdio = ["ignore", "pipe", "pipe"], cwd, detached = false } = {}) {
  const merged = { ...process.env, ...env };
  if (!env.QUANTA_HOME) merged.QUANTA_HOME = home;
  merged.OLLAMA_HOST ??= dead;
  merged.QUANTA_COMPATIBLE_URL ??= `${dead}/v1`;
  merged.ANTHROPIC_BASE_URL ??= dead;
  merged.QUANTA_OPENROUTER_URL ??= dead;
  merged.QUANTA_OPENAI_URL ??= dead;
  // A failing stand-in for cloudflared must not send a test to the real second service.
  merged.QUANTA_TUNNEL_SERVICE ??= "cloudflare";
  // The binary has no IPC channel: a stdin line asks it to shut down.
  merged.QUANTA_STDIN_CONTROL = "1";
  const io = stdio.map((value, index) => (index === 0 ? "pipe" : value)).filter((value) => value !== "ipc");
  // "__serve" is the bare server that `quanta start` supervises.
  return spawn(binary, ["__serve"], {
    cwd, detached, env: merged, stdio: io, windowsHide: true,
  });
}

export function stop(child) {
  const closed = child.exitCode !== null || child.signalCode !== null
    ? Promise.resolve(child.exitCode)
    : new Promise((resolve) => child.once("close", resolve));
  return stopServer(child, closed);
}
