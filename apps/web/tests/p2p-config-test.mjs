// Network configuration for peer-to-peer: node tests/p2p-config-test.mjs
// Unit checks run in Node; the probe and the network watcher need a browser and are skipped without one.
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_ICE_SERVERS, iceServers, probeConnectivity, relayUrl, watchNetwork } from "../dist/site/app/src/p2p-config.js";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
let count = 0;
async function test(name, run) {
  await run();
  count += 1;
  console.log(`  ok  ${name}`);
}

// ------------------------------------------------------------------- fakes

const page = (url = "https://quanta.example/app/") => new URL(url);
const doc = (tags = {}) => ({
  querySelector(selector) {
    const content = tags[/name="([^"]+)"/.exec(selector)?.[1]];
    return content === undefined ? null : { content };
  },
});
const encode = (value) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");
const withQuery = (query) => page(`https://quanta.example/app/?${new URLSearchParams(query)}`);

await test("Pages uses the managed relay and respects saved overrides", () => {
  const location = page("https://quanta.kijmoshi.xyz/app/");
  assert.equal(relayUrl({ location, document: doc() }), "wss://quanta-relay.kijmoshi.xyz/signal");
  const stored = "wss://custom.example/signal";
  assert.equal(relayUrl({ location, document: doc(), stored }), stored);
});

// ------------------------------------------------------------------- relay

await test("relay: ?signal=, then the saved setting, then the meta tag, then this host", () => {
  const document = doc({ "quanta-signal": "wss://meta.example/signal" });
  const stored = "wss://stored.example/signal";
  const location = withQuery({ signal: "wss://query.example/signal" });
  assert.equal(relayUrl({ location, document, stored }), "wss://query.example/signal");
  assert.equal(relayUrl({ location: page(), document, stored }), stored);
  assert.equal(relayUrl({ location: page(), document }), "wss://meta.example/signal");
  assert.equal(relayUrl({ location: page(), document: doc() }), "wss://quanta.example/signal");
  assert.equal(relayUrl({ location: page("http://localhost:8080/app/"), document: doc() }), "wss://localhost:8080/signal");
});

await test("relay: anything but ws(s) is skipped", () => {
  const bad = ["https://evil.example/signal", "http://evil.example", "javascript:alert(1)", "data:text/plain,x",
    "/signal", "relay.example", "wss://", "wss://relay.example/signal#part", "   ", ""];
  for (const value of bad) {
    const location = withQuery({ signal: value });
    assert.equal(relayUrl({ location, document: doc(), stored: value }), "wss://quanta.example/signal", JSON.stringify(value));
    assert.equal(relayUrl({ location, document: doc(), stored: "wss://ok.example/signal" }), "wss://ok.example/signal");
  }
  assert.equal(relayUrl({ location: page(), document: doc({ "quanta-signal": "https://x.example" }), stored: 42 }), "wss://quanta.example/signal");
});

await test("relay: ws: is refused on an https page that is not on this machine", () => {
  const stored = "ws://relay.example/signal";
  assert.equal(relayUrl({ location: page(), document: doc(), stored }), "wss://quanta.example/signal");
  assert.equal(relayUrl({ location: page(), document: doc(), stored: "ws://localhost:8787/signal" }), "wss://quanta.example/signal");
  const lookalike = page("https://localhost.evil.example/app/");
  assert.equal(relayUrl({ location: lookalike, document: doc(), stored }), "wss://localhost.evil.example/signal");
  for (const url of ["https://localhost/app/", "https://127.0.0.1:8443/", "https://[::1]/", "http://192.168.1.4:8080/app/"]) {
    assert.equal(relayUrl({ location: page(url), document: doc(), stored }), stored, url);
  }
});

await test("relay: works with no arguments outside a browser", () => {
  assert.equal(relayUrl(), "wss://localhost/signal");
});

// ------------------------------------------------------------------- ICE

const stun = (name) => [{ urls: `stun:${name}.example:3478` }];
const turn = [{
  urls: ["turn:t.example:3478", "turn:t.example:3478?transport=tcp", "turns:t.example:5349?transport=tcp"],
  username: "1900000000",
  credential: "c2VjcmV0+/=",
}];

await test("ice: ?ice=, then the saved setting, then the meta tag, then the defaults", () => {
  const document = doc({ "quanta-ice": JSON.stringify(stun("meta")) });
  const location = withQuery({ ice: encode(stun("query")) });
  assert.deepEqual(iceServers({ location, document, stored: stun("stored") }), stun("query"));
  assert.deepEqual(iceServers({ location: page(), document, stored: stun("stored") }), stun("stored"));
  assert.deepEqual(iceServers({ location: page(), document, stored: JSON.stringify(stun("stored")) }), stun("stored"));
  assert.deepEqual(iceServers({ location: page(), document }), stun("meta"));
  assert.deepEqual(iceServers({ location: page(), document: doc() }), DEFAULT_ICE_SERVERS);
  assert.deepEqual(DEFAULT_ICE_SERVERS.map((server) => server.urls), ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"]);
});

await test("ice: TURN entries, other encodings of a good list, and an empty list", () => {
  const location = withQuery({ ice: encode(turn) });
  assert.deepEqual(iceServers({ location, document: doc() }), turn);
  const padded = withQuery({ ice: `${encode([{ urls: "stun:[2001:db8::1]:3478" }]).replace(/=+$/, "")}` });
  assert.deepEqual(iceServers({ location: padded, document: doc() }), [{ urls: "stun:[2001:db8::1]:3478" }]);
  const unicode = [{ ...turn[0], credential: "héslo-✓" }];
  assert.deepEqual(iceServers({ location: withQuery({ ice: encode(unicode) }), document: doc() }), unicode);
  assert.deepEqual(iceServers({ location: withQuery({ ice: encode([]) }), document: doc(), stored: stun("stored") }), []);
});

await test("ice: only the fields WebRTC needs are passed on", () => {
  const stored = [{ urls: "stun:a.example", username: "u", credential: "c", extra: true }];
  assert.deepEqual(iceServers({ location: page(), document: doc(), stored }), [{ urls: "stun:a.example" }]);
});

await test("ice: a malformed ?ice= value falls through to the next source", () => {
  const bad = [
    "", "!!!", "a", "e30", "abc+/=", encode("not json"), encode("{"), encode("null"), encode("7"), encode({ urls: "stun:a.example" }),
    encode([null]), encode(["stun:a.example"]), encode([{}]), encode([{ urls: [] }]), encode([{ urls: 3 }]),
    encode([{ urls: "https://a.example" }]), encode([{ urls: "stun:" }]), encode([{ urls: "stun://a.example" }]),
    encode([{ urls: "stun:a.example:99999" }]), encode([{ urls: "stun:a.example?transport=udp" }]),
    encode([{ urls: "turn:a.example?transport=sctp", username: "u", credential: "c" }]),
    encode([{ urls: "turn:a.example" }]), encode([{ urls: "turn:a.example", username: "u" }]),
    encode([{ urls: "turn:a.example", username: "", credential: "c" }]),
    encode([...stun("fine"), { urls: "nonsense" }]),
  ];
  for (const value of bad) {
    const location = withQuery({ ice: value });
    assert.deepEqual(iceServers({ location, document: doc(), stored: stun("stored") }), stun("stored"), value);
  }
});

await test("ice: a bad saved setting or meta tag is skipped too", () => {
  const location = page();
  assert.deepEqual(iceServers({ location, document: doc({ "quanta-ice": JSON.stringify(stun("meta")) }), stored: "{" }), stun("meta"));
  assert.deepEqual(iceServers({ location, document: doc({ "quanta-ice": "oops" }), stored: { urls: "stun:a.example" } }), DEFAULT_ICE_SERVERS);
});

await test("ice: the defaults are copies, and the functions work outside a browser", async () => {
  const list = iceServers();
  list[0].urls = "stun:changed.example";
  assert.equal(iceServers()[0].urls, "stun:stun.cloudflare.com:3478");
  assert.deepEqual(await probeConnectivity([]), { kind: "none" });
  watchNetwork(() => assert.fail("nothing can change here"))();
});

// ------------------------------------------------------------------- browser

function resolvePlaywright() {
  const home = process.env.HOME || process.env.USERPROFILE || "";
  const localAppData = process.env.LOCALAPPDATA || join(home, "AppData", "Local");
  const dirs = [join(root, "node_modules")];
  for (const npxRoot of [join(localAppData, "npm-cache", "_npx"), join(home, ".npm", "_npx")]) {
    try { dirs.push(...readdirSync(npxRoot).map((entry) => join(npxRoot, entry, "node_modules"))); } catch { /* no cache */ }
  }
  dirs.push("/home/t3dev/.hermes/mcp-packages/node_modules");
  for (const base of dirs) {
    for (const name of ["playwright", "playwright-core"]) {
      const dir = join(base, name);
      if (!existsSync(join(dir, "package.json"))) continue;
      try {
        const mod = createRequire(join(dir, "package.json"))(dir);
        if (mod?.chromium) return mod.chromium;
      } catch { /* try next */ }
    }
  }
  return null;
}

/** Downloaded builds, newest first: the one this Playwright expects may not be the one installed. */
function cachedBuilds() {
  const cache = join(process.env.HOME ?? "", ".cache", "ms-playwright");
  let names = [];
  try { names = readdirSync(cache).filter((name) => /^chromium-\d+$/.test(name)); } catch { return []; }
  return names.sort().reverse().map((name) => join(cache, name, "chrome-linux64", "chrome"));
}

function chromiumExecutable(chromium) {
  try {
    const bundled = chromium.executablePath();
    if (bundled && existsSync(bundled)) return bundled;
  } catch { /* fall back to other builds */ }
  const programs = [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA].filter(Boolean);
  const paths = process.platform === "win32"
    ? programs.flatMap((base) => [join(base, "Google", "Chrome", "Application", "chrome.exe"), join(base, "Microsoft", "Edge", "Application", "msedge.exe")])
    : process.platform === "darwin"
      ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium"]
      : [...cachedBuilds(), "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  return paths.find((candidate) => existsSync(candidate)) ?? null;
}

const chromium = resolvePlaywright();
const executablePath = chromium && chromiumExecutable(chromium);
if (!executablePath) {
  console.log(`SKIP browser checks: no ${chromium ? "Chromium" : "Playwright"} found`);
  console.log(`${count} unit checks passed; browser checks not run`);
  process.exit(0);
}

const moduleSource = await readFile(join(root, "client", "src", "p2p-config.js"));
const server = createServer((req, res) => {
  const isModule = req.url === "/p2p-config.js";
  res.setHeader("content-type", isModule ? "text/javascript" : "text/html");
  res.end(isModule ? moduleSource : "<!doctype html><title>p2p-config</title>");
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const browser = await chromium.launch({ executablePath, headless: true });
try {
  const context = await browser.newContext();
  const tab = await context.newPage();
  await tab.goto(`http://127.0.0.1:${server.address().port}/`);
  await tab.evaluate(async () => { window.net = await import("/p2p-config.js"); });

  await test("browser: with no ICE servers the probe reports host", async () => {
    assert.deepEqual(await tab.evaluate(() => window.net.probeConnectivity([], { timeoutMs: 5000 })), { kind: "host" });
  });

  await test("browser: servers that WebRTC refuses give none, not an exception", async () => {
    assert.deepEqual(await tab.evaluate(() => window.net.probeConnectivity([{ urls: "nonsense" }])), { kind: "none" });
  });

  await test("browser: every list iceServers accepts, RTCPeerConnection accepts too", async () => {
    await tab.evaluate((list) => new RTCPeerConnection({ iceServers: list }).close(),
      iceServers({ location: page(), document: doc(), stored: [...turn, { urls: "stuns:s.example:5349" }, { urls: "stun:[::1]:3478" }] }));
  });

  await test("browser: an unanswered server still ends at the timeout", async () => {
    // 192.0.2.1 is reserved for documentation: nothing answers there.
    const elapsed = await tab.evaluate(async () => {
      const start = performance.now();
      await window.net.probeConnectivity([{ urls: "stun:192.0.2.1:3478" }], { timeoutMs: 500 });
      return performance.now() - start;
    });
    assert.ok(elapsed < 3000, `took ${elapsed} ms`);
  });

  const seen = () => tab.evaluate(() => window.seen.splice(0));
  const waitFor = (reason) => tab.waitForFunction((wanted) => window.seen.some((event) => event.reason === wanted), reason, { timeout: 5000 });

  await test("browser: watchNetwork fires on offline and online", async () => {
    await tab.evaluate(() => {
      window.seen = [];
      window.stop = window.net.watchNetwork((event) => window.seen.push(event));
    });
    await context.setOffline(true);
    await waitFor("offline");
    assert.ok((await seen()).some((event) => event.reason === "offline" && event.online === false));
    await context.setOffline(false);
    await waitFor("online");
    assert.ok((await seen()).some((event) => event.reason === "online" && event.online === true));
  });

  await test("browser: watchNetwork fires when the page becomes visible, not when it hides", async () => {
    await seen();
    const show = (state) => tab.evaluate((value) => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => value });
      document.dispatchEvent(new Event("visibilitychange"));
    }, state);
    await show("hidden");
    assert.deepEqual(await seen(), []);
    await show("visible");
    assert.deepEqual(await seen(), [{ reason: "visible", online: true }]);
  });

  await test("browser: unsubscribing stops the calls", async () => {
    await tab.evaluate(() => {
      window.stop();
      window.stop();
    });
    await seen();
    await context.setOffline(true);
    await tab.waitForFunction(() => !navigator.onLine);
    await context.setOffline(false);
    await tab.waitForFunction(() => navigator.onLine);
    await tab.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    assert.deepEqual(await seen(), []);
  });
} finally {
  await browser.close();
  server.close();
}
console.log(`${count} checks passed`);
