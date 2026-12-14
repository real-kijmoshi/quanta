// Startup checks and wording shared by the server and the CLI. No dependencies,
// so it can run before anything is loaded or written.
import { connect } from "node:net";

export const DEFAULT_PORT = 4173;
export const parsePort = value => /^\d+$/.test(String(value)) && +value >= 1 && +value <= 65535 ? +value : null;

const probeHost = host => !host || host === "0.0.0.0" ? "127.0.0.1" : host === "::" ? "::1" : host;

// Binding alone can succeed next to a listener on another address (Windows,
// macOS), so also see whether anything answers on the port.
export function portTaken(port, host, timeout = 300) {
  return new Promise(done => {
    const socket = connect({ port, host: probeHost(host) });
    const finish = taken => { socket.destroy(); done(taken); };
    socket.setTimeout(timeout, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

export const portInUse = port => `port ${port} is already in use. Stop what is using it, or pick another port with --port or PORT.`;
export const invalidPort = value => `invalid port "${value}". Use a number from 1 to 65535.`;

const UNWRITABLE = ["EACCES", "EPERM", "EROFS", "ENOTDIR", "EEXIST", "ENOSPC"];
const lowerFirst = text => text.charAt(0).toLowerCase() + text.slice(1);

/** One actionable line for anything that stops the server from starting. */
export function startupError(error, { port, host, data }) {
  if (error.code === "EADDRINUSE") return portInUse(port);
  if (error.syscall === "listen" && error.code === "EACCES") return `not allowed to listen on port ${port}. Pick another port with --port or PORT.`;
  if (error.code === "EADDRNOTAVAIL" || error.code === "ENOTFOUND") return `cannot listen on "${host}". Check the HOST environment variable.`;
  if (error.code === "QUANTA_LOCKED") {
    return `this workspace is already open in Quanta process ${error.pid} (data folder ${data}). Use that server, or choose another folder with --data or QUANTA_DATA.`;
  }
  if (UNWRITABLE.includes(error.code) && error.path?.startsWith(data)) {
    return `cannot write to the data folder ${data} (${error.code}). Fix it, or choose another folder with --data or QUANTA_DATA.`;
  }
  return `could not start: ${lowerFirst(String(error.message).split("\n")[0])}`;
}

/** The host people should type. Wildcard and loopback binds are all "localhost". */
export const displayHost = host => ["", "127.0.0.1", "0.0.0.0", "::", "::1", "localhost"].includes(host) ? "localhost"
  : host.includes(":") ? `[${host}]` : host;

const LANGUAGES = { javascript: "JavaScript", node: "JavaScript", python: "Python" };
export const codeLanguages = runtimes => [...new Set(Object.entries(runtimes ?? {}).filter(([, ok]) => ok).map(([key]) => LANGUAGES[key] ?? key))];

/** The "where is everything" block printed after a start and by `quanta status`. */
export function summaryLines({ url, sharing = false, shareUrls = [], data, boards, runtimes, assistant, extra = [], next = [] }) {
  const rows = [["App", url], ["MCP endpoint", `${url}/mcp`]];
  if (sharing) rows.push(...(shareUrls.length ? shareUrls : ["no network address found"]).map(address => ["Share", address]));
  if (data) rows.push(["Data", boards === undefined ? data : `${data} (${boards} ${boards === 1 ? "board" : "boards"})`]);
  if (runtimes) rows.push(["Code cards", codeLanguages(runtimes).join(", ")]);
  if (assistant) rows.push(["Assistant", assistant]);
  rows.push(...extra, ...next.map((step, i) => [i ? "" : "Next", step]));
  return rows.map(([label, value]) => `${label.padEnd(14)}${value}`);
}

export function nextSteps({ url, sharing, hosted }) {
  if (hosted) return [`Open ${url} and sign in.`];
  return [`Open ${url} in your browser.`, sharing
    ? "Let others in: open a board, then Share > Create invite link."
    : "Collaborate with: quanta --share (your network) or quanta --tunnel (the internet)."];
}
