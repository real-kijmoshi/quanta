// The on-device board library in a real browser: the version 1 upgrade, trash,
// backup files, browser restarts, two tabs at once, and failing storage.
// Run: node tests/local-library-test.mjs (prints SKIP without a Chromium).
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

function resolvePlaywright() {
  const candidates = ["playwright", "playwright-core"].map((name) => join(root, "node_modules", name));
  const localAppData = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
  for (const npx of [join(localAppData, "npm-cache", "_npx"), join(homedir(), ".npm", "_npx")]) {
    if (!existsSync(npx)) continue;
    for (const entry of readdirSync(npx)) {
      for (const name of ["playwright", "playwright-core"]) candidates.push(join(npx, entry, "node_modules", name));
    }
  }
  candidates.push(join(homedir(), ".hermes", "mcp-packages", "node_modules", "playwright-core"));
  for (const dir of candidates) {
    if (!existsSync(join(dir, "package.json"))) continue;
    try {
      const mod = createRequire(join(dir, "package.json"))(dir);
      if (mod?.chromium) return mod.chromium;
    } catch { /* try next */ }
  }
  return null;
}

function chromiumExecutable(chromium) {
  const paths = [];
  try { paths.push(chromium.executablePath()); } catch { /* fall back to installed browsers */ }
  const cache = join(homedir(), ".cache", "ms-playwright");
  if (existsSync(cache)) {
    for (const entry of readdirSync(cache).filter((name) => /^chromium-\d+$/.test(name))) {
      paths.push(join(cache, entry, "chrome-linux64", "chrome"), join(cache, entry, "chrome-linux", "chrome"));
    }
  }
  paths.push(
    "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    join(process.env.PROGRAMFILES ?? "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
  );
  return paths.find((path) => path && existsSync(path)) ?? null;
}

const chromium = resolvePlaywright();
const executablePath = chromium && chromiumExecutable(chromium);
if (!executablePath) {
  console.log("SKIP: no Playwright or Chromium found; the local library was not tested");
  process.exit(0);
}

// Only the modules under test, at the same relative paths as in the app.
const server = createServer(async (request, response) => {
  const path = new URL(request.url, "http://local").pathname;
  if (path === "/") return response.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>library</title>");
  const match = /^\/(app\/src|shared)\/([\w-]+\.js)$/.exec(path);
  if (!match) return response.writeHead(404).end();
  response.writeHead(200, { "content-type": "text/javascript" }).end(await readFile(join(root, "dist", "site", match[1], basename(match[2]))));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}/`;

const load = (page) => page.evaluate(async () => {
  globalThis.lib = await import("/app/src/local-library.js");
  globalThis.cache = await import("/app/src/local-cache.js");
  // What a call rejected with, as plain data.
  globalThis.rejection = (promise) => promise.then(
    () => null,
    (error) => ({ code: error.code ?? null, kept: error.kept ?? null, message: error.message }),
  );
  globalThis.raw = (store, mode, work) => new Promise((resolve, reject) => {
    const open = indexedDB.open("quanta-local");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const transaction = db.transaction(store, mode);
      const request = work(transaction.objectStore(store));
      transaction.oncomplete = () => { db.close(); resolve(request?.result); };
      transaction.onabort = () => { db.close(); reject(transaction.error); };
    };
  });
  globalThis.makeBoard = (id, updatedAt = Date.now(), extra = {}) => ({
    id, name: id, folderId: null, rev: 1, updatedAt, strokes: {}, deleted: {}, settings: { background: "dots" },
    objects: { n1: { id: "n1", type: "note", x: 1, y: 2, w: 10, h: 10, text: id, props: {}, updatedAt } },
    ...extra,
  });
});

async function openPage(context) {
  const page = await context.newPage();
  page.on("pageerror", (error) => { throw error; });
  await page.goto(base);
  await load(page);
  return page;
}

const reload = async (page) => { await page.reload(); await load(page); };

const pass = (text) => console.log(`PASS: ${text}`);
const profile = await mkdtemp(join(tmpdir(), "quanta-library-test-"));
const browser = await chromium.launch({ executablePath });
let persistent;

async function scenario(run) {
  const context = await browser.newContext();
  try { await run(context); }
  finally { await context.close(); }
}

try {
  // ------------------------------------------------ upgrade and restart
  persistent = await chromium.launchPersistentContext(profile, { executablePath });
  let page = await persistent.newPage();
  await page.goto(base);
  const image = `data:image/png;base64,${"iVBORw0KGgo".repeat(2000)}`;
  const version1 = await page.evaluate(async (src) => {
    const boards = [
      { id: "b_plan", name: "Plan", rev: 4, updatedAt: 5000, deleted: { gone: 1 }, strokes: {}, custom: { kept: true },
        objects: { i: { id: "i", type: "image", props: { src }, updatedAt: 5000 } } },
      { id: "b_notes", name: "Old title", objects: {}, strokes: {}, deleted: {}, settings: { notesNotebook: true } },
    ];
    localStorage.setItem("quanta:renames", JSON.stringify({ b_notes: "Lecture notes" }));
    localStorage.setItem("quanta:cache:workspace", JSON.stringify({ folders: [], boards: [{ id: "b_notes", name: "Listed", updatedAt: 4000 }] }));
    localStorage.setItem("quanta:cache:board:b_legacy", JSON.stringify({ id: "b_legacy", name: "From localStorage", updatedAt: 3000, objects: {}, strokes: {}, deleted: {} }));
    // Exactly the database earlier versions created.
    await new Promise((resolve, reject) => {
      const open = indexedDB.open("quanta-local", 1);
      open.onupgradeneeded = () => open.result.createObjectStore("boards");
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const transaction = open.result.transaction("boards", "readwrite");
        for (const board of boards) transaction.objectStore("boards").put(board, board.id);
        transaction.oncomplete = () => { open.result.close(); resolve(); };
      };
    });
    return boards;
  }, image);
  await load(page);

  const upgraded = await page.evaluate(async () => ({
    list: await lib.listBoards(),
    plan: await cache.readCachedBoard("b_plan"),
    notes: await lib.loadBoard("b_notes"),
    missing: await lib.loadBoard("nope"),
    undefinedId: await cache.readCachedBoard(undefined),
    database: await new Promise((resolve) => {
      const open = indexedDB.open("quanta-local");
      open.onsuccess = () => { resolve({ version: open.result.version, stores: [...open.result.objectStoreNames] }); open.result.close(); };
    }),
    leftover: localStorage.getItem("quanta:cache:board:b_legacy"),
  }));
  assert.deepEqual(upgraded.database, { version: 2, stores: ["boards", "meta", "trash"] });
  assert.deepEqual(upgraded.list.map((row) => [row.id, row.name, row.kind, row.updatedAt]),
    [["b_plan", "Plan", "board", 5000], ["b_notes", "Lecture notes", "notebook", 4000], ["b_legacy", "From localStorage", "board", 3000]]);
  assert.deepEqual(Object.keys(upgraded.list[0]).sort(), ["bytes", "id", "kind", "name", "updatedAt"]);
  assert.ok(upgraded.list[0].bytes > image.length, "bytes counts images");
  assert.deepEqual(upgraded.plan, version1[0], "an existing record is unchanged, unknown fields included");
  assert.equal(upgraded.notes.name, "Lecture notes");
  assert.equal(upgraded.missing, null);
  assert.equal(upgraded.undefinedId, null);
  assert.equal(upgraded.leftover, null, "the legacy snapshot moved into the library");
  pass("version 1 database upgrades to version 2 with its boards, names and legacy snapshots");

  const touched = await page.evaluate(async () => {
    const reads = [];
    const originals = {};
    for (const name of ["get", "getAll", "openCursor"]) {
      originals[name] = IDBObjectStore.prototype[name];
      IDBObjectStore.prototype[name] = function (...args) { reads.push(this.name); return originals[name].apply(this, args); };
    }
    await lib.listBoards();
    Object.assign(IDBObjectStore.prototype, originals);
    return reads;
  });
  assert.deepEqual(touched, ["meta"], "listing reads the index, never the boards");
  pass("listBoards() reads only the index in meta");

  const before = await page.evaluate(async () => {
    await lib.saveBoard(makeBoard("b_new", 9000));
    return { list: await lib.listBoards(), board: await lib.loadBoard("b_new") };
  });
  await persistent.close();
  persistent = await chromium.launchPersistentContext(profile, { executablePath });
  page = await openPage(persistent);
  const after = await page.evaluate(async () => ({ list: await lib.listBoards(), board: await lib.loadBoard("b_new") }));
  assert.deepEqual(after, before);
  pass("boards and the index survive a browser restart");

  // ------------------------------------------------ rename, trash, expiry
  await scenario(async (context) => {
    const first = await openPage(context);
    const second = await openPage(context);
    const result = await first.evaluate(async () => {
      await lib.saveBoard(makeBoard("b1", 1000));
      await lib.saveBoard(makeBoard("b2", 2000));
      const stale = await lib.loadBoard("b1");
      const renamed = await lib.renameBoard("b1", "  Renamed  ");
      // A tab that loaded the board before the rename saves its own copy.
      await lib.saveBoard({ ...stale, updatedAt: Date.now() });
      const name = (await lib.loadBoard("b1")).name;
      const missing = await rejection(lib.renameBoard("nope", "x"));
      return { renamed: renamed.name, name, listed: (await lib.listBoards()).find((row) => row.id === "b1").name, missing };
    });
    assert.deepEqual([result.renamed, result.name, result.listed], ["Renamed", "Renamed", "Renamed"]);
    assert.equal(result.missing.code, "missing");
    pass("rename updates board and index, and a stale tab cannot undo it");

    const open = await second.evaluate(async () => { globalThis.held = await lib.loadBoard("b1"); return held.id; });
    assert.equal(open, "b1");
    await first.evaluate(async () => { await lib.deleteBoard("b1"); });
    const stale = await second.evaluate(async () => {
      held.objects.n1 = { ...held.objects.n1, text: "typed after delete", updatedAt: Date.now() };
      held.updatedAt = Date.now();
      return {
        error: await rejection(lib.saveBoard(held)),
        cached: await cache.cacheBoard(held),
        board: await lib.loadBoard("b1"),
        ids: (await lib.listBoards()).map((row) => row.id),
        fallback: localStorage.getItem("quanta:cache:board:b1"),
      };
    });
    assert.deepEqual([stale.error.code, stale.error.kept, stale.cached], ["trashed", true, true]);
    assert.equal(stale.board, null);
    assert.deepEqual(stale.ids, ["b2"]);
    assert.equal(stale.fallback, null);
    const restored = await first.evaluate(async () => {
      const trash = await lib.listTrash();
      const board = await lib.restoreBoard("b1");
      return { trash, board, ids: (await lib.listBoards()).map((row) => row.id).sort(), after: await lib.listTrash(), gone: await lib.deleteBoard("nope") };
    });
    assert.deepEqual(restored.trash.map((row) => [row.id, row.name]), [["b1", "Renamed"]]);
    assert.equal(restored.board.objects.n1.text, "typed after delete", "edits made after deleting are kept in the trash copy");
    assert.deepEqual(restored.ids, ["b1", "b2"]);
    assert.deepEqual(restored.after, []);
    assert.equal(restored.gone, false);
    pass("delete moves to trash, another tab cannot revive it, restore brings the latest edits back");

    await first.evaluate(async () => {
      await lib.deleteBoard("b1");
      await lib.deleteBoard("b2");
      const day = 24 * 60 * 60 * 1000;
      const keys = await raw("trash", "readonly", (store) => store.getAllKeys());
      const items = await raw("trash", "readonly", (store) => store.getAll());
      await raw("trash", "readwrite", (store) => {
        items.forEach((item, i) => store.put({ ...item, deletedAt: Date.now() - (item.id === "b1" ? 31 : 29) * day }, keys[i]));
      });
    });
    await second.close();
    await reload(first);
    const purged = await first.evaluate(async () => ({
      listed: (await lib.listTrash()).map((row) => row.id),
      stored: (await raw("trash", "readonly", (store) => store.getAll())).map((item) => item.id),
    }));
    assert.deepEqual(purged, { listed: ["b2"], stored: ["b2"] });
    pass("trash older than 30 days is purged on open");
  });

  // ------------------------------------------------ backup and import
  await scenario(async (context) => {
    const page = await openPage(context);
    const exported = await page.evaluate(async (src) => {
      await lib.saveBoard(makeBoard("b_img", 1000, { custom: 1, objects: { i: { id: "i", type: "image", props: { src }, updatedAt: 1000 } } }));
      await lib.saveBoard(makeBoard("b_text", 2000, { name: "Zażółć ∑" }));
      await lib.saveBoard(makeBoard("b_trash", 100));
      await lib.deleteBoard("b_trash");
      const blob = await lib.exportLibrary();
      return { type: blob.type, text: await blob.text(), boards: [await lib.loadBoard("b_img"), await lib.loadBoard("b_text")] };
    }, image);
    const library = JSON.parse(exported.text);
    assert.equal(exported.type, "application/json");
    assert.deepEqual([library.format, library.version], ["quanta-library", 1]);
    assert.deepEqual(library.boards, exported.boards, "every board, not the trash");

    const other = await browser.newContext();
    try {
      const fresh = await openPage(other);
      const imported = await fresh.evaluate(async (text) => {
        const file = () => new File([JSON.stringify({ ...JSON.parse(text), madeBy: "the future" })], "library.json");
        const first = await lib.importLibrary(file());
        const second = await lib.importLibrary(file());
        return { first, second, boards: [await lib.loadBoard("b_img"), await lib.loadBoard("b_text")], trash: await lib.listTrash() };
      }, exported.text);
      assert.deepEqual(imported.first, { added: 2, updated: 0, skipped: 0 });
      assert.deepEqual(imported.second, { added: 0, updated: 0, skipped: 2 });
      assert.deepEqual(imported.boards, exported.boards);
      assert.deepEqual(imported.trash, []);
    } finally { await other.close(); }
    pass("export and import round trip, images included, on an empty library");

    const merged = await page.evaluate(async (text) => {
      const library = JSON.parse(text);
      const [img, words] = library.boards;
      const file = (boards) => new Blob([JSON.stringify({ ...library, boards })]);
      const newer = { ...img, name: "Newer", updatedAt: 3000 };
      const older = { ...words, name: "Older", updatedAt: 10 };
      const counts = await lib.importLibrary(file([newer, older, null, { name: "no id" }, { id: "bad", objects: [] }]));
      const again = await lib.importLibrary(file([newer, older]));
      const trash = (await lib.listTrash()).filter((row) => row.id !== "b_trash").map((row) => [row.id, row.name]).sort();
      const names = (await lib.listBoards()).map((row) => row.name);
      // The replaced copy can be brought back, and the winner is kept in turn.
      const replaced = await lib.restoreBoard("b_img");
      const swapped = (await lib.listTrash()).filter((row) => row.id === "b_img").map((row) => row.name);
      return { counts, again, trash, names, replaced: replaced.name, swapped };
    }, exported.text);
    assert.deepEqual(merged.counts, { added: 0, updated: 1, skipped: 4 });
    assert.deepEqual(merged.again, { added: 0, updated: 0, skipped: 2 });
    assert.deepEqual(merged.trash, [["b_img", "b_img"], ["b_text", "Older"]]);
    assert.deepEqual(merged.names, ["Newer", "Zażółć ∑"]);
    assert.equal(merged.replaced, "b_img");
    assert.deepEqual(merged.swapped, ["Newer"]);
    pass("same id: newer wins, the other goes to trash once, bad entries are skipped");

    const refused = await page.evaluate(async () => {
      const before = await lib.listBoards();
      const errors = [];
      for (const text of ["not json", "[]", "null", '{"format":"other","boards":[]}',
        '{"objects":{},"strokes":{}}', '{"format":"quanta-library","version":2,"boards":[]}', '{"format":"quanta-library","version":1}']) {
        errors.push((await rejection(lib.importLibrary(new Blob([text]))))?.message);
      }
      return { errors, same: JSON.stringify(before) === JSON.stringify(await lib.listBoards()) };
    });
    for (const message of refused.errors) assert.match(message, /Quanta library/);
    assert.ok(refused.same);
    pass("files that are not a Quanta library are rejected with a clear error");

    const device = await page.evaluate(async () => {
      const estimate = await lib.storageEstimate();
      const persistence = await lib.requestPersistence();
      Object.defineProperty(navigator, "storage", { configurable: true, value: undefined });
      return { estimate, persistence, none: [await lib.storageEstimate(), await lib.requestPersistence()] };
    });
    assert.ok(device.estimate.usage >= 0 && device.estimate.quota > 0);
    assert.equal(typeof device.persistence.persisted, "boolean");
    assert.deepEqual(device.none, [{ usage: null, quota: null }, { persisted: false }]);
    pass("storageEstimate() and requestPersistence(), with and without navigator.storage");
  });

  // ------------------------------------------------ two tabs
  await scenario(async (context) => {
    const tabs = [await openPage(context), await openPage(context)];
    await Promise.all(tabs.map((tab, t) => tab.evaluate(async (t) => {
      const jobs = [];
      for (let i = 0; i < 30; i += 1) {
        jobs.push(lib.saveBoard(makeBoard(`t${t}_${i}`, 1000 + i)));
        jobs.push(lib.saveBoard(makeBoard(`shared_${i}`, 2000 + t)));
      }
      await Promise.all(jobs);
      for (let i = 0; i < 10; i += 1) {
        jobs.push(lib.deleteBoard(`shared_${i}`));
        jobs.push(lib.renameBoard(`t${t}_${i}`, `tab ${t} #${i}`));
      }
      await Promise.all(jobs);
    }, t)));
    const state = await tabs[0].evaluate(async () => ({
      boards: await raw("boards", "readonly", (store) => store.getAll()),
      index: await raw("meta", "readonly", (store) => store.getAll()),
      trash: (await lib.listTrash()).map((row) => row.id),
    }));
    const summary = (list) => list.map((item) => `${item.id}|${item.name}|${item.updatedAt}`).sort();
    assert.deepEqual(summary(state.index), summary(state.boards), "the index matches the boards");
    assert.equal(state.boards.length, 80);
    assert.equal(state.trash.length, 10, "deleting twice leaves one trash entry");
    pass("two tabs writing at once keep the index consistent");

    const upgraded = await tabs[0].evaluate(() => new Promise((resolve) => {
      const open = indexedDB.open("quanta-local", 3);
      open.onblocked = () => resolve("blocked");
      open.onsuccess = () => { open.result.close(); resolve("upgraded"); };
    }));
    assert.equal(upgraded, "upgraded", "both tabs let go of the database");
    const outdated = await tabs[1].evaluate(async () => ({
      error: await rejection(lib.saveBoard(makeBoard("late", 5))),
      cached: await cache.cacheBoard(makeBoard("late", 6)),
      board: await lib.loadBoard("late"),
    }));
    assert.deepEqual([outdated.error.code, outdated.error.kept, outdated.cached, outdated.board.updatedAt], ["outdated", true, true, 6]);
    pass("versionchange closes the connection; the outdated tab keeps a copy and says so");
  });

  // ------------------------------------------------ failing storage
  await scenario(async (context) => {
    const old = await openPage(context);
    await old.evaluate(() => new Promise((resolve) => {
      // An earlier version: it holds the database and ignores versionchange.
      const open = indexedDB.open("quanta-local", 1);
      open.onupgradeneeded = () => open.result.createObjectStore("boards");
      open.onsuccess = () => { globalThis.held = open.result; resolve(); };
    }));
    const page = await openPage(context);
    const blocked = await page.evaluate(async () => ({
      first: await rejection(lib.listBoards()),
      second: await rejection(lib.saveBoard(makeBoard("waiting", 7))),
    }));
    assert.equal(blocked.first.code, "blocked");
    assert.deepEqual([blocked.second.code, blocked.second.kept], ["blocked", true]);
    await old.evaluate(() => held.close());
    const unblocked = await page.evaluate(async () => {
      // The upgrade finishes on its own a moment after the old tab lets go.
      for (let i = 0; i < 100; i += 1) {
        try { return (await lib.listBoards()).map((row) => row.id); }
        catch { await new Promise((resolve) => setTimeout(resolve, 50)); }
      }
      return "still blocked";
    });
    assert.deepEqual(unblocked, ["waiting"], "the queued upgrade finishes and takes the copy in");
    pass("an old tab blocking the upgrade is reported, and nothing is lost");
  });

  await scenario(async (context) => {
    const page = await openPage(context);
    // Set before the first write: Chromium keeps using a quota it has handed out.
    const session = await context.newCDPSession(page);
    await session.send("Storage.overrideQuotaForOrigin", { origin: new URL(base).origin, quotaSize: 100_000 });
    await page.evaluate(async () => { await lib.saveBoard(makeBoard("full", 1000)); });
    const full = await page.evaluate(async () => {
      const big = makeBoard("full", 2000, { note: "x".repeat(200_000) });
      const error = await rejection(lib.saveBoard(big));
      const imported = await rejection(lib.importLibrary(new Blob([JSON.stringify({ format: "quanta-library", version: 1, boards: [makeBoard("other", 1, { note: "y".repeat(200_000) })] })])));
      return { error, imported, cached: await cache.cacheBoard(big), read: (await lib.loadBoard("full")).updatedAt, ids: (await lib.listBoards()).map((row) => row.id) };
    });
    assert.deepEqual([full.error.code, full.error.kept, full.cached], ["quota", true, true]);
    assert.match(full.error.message, /out of storage/);
    assert.equal(full.imported.code, "quota");
    assert.deepEqual(full.ids, ["full"], "a failed import changes nothing");
    assert.equal(full.read, 2000, "the newer fallback copy is what loads");
    await session.send("Storage.overrideQuotaForOrigin", { origin: new URL(base).origin });
    await reload(page);
    const moved = await page.evaluate(async () => ({
      updatedAt: (await lib.listBoards())[0].updatedAt,
      fallback: localStorage.getItem("quanta:cache:board:full"),
    }));
    assert.deepEqual(moved, { updatedAt: 2000, fallback: null });
    pass("a full quota is reported, the board is kept, and it returns to the library later");

    // A board rebuilt from nothing while the real one could not be read.
    await page.evaluate(() => localStorage.setItem("quanta:cache:board:full", JSON.stringify(makeBoard("full", 3000, { objects: {} }))));
    await reload(page);
    const kept = await page.evaluate(async () => {
      const now = await lib.loadBoard("full");
      const before = await lib.listTrash();
      const back = await lib.restoreBoard("full");
      return { now: Object.keys(now.objects), trash: before.map((row) => row.id), back: Object.keys(back.objects) };
    });
    assert.deepEqual(kept, { now: [], trash: ["full"], back: ["n1"] });
    pass("a fallback copy that would erase stored work leaves it in the trash");
  });

  await scenario(async (context) => {
    await context.addInitScript(() => Object.defineProperty(globalThis, "indexedDB", { value: undefined }));
    const page = await openPage(context);
    const none = await page.evaluate(async () => {
      const list = await rejection(lib.listBoards());
      const absent = await rejection(lib.loadBoard("x"));
      const saved = await rejection(lib.saveBoard(makeBoard("x", 1)));
      const read = (await lib.loadBoard("x"))?.id;
      Storage.prototype.setItem = () => { throw new DOMException("full", "QuotaExceededError"); };
      const lost = await rejection(lib.saveBoard(makeBoard("y", 1)));
      return { list, absent, saved, read, lost, cached: await cache.cacheBoard(makeBoard("y", 1)) };
    });
    assert.deepEqual([none.list.code, none.absent.code], ["unavailable", "unavailable"]);
    assert.deepEqual([none.saved.code, none.saved.kept, none.read], ["unavailable", true, "x"]);
    assert.deepEqual([none.lost.kept, none.cached], [false, false], "the caller is told when no copy was stored");
    pass("without IndexedDB the board falls back to localStorage, or the failure is reported");
  });
} finally {
  await persistent?.close().catch(() => {});
  await browser.close();
  server.close();
  await rm(profile, { recursive: true, force: true });
}
