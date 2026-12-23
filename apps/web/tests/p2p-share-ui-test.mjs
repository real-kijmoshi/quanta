// Drives the peer-to-peer sharing UI (client/src/p2p-share.js) through every
// controller state in a real browser: node tests/p2p-share-ui-test.mjs
// Screenshots go to $SHOTS_DIR (default: <tmp>/quanta-p2p-share-ui).
// Without Playwright and Chromium it prints SKIP and exits 0.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const home = process.env.HOME ?? "";
const shots = process.env.SHOTS_DIR || join(tmpdir(), "quanta-p2p-share-ui");

// The same search as tests/bench.mjs, plus the shared MCP install on this machine.
function resolvePlaywright() {
  const candidates = [];
  for (const name of ["playwright", "playwright-core"]) candidates.push(join(root, "node_modules", name));
  for (const npxRoot of [join(home, ".npm", "_npx")]) {
    if (!existsSync(npxRoot)) continue;
    for (const entry of readdirSync(npxRoot)) {
      for (const name of ["playwright", "playwright-core"]) candidates.push(join(npxRoot, entry, "node_modules", name));
    }
  }
  candidates.push(join(home, ".hermes", "mcp-packages", "node_modules", "playwright-core"));
  for (const dir of candidates) {
    if (!existsSync(join(dir, "package.json"))) continue;
    try {
      const mod = createRequire(join(dir, "package.json"))(dir);
      if (mod?.chromium) return mod.chromium;
    } catch { /* try next */ }
  }
  return null;
}

// The bundled build first, then any build in the Playwright cache, then system Chrome.
function chromiumExecutable(chromium) {
  try {
    const bundled = chromium.executablePath();
    if (bundled && existsSync(bundled)) return bundled;
  } catch { /* fall through */ }
  const cache = join(home, ".cache", "ms-playwright");
  if (existsSync(cache)) {
    for (const dir of readdirSync(cache).filter((name) => /^chromium-\d+$/.test(name)).sort().reverse()) {
      const binary = join(cache, dir, "chrome-linux64", "chrome");
      if (existsSync(binary)) return binary;
    }
  }
  return ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find(existsSync) ?? null;
}

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };

function serve() {
  const server = createServer(async (request, response) => {
    const path = normalize(decodeURIComponent(new URL(request.url, "http://x").pathname));
    const built = /^[\\/](app|shared)[\\/]/.test(path) ? join(root, "dist", "site") : root;
    const file = join(built, path === "/" ? "tests/fixtures/p2p-share.html" : path);
    if (!file.startsWith(root)) return response.writeHead(403).end();
    try {
      const body = await readFile(file);
      response.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": "no-store" }).end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

const chromium = resolvePlaywright();
const executablePath = chromium && chromiumExecutable(chromium);
if (!executablePath) {
  console.log(`SKIP p2p share UI: ${chromium ? "no Chromium executable" : "Playwright not found"}`);
  process.exit(0);
}

const server = await serve();
const base = `http://127.0.0.1:${server.address().port}/tests/fixtures/p2p-share.html`;
const browser = await chromium.launch({ executablePath, headless: true, args: ["--disable-dev-shm-usage"] });
mkdirSync(shots, { recursive: true });
let passed = 0;

async function step(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    console.error(`FAIL ${name}\n${error.stack}`);
    process.exitCode = 1;
  }
}

async function openPage({ viewport = { width: 1280, height: 800 }, theme = "", clock = false, reducedMotion = "no-preference" } = {}) {
  const context = await browser.newContext({ viewport, reducedMotion, permissions: ["clipboard-read", "clipboard-write"] });
  // Nothing leaves this machine, the web fonts included.
  await context.route(/^https?:\/\/(?!127\.0\.0\.1)/, (route) => route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  page.on("pageerror", (error) => { console.error(`page error: ${error.message}`); process.exitCode = 1; });
  if (clock) await page.clock.install();
  await page.goto(`${base}${theme ? `?theme=${theme}` : ""}`);
  await page.waitForSelector("html[data-ready='1']");
  return page;
}

const PEERS = [
  { id: "p2", name: "Grace Hopper", color: "#e5533d" },
  { id: "me", name: "Ada", color: "#5a67eb", you: true },
  { id: "p3", name: "Alan", color: "#1f9d60" },
];
const activeInside = (page, selector) => page.evaluate((s) => Boolean(document.querySelector(s)?.contains(document.activeElement)), selector);

// --------------------------------------------------------------------- pill

await step("status pill: hidden when off, then every state in plain words", async () => {
  const page = await openPage();
  const pill = page.locator(".p2p-pill");
  assert.equal(await page.locator(".p2p-pill-wrap").isHidden(), true);
  const cases = [
    [{ status: "connecting" }, "Connecting…", "Live sharing: Connecting to the relay…. Open sharing"],
    [{ status: "online", peers: PEERS.slice(1, 2) }, "Live", "Live sharing: Live with only you. Open sharing"],
    [{ status: "online", peers: PEERS }, "Live · 3", "Live sharing: Live with 3 people. Open sharing"],
    [{ status: "offline" }, "Offline", "Live sharing: Offline: retrying. Open sharing"],
  ];
  for (const [patch, text, label] of cases) {
    await page.evaluate((p) => fake.set(p), patch);
    assert.equal(await pill.textContent(), text);
    assert.equal(await pill.getAttribute("aria-label"), label);
  }
  // The live region speaks the last change, not the first paint.
  assert.equal(await page.locator(".p2p-pill-wrap [role=status]").textContent(), "Offline: retrying");
  // Without a "you" flag the list is the others, plus you.
  await page.evaluate(() => fake.set({ status: "online", peers: [{ id: "x", name: "Bo", color: "#d08a00" }] }));
  assert.equal(await pill.textContent(), "Live · 2");
  await page.evaluate(() => pill.dispose());
  assert.equal(await page.evaluate(() => fake.listenerCount()), 0);
  await page.context().close();
});

// ------------------------------------------------------------------- dialog

await step("share dialog: link, start, copy feedback, people and states", async () => {
  const page = await openPage();
  await page.evaluate(() => { fake.linkDelay = 150; });
  await page.click("#shareBtn");
  const dialog = page.locator("dialog.p2p-dialog");
  await dialog.waitFor();
  assert.equal(await dialog.locator("h2").textContent(), "Share “Physics revision”");
  assert.equal(await activeInside(page, "dialog.p2p-dialog"), true, "focus starts inside the dialog");
  assert.equal(await page.locator(".p2p-dialog .share-link .primary-btn").isDisabled(), true, "Copy waits for the link");
  await page.waitForFunction(() => document.querySelector(".p2p-dialog .share-link input").value.startsWith("https://"));
  const link = await page.inputValue(".p2p-dialog .share-link input");
  assert.match(link, /#p2p=secret1/);
  assert.deepEqual(await page.evaluate(() => fake.calls), ["inviteLink", "start"]);
  assert.equal(await page.evaluate(() => document.activeElement.textContent), "Copy link", "focus moves to Copy once the link exists");
  assert.equal(await page.locator(".p2p-state").textContent(), "Connecting to the relay…");
  assert.match(await dialog.textContent(), /Boards stay on each person's device\. Someone must keep this board open for newcomers to join\./);

  await page.keyboard.press("Enter");
  const status = page.locator(".p2p-dialog .copy-status").first();
  await page.waitForFunction(() => document.querySelector(".p2p-dialog .copy-status").textContent);
  assert.equal(await status.getAttribute("role"), "status");
  assert.equal(await status.textContent(), "Link copied.");
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), link);

  await page.evaluate((peers) => fake.set({ status: "online", peers }), PEERS);
  assert.equal(await page.locator(".p2p-state").textContent(), "Live with 3 people");
  const chips = await page.locator(".p2p-dialog .share-people .person").allTextContents();
  assert.deepEqual(chips, ["AAda (you)", "GHGrace Hopper", "AAlan"], "you first, then the others");
  assert.match(await page.locator('.person[data-peer="p2"]').getAttribute("style"), /--peer:#e5533d/);
  assert.equal(await page.locator(".p2p-dialog .share-people").getAttribute("aria-label"), "People on this board");

  await page.evaluate(() => fake.set({ status: "offline" }));
  assert.equal(await page.locator(".p2p-state").textContent(), "Offline: retrying");
  assert.match(await dialog.textContent(), /Reconnecting\. Who else is here is unknown right now\./);
  await page.evaluate(() => fake.set({ status: "online", peers: [{ id: "me", name: "Ada", color: "#5a67eb", you: true }] }));
  assert.equal(await page.locator(".p2p-state").textContent(), "Live with only you");
  assert.match(await dialog.textContent(), /Only you are here right now\./);

  await page.click("text=Stop sharing");
  assert.equal(await page.locator(".p2p-state").textContent(), "Not shared live yet");
  assert.equal(await page.locator("text=Stop sharing").isHidden(), true);
  await page.context().close();
});

await step("share dialog: focus trap, Escape and focus return", async () => {
  const page = await openPage();
  await page.evaluate(() => fake.set({ status: "online" }));
  await page.click(".p2p-pill");
  await page.waitForFunction(() => document.querySelector(".p2p-dialog .share-link input")?.value);
  for (let i = 0; i < 12; i += 1) {
    await page.keyboard.press("Tab");
    assert.equal(await activeInside(page, "dialog.p2p-dialog"), true, `Tab ${i + 1} stays inside`);
  }
  for (let i = 0; i < 12; i += 1) {
    await page.keyboard.press("Shift+Tab");
    assert.equal(await activeInside(page, "dialog.p2p-dialog"), true, `Shift+Tab ${i + 1} stays inside`);
  }
  await page.keyboard.press("Escape");
  await page.waitForSelector("dialog.p2p-dialog", { state: "detached" });
  assert.equal(await page.evaluate(() => document.activeElement.classList.contains("p2p-pill")), true, "focus returns to the pill");
  assert.equal(await page.evaluate(() => fake.listenerCount()), 2, "the dialog unsubscribed; only the pill listens");
  await page.context().close();
});

await step("share dialog: Reset link asks first and makes a new link", async () => {
  const page = await openPage();
  await page.click("#shareBtn");
  await page.waitForFunction(() => document.querySelector(".p2p-dialog .share-link input")?.value);
  const before = await page.inputValue(".p2p-dialog .share-link input");
  await page.click(".p2p-reset button");
  const confirm = page.locator("dialog.p2p-confirm");
  await confirm.waitFor();
  assert.match(await confirm.textContent(), /Old links stop working for new people/);
  assert.equal(await page.evaluate(() => document.activeElement.textContent), "Cancel", "Cancel takes focus");
  await page.keyboard.press("Escape");
  await confirm.waitFor({ state: "detached" });
  assert.equal(await page.locator("dialog.p2p-dialog").count(), 1, "Escape closes only the confirmation");
  assert.equal(await page.evaluate(() => document.activeElement.textContent), "Reset link", "focus returns to Reset link");
  assert.equal(await page.evaluate(() => fake.calls.includes("resetLink")), false);

  await page.click(".p2p-reset button");
  await page.click("dialog.p2p-confirm .solid-btn.danger");
  await page.waitForFunction((old) => document.querySelector(".p2p-dialog .share-link input").value !== old, before);
  assert.match(await page.inputValue(".p2p-dialog .share-link input"), /#p2p=secret2/);
  assert.match(await page.locator(".p2p-dialog .copy-status").first().textContent(), /New link ready/);
  await page.context().close();
});

await step("share dialog: a failed link says so", async () => {
  const page = await openPage();
  await page.evaluate(() => { fake.linkError = "The relay could not be reached."; });
  await page.click("#shareBtn");
  await page.waitForFunction(() => document.querySelector(".p2p-dialog .form-error")?.textContent);
  assert.equal(await page.locator(".p2p-dialog .form-error").first().textContent(), "The relay could not be reached.");
  assert.equal(await page.locator(".p2p-dialog .share-link .primary-btn").first().isDisabled(), true);
  assert.equal(await page.evaluate(() => fake.calls.includes("start")), false, "no link, no start");
  await page.context().close();
});

await step("share dialog: relay setting validates ws: and wss:", async () => {
  const page = await openPage();
  await page.click("#shareBtn");
  await page.click(".p2p-advanced summary");
  const input = page.locator(".p2p-relay input");
  const error = page.locator(".p2p-relay .form-error");
  const warning = page.locator(".p2p-relay .p2p-warning");
  const save = async (value) => {
    await input.fill(value);
    await input.press("Enter");
  };
  await save("https://relay.example.com/signal");
  assert.match(await error.textContent(), /starts with wss:\/\//);
  assert.equal(await input.getAttribute("aria-invalid"), "true");
  assert.equal(await page.evaluate(() => document.activeElement.closest(".p2p-relay") !== null), true);
  await save("not a url");
  assert.match(await error.textContent(), /Enter a full address/);
  await save("ws://relay.example.com/signal");
  assert.equal(await error.textContent(), "");
  assert.equal(await warning.isVisible(), true);
  assert.match(await warning.textContent(), /only works with a relay on this computer \(localhost\)/);
  await save("ws://localhost:8787/signal");
  assert.equal(await warning.isVisible(), false);
  await save("wss://relay.example.com/signal");
  assert.equal(await page.locator(".p2p-relay .copy-status").textContent(), "Relay saved. New connections use it.");
  await save("");
  assert.equal(await page.locator(".p2p-relay .copy-status").textContent(), "Using the default relay.");
  const calls = await page.evaluate(() => fake.calls.filter((call) => call.startsWith("setRelayUrl")));
  assert.deepEqual(calls, ["setRelayUrl:ws://relay.example.com/signal", "setRelayUrl:ws://localhost:8787/signal", "setRelayUrl:wss://relay.example.com/signal", "setRelayUrl:"]);
  // Enter in the relay field saves; it must not close the dialog.
  assert.equal(await page.locator("dialog.p2p-dialog").count(), 1);
  await page.context().close();
});

// -------------------------------------------------------------- guest side

await step("guest waiting: board name, hint after 15 seconds, Cancel and Escape", async () => {
  const page = await openPage({ clock: true });
  await page.evaluate(() => {
    globalThis.cancelled = 0;
    globalThis.waiting = share.showGuestWaiting({ boardName: "Physics revision", onCancel: () => { globalThis.cancelled += 1; } });
  });
  const box = page.locator("dialog.p2p-waiting");
  assert.equal(await box.locator("h2").textContent(), "Joining “Physics revision”");
  assert.equal(await page.locator(".p2p-wait").getAttribute("role"), "status");
  assert.equal(await page.locator(".p2p-wait-hint").isHidden(), true);
  assert.equal(await page.evaluate(() => document.activeElement.textContent), "Cancel");
  await page.clock.runFor(14_000);
  assert.equal(await page.locator(".p2p-wait-hint").isHidden(), true, "no hint before 15 seconds");
  await page.clock.runFor(1_500);
  assert.equal(await page.locator(".p2p-wait-hint").textContent(), "Ask the person who invited you to open the board.");
  assert.equal(await page.locator(".p2p-wait-hint").isVisible(), true);
  await page.keyboard.press("Escape");
  await box.waitFor({ state: "detached" });
  assert.equal(await page.evaluate(() => globalThis.cancelled), 1, "Escape cancels");

  await page.evaluate(() => { globalThis.waiting = share.showGuestWaiting({ onCancel: () => { globalThis.cancelled += 1; } }); });
  assert.equal(await page.locator("dialog.p2p-waiting h2").textContent(), "Joining a shared board");
  await page.click("dialog.p2p-waiting .sheet-actions button");
  assert.equal(await page.evaluate(() => globalThis.cancelled), 2, "Cancel cancels");

  await page.evaluate(() => { globalThis.waiting = share.showGuestWaiting({ boardName: "B", onCancel: () => { globalThis.cancelled += 1; } }); });
  await page.evaluate(() => globalThis.waiting.close());
  await page.waitForSelector("dialog.p2p-waiting", { state: "detached" });
  assert.equal(await page.evaluate(() => globalThis.cancelled), 2, "close() from the caller is not a cancel");
  await page.context().close();
});

await step("guest name: Enter joins, empty asks again, Escape and Skip give null", async () => {
  const page = await openPage();
  const ask = (suggested) => page.evaluate((s) => { globalThis.answer = share.askGuestName({ suggested: s }); }, suggested);
  await ask("Ada");
  assert.equal(await page.evaluate(() => document.activeElement.value), "Ada", "the field has focus and the suggestion");
  await page.keyboard.type("Lovelace");
  await page.keyboard.press("Enter");
  assert.equal(await page.evaluate(() => globalThis.answer), "Lovelace");

  await ask("");
  await page.keyboard.press("Enter");
  assert.equal(await page.locator("dialog.p2p-name .form-error").textContent(), "Enter a name, or choose Skip.");
  assert.equal(await page.locator("dialog.p2p-name input").getAttribute("aria-invalid"), "true");
  await page.keyboard.type("  Grace Brewster Murray Hopper of the Navy  ");
  await page.keyboard.press("Enter");
  assert.equal((await page.evaluate(() => globalThis.answer)).length <= 32, true);

  await ask("Ada");
  await page.keyboard.press("Escape");
  assert.equal(await page.evaluate(() => globalThis.answer), null);
  await ask("Ada");
  await page.click("dialog.p2p-name >> text=Skip");
  assert.equal(await page.evaluate(() => globalThis.answer), null);
  await page.context().close();
});

await step("reduced motion stills the spinner and the connecting dot", async () => {
  const page = await openPage({ reducedMotion: "reduce" });
  await page.evaluate(() => { fake.set({ status: "connecting" }); share.showGuestWaiting({ boardName: "B" }); });
  const names = await page.evaluate(() => [".p2p-spinner", ".p2p-pill .p2p-dot"].map((s) => getComputedStyle(document.querySelector(s)).animationName));
  assert.deepEqual(names, ["none", "none"]);
  await page.context().close();
});

// --------------------------------------------------------------- screenshots

await step("screenshots at 1280x800 and 390x844 in light and dark", async () => {
  const saved = [];
  for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
    for (const theme of ["", "studio"]) {
      const tag = `${viewport.width}x${viewport.height}-${theme || "light"}`;
      const page = await openPage({ viewport, theme, clock: true });
      await page.evaluate((peers) => fake.set({ status: "online", peers }), PEERS);
      await page.click("#shareBtn");
      await page.waitForFunction(() => document.querySelector(".p2p-dialog .share-link input")?.value);
      await page.click(".p2p-advanced summary");
      await page.fill(".p2p-relay input", "ws://relay.example.com/signal");
      await page.press(".p2p-relay input", "Enter");
      await page.click(".p2p-dialog .share-link .primary-btn");
      await page.screenshot({ path: join(shots, `share-${tag}.png`), animations: "disabled" });
      await page.keyboard.press("Escape");
      await page.waitForSelector("dialog", { state: "detached" });

      await page.evaluate(() => fake.set({ status: "offline" }));
      await page.screenshot({ path: join(shots, `pill-offline-${tag}.png`), clip: { x: 0, y: 0, width: viewport.width, height: 64 }, animations: "disabled" });

      await page.evaluate(() => { share.showGuestWaiting({ boardName: "Physics revision" }); });
      await page.clock.runFor(16_000);
      await page.screenshot({ path: join(shots, `waiting-${tag}.png`), animations: "disabled" });
      await page.keyboard.press("Escape");
      await page.waitForSelector("dialog", { state: "detached" });

      await page.evaluate(() => { share.askGuestName({ suggested: "Ada" }); });
      await page.screenshot({ path: join(shots, `name-${tag}.png`), animations: "disabled" });
      saved.push(tag);
      await page.context().close();
    }
  }
  console.log(`  screenshots in ${shots} (${saved.join(", ")})`);
});

await browser.close();
server.close();
console.log(`${passed} checks passed${process.exitCode ? ", some failed" : ""}`);
