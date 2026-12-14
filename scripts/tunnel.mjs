#!/usr/bin/env node
// Start the whiteboard behind a Cloudflare quick tunnel: `quanta --tunnel`.
// Uses cloudflared from PATH, or downloads it into ~/.quanta/bin on first use.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { findCloudflared, INSTALL_HINT, openTunnel } from "./cloudflared.mjs";

const port = Number(process.env.PORT ?? 4173);
const ownerToken = randomBytes(32).toString("base64url");
const runFile = process.env.QUANTA_RUN_FILE;

function recordLinks(links) {
  if (!runFile) return;
  let current = {};
  try { current = JSON.parse(readFileSync(runFile, "utf8")); } catch { /* first write */ }
  writeFileSync(runFile, JSON.stringify({ ...current, ...links }, null, 2));
}

let binary;
try {
  binary = await findCloudflared({
    onDownload: (asset, binDir) => console.log(`Downloading cloudflared (${asset}) into ${binDir} ${process.stdout.isTTY ? "…" : "..."}`),
  });
} catch (error) {
  console.error(`quanta: ${error.message}`);
  console.error(INSTALL_HINT);
  process.exit(1);
}

// 1. Open the tunnel first, so we learn its random hostname before the server starts.
let tunnel;
try {
  // cloudflared is chatty; only pass errors through.
  tunnel = await openTunnel({ port, binary, onLine: (line) => { if (/\bERR\b|error/i.test(line)) process.stderr.write(`${line}\n`); } });
} catch (error) {
  console.error(`quanta: ${error.message}`);
  process.exit(1);
}

const publicUrl = tunnel.url;
const ownerUrl = `${publicUrl}/#owner=${ownerToken}`;
console.log(`\nPublic URL: ${publicUrl}`);
console.log(`Owner URL:  ${ownerUrl}`);
console.log(`\nOpen the Owner URL to manage the workspace from another device. To let a friend in, open a board and use Share ${process.stdout.isTTY ? "→" : ">"} Create invite link; the bare Public URL only shows a private page.\n`);
recordLinks({ publicUrl, ownerUrl });

// 2. Start the server, allowing exactly this tunnel hostname and recognizing
//    the private owner link so the operator keeps owner access through the tunnel.
const server = spawn(process.execPath, [fileURLToPath(new URL("../server/index.mjs", import.meta.url))], {
  stdio: ["inherit", "inherit", "inherit", "ipc"],
  env: { ...process.env, HOST: "127.0.0.1", QUANTA_ALLOWED_HOSTS: tunnel.hostname, QUANTA_OWNER_TOKEN: ownerToken, QUANTA_TUNNEL_URL: publicUrl, QUANTA_TUNNEL_CHILD: "1" },
});

// The Share dialog can end the tunnel while the server keeps running.
let shared = true;
server.on("message", (message) => {
  if (message?.type !== "quanta:stop-tunnel") return;
  shared = false;
  tunnel.stop();
  console.log("Stopped sharing over the internet. Quanta keeps running.");
});
const stop = () => { server.kill(); tunnel.stop(); process.exit(0); };
server.on("exit", (code) => { tunnel.stop(); process.exit(code ?? 0); });
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
tunnel.closed.then((code) => {
  if (!shared) return;
  console.error("cloudflared exited");
  server.kill();
  process.exit(code ?? 1);
});
