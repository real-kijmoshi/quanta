// Who can reach this server, and changing that while it runs: this computer only,
// the local network (as --share), or a Cloudflare quick tunnel (as --tunnel).
// The HTTP server supplies `rebind`; the owner drives this through /api/sharing.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { findCloudflared, INSTALL_HINT, openTunnel, quantaHome } from "../scripts/cloudflared.mjs";

export const isWildcard = (host) => host === "0.0.0.0" || host === "::";
const MODES = ["local", "lan", "tunnel"];
// The names `quanta config mode` and run.json use.
const CLI_MODE = { local: "local", lan: "share", tunnel: "tunnel" };
const refuse = (status, message) => Object.assign(new Error(message), { status });
const readJson = (file) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };

export function createSharing({ port, bindHost, rebind, lanUrls, disconnectHost }) {
  const env = process.env;
  const home = quantaHome(env);
  const configFile = join(home, "config.json");
  // `quanta --tunnel` runs us as a child of scripts/tunnel.mjs, which owns cloudflared.
  const parented = env.QUANTA_TUNNEL_CHILD === "1" && typeof process.send === "function";
  // HOST, or a tunnel somebody else set up, is the operator's decision.
  const fixed = !parented && (env.HOST !== undefined || Boolean(env.QUANTA_TUNNEL_URL));
  let tunnel = env.QUANTA_TUNNEL_URL ? {
    url: env.QUANTA_TUNNEL_URL,
    hostname: new URL(env.QUANTA_TUNNEL_URL).hostname,
    stop: () => { if (parented && process.connected) process.send({ type: "quanta:stop-tunnel" }); },
  } : null;
  let busy = null, phase = null, error = null, abort = null;

  const mode = () => (tunnel ? "tunnel" : isWildcard(bindHost()) ? "lan" : "local");
  // Only a start through the `quanta` command reads its saved default.
  const canRemember = env.QUANTA_CLI === "1";

  const allowHost = (hostname, allowed) => {
    const hosts = new Set((env.QUANTA_ALLOWED_HOSTS ?? "").split(",").filter(Boolean));
    if (allowed) hosts.add(hostname);
    else hosts.delete(hostname);
    env.QUANTA_ALLOWED_HOSTS = [...hosts].join(",");
  };

  function stopTunnel() {
    if (!tunnel) return;
    const old = tunnel;
    tunnel = null;
    delete env.QUANTA_TUNNEL_URL;
    allowHost(old.hostname, false);
    old.stop();
    disconnectHost(old.hostname);
  }

  /** `quanta status` and `quanta restart` describe the workspace from run.json. */
  function record() {
    const file = env.QUANTA_RUN_FILE;
    const current = file && readJson(file);
    if (!current) return;
    const next = { ...current, mode: CLI_MODE[mode()], publicUrl: tunnel?.url, ownerUrl: tunnel ? current.ownerUrl : undefined };
    try { writeFileSync(file, JSON.stringify(next, null, 2)); }
    catch (issue) { console.error(`quanta: could not update ${file}: ${issue.message}`); }
  }

  /** remember: true saves this mode as the default, false forgets it, undefined leaves it. */
  function save(value, remember) {
    if (!canRemember || remember === undefined) return;
    const config = readJson(configFile) ?? {};
    if (remember) config.mode = CLI_MODE[value];
    else if (config.mode === CLI_MODE[value]) config.mode = "local";
    else return;
    try {
      mkdirSync(home, { recursive: true });
      writeFileSync(configFile, JSON.stringify(config, null, 2));
    } catch (issue) { throw refuse(500, `Could not save the setting in ${configFile} (${issue.code}).`); }
  }

  async function startTunnel(signal) {
    phase = "Preparing Cloudflare";
    let opened;
    try {
      const binary = await findCloudflared({ home, signal, onDownload: () => { phase = "Downloading cloudflared (first time only)"; } });
      phase = "Asking Cloudflare for a link";
      opened = await openTunnel({ port, binary, signal, timeout: 60000 });
    } catch (issue) {
      if (signal.aborted) return false;
      throw new Error(`Could not share over the internet. ${issue.message.replace(/\.?$/, ".")} ${INSTALL_HINT}, then restart Quanta and try again. Sharing on your network does not need it.`);
    }
    tunnel = opened;
    env.QUANTA_TUNNEL_URL = opened.url;
    allowHost(opened.hostname, true);
    opened.closed.then(() => {
      if (tunnel !== opened) return;
      stopTunnel();
      error = "The internet link closed. Share again to get a new one.";
      record();
    });
    await rebind("127.0.0.1"); // one way of sharing at a time
    return true;
  }

  async function apply(next, remember, signal) {
    try {
      if (next === "tunnel") {
        if (!(await startTunnel(signal))) return;
      } else {
        await rebind(next === "lan" ? "0.0.0.0" : "127.0.0.1");
        if (next === "lan" && !lanUrls().length) {
          await rebind("127.0.0.1");
          throw new Error("No network connection found. Join Wi-Fi or plug in a cable, then try again.");
        }
        stopTunnel();
      }
      record();
      save(next, remember);
    } catch (issue) {
      error = issue.message;
    } finally {
      busy = phase = abort = null;
    }
  }

  return {
    tunnelUrl: () => tunnel?.url ?? null,
    status() {
      const current = mode();
      return {
        mode: current,
        url: tunnel?.url ?? lanUrls()[0] ?? null,
        busy,
        phase,
        error,
        reason: fixed ? "This server's address was chosen when it was started (HOST or QUANTA_TUNNEL_URL). Change sharing there." : null,
        canRemember,
        remembered: current !== "local" && readJson(configFile)?.mode === CLI_MODE[current],
      };
    },
    /** Resolves when done, except for a tunnel, which carries on in the background. */
    async change({ mode: next, remember }) {
      if (!MODES.includes(next)) throw refuse(400, "Choose local, lan or tunnel.");
      if (remember !== undefined && typeof remember !== "boolean") throw refuse(400, "remember must be true or false.");
      if (fixed) throw refuse(409, this.status().reason);
      if (busy) {
        if (busy === "tunnel" && next === "local") return abort.abort(); // Cancel
        throw refuse(409, "Sharing is already changing. Try again in a moment.");
      }
      error = null;
      if (next === mode()) return save(next, remember);
      busy = next;
      abort = new AbortController();
      const done = apply(next, remember, abort.signal);
      if (next !== "tunnel") await done;
    },
    /** A tunnel we started must not outlive the server. */
    close() {
      abort?.abort();
      if (!parented) tunnel?.stop();
    },
  };
}
