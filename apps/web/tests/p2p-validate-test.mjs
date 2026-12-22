// What a hostile peer can send, and what reaches the board after validation.
//   node tests/p2p-validate-test.mjs
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { LIMITS, cleanName, safeColor, safeUrl, sanitizeBoard, validateMessage } from "../dist/site/app/src/p2p-validate.js";
import { createTrust } from "../dist/site/app/src/sandbox/trust.js";
import { cleanResult } from "../dist/site/app/src/sandbox/sandbox.js";
import vm from "node:vm";

// arrows.js imports doc.js, which needs a page; its geometry runs without one.
const arrows = vm.createContext({ object: () => null });
vm.runInContext((await readFile(new URL("../dist/site/app/src/arrows.js", import.meta.url), "utf8")).replace(/^import .*;\n/gm, "").replace(/^export /gm, ""), arrows);
const arrowSvg = (...args) => arrows.arrowSvg(...args);

const now = 1_800_000_000_000;
const boardId = "board_1";
const at = now - 1000;
const note = (id, extra = {}) => ({ id, type: "note", x: 0, y: 0, w: 200, h: 100, text: "hi", props: {}, updatedAt: at, ...extra });
const stroke = (id, extra = {}) => ({ id, tool: "pen", color: "#1f2328", size: 2, points: [[0, 0, 0.5], [1, 1]], updatedAt: at, ...extra });
const ops = (body) => validateMessage({ type: "ops", boardId, ops: body }, { boardId, now });
const board = (extra = {}) => ({ id: boardId, name: "Board", objects: { a: note("a") }, strokes: { s: stroke("s") }, deleted: {}, settings: { background: "dots" }, ...extra });
let checks = 0;
const check = (name, fn) => { fn(); checks += 1; console.log(`ok  ${name}`); };

check("each section 4 type passes and keeps only its own fields", () => {
  assert.deepEqual(validateMessage({ type: "bye", boardId, extra: 1 }, { boardId, now }), { type: "bye", boardId });
  assert.deepEqual(validateMessage({ type: "rename", boardId, name: " Plans ", at }, { boardId, now }), { type: "rename", boardId, name: "Plans", at });
  const hello = validateMessage({ type: "hello", boardId, name: "Ola", color: "#e8417d", board: board(), version: 1, evil: true }, { boardId, now });
  assert.equal(hello.name, "Ola");
  assert.equal(hello.board.objects.a.text, "hi");
  assert.equal("evil" in hello, false);
  assert.equal(validateMessage({ type: "hello", boardId, name: "G", color: "#fff", board: null, version: 1 }, { boardId, now }).board, null);
  const message = ops({ objects: { a: note("a") }, strokes: { s: stroke("s") }, deleted: { gone: at }, settings: { background: "grid" } });
  assert.deepEqual(Object.keys(message.ops).sort(), ["deleted", "objects", "settings", "strokes"]);
  const presence = validateMessage({ type: "presence", boardId, id: "peer1", name: "Kuba", color: "#0e8fa8", x: 1, y: 2, view: { cx: 0, cy: 0, w: 10, h: 10 }, sel: ["a"], editing: null, secret: 1 }, { boardId, now });
  assert.deepEqual(presence, { type: "presence", boardId, id: "peer1", name: "Kuba", color: "#0e8fa8", x: 1, y: 2, view: { cx: 0, cy: 0, w: 10, h: 10 }, sel: ["a"], editing: null });
});

check("unknown types, other boards and non-objects are ignored", () => {
  for (const message of [null, 1, "ops", [], { type: "eval", boardId }, { type: "ops", boardId: "other", ops: {} }, { type: "ops", boardId: "../x", ops: {} }, { type: "ops", boardId }, { type: "rename", boardId, name: 5, at }, { type: "hello", boardId, version: 0 }]) {
    assert.equal(validateMessage(message, { boardId, now }), null, JSON.stringify(message));
  }
});

check("prototype pollution keys are rejected anywhere", () => {
  const polluted = JSON.parse('{"type":"ops","boardId":"board_1","ops":{"objects":{"a":{"id":"a","type":"note","x":0,"y":0,"w":1,"h":1,"updatedAt":1,"props":{"__proto__":{"admin":true}}}}}}');
  const cleaned = validateMessage(polluted, { boardId, now });
  assert.equal(cleaned.ops.objects.a, undefined, "an entity with __proto__ in it is dropped");
  assert.equal(({}).admin, undefined);
  const own = validateMessage(JSON.parse('{"type":"ops","boardId":"board_1","ops":{"objects":{"__proto__":{}}}}'), { boardId, now }).ops.objects;
  assert.deepEqual(Object.keys(own), []);
  assert.equal(Object.getPrototypeOf(own), Object.prototype);
  assert.deepEqual(Object.keys(ops({ objects: { constructor: note("constructor"), prototype: note("prototype") } }).ops.objects), []);
  assert.equal(validateMessage(JSON.parse('{"type":"hello","boardId":"board_1","version":1,"board":{"id":"board_1","settings":{"constructor":{"x":1}}}}'), { boardId, now }), null);
});

check("deep nesting, huge strings and arrays are refused", () => {
  let deep = {};
  for (let i = 0; i < 100; i++) deep = { deep };
  assert.equal(ops({ objects: { a: note("a", { props: { deep } }) } }).ops.objects.a, undefined);
  assert.equal(ops({ objects: { a: note("a", { text: "x".repeat(LIMITS.string + 1) }) } }).ops.objects.a, undefined);
  assert.equal(ops({ objects: { a: note("a", { props: { list: Array(LIMITS.array + 1).fill(0) } }) } }).ops.objects.a, undefined);
  const many = Object.fromEntries(Array.from({ length: LIMITS.entities + 1 }, (_, i) => [`d${i}`, at]));
  assert.equal(ops({ deleted: many }), null, "more changes than the server edition took in one request");
  assert.equal(ops({ strokes: { s: stroke("s", { points: Array(LIMITS.strokePoints + 1).fill([0, 0]) }) } }).ops.strokes.s, undefined);
});

check("non-finite numbers and bad geometry drop the entity", () => {
  for (const bad of [{ x: NaN }, { y: Infinity }, { w: -1 }, { h: "10" }, { x: 1e12 }, { updatedAt: -1 }, { updatedAt: "1" }, { z: Infinity }]) {
    assert.equal(ops({ objects: { a: note("a", bad) } }).ops.objects.a, undefined, JSON.stringify(bad));
  }
  for (const bad of [{ size: 0 }, { size: NaN }, { points: [[0, NaN]] }, { points: [[0]] }, { points: [[0, 0, 0, 0]] }, { points: "0,0" }]) {
    assert.equal(ops({ strokes: { s: stroke("s", bad) } }).ops.strokes.s, undefined, JSON.stringify(bad));
  }
  assert.equal(ops({ deleted: { a: NaN, b: -5, c: at } }).ops.deleted.c, at);
  assert.deepEqual(Object.keys(ops({ deleted: { a: NaN, b: -5, c: at } }).ops.deleted), ["c"]);
});

check("timestamps far in the future cannot win every merge", () => {
  const future = now + LIMITS.futureMs + 1;
  assert.equal(ops({ objects: { a: note("a", { updatedAt: future }) } }).ops.objects.a, undefined);
  assert.equal(ops({ deleted: { a: future } }).ops.deleted.a, undefined);
  assert.equal(validateMessage({ type: "rename", boardId, name: "x", at: future }, { boardId, now }), null);
});

check("ids follow the server edition's pattern and match their keys", () => {
  assert.deepEqual(Object.keys(ops({ objects: { "a b": note("a b"), ["x".repeat(129)]: note("x".repeat(129)), "<img>": note("<img>"), ok: note("ok") } }).ops.objects), ["ok"]);
  assert.equal(ops({ objects: { a: note("b") } }).ops.objects.a, undefined, "an id must match its key");
  assert.equal(validateMessage({ type: "presence", boardId, id: "x" }, { boardId, now }), null, "peer ids are 4-64 characters");
  const presence = validateMessage({ type: "presence", boardId, sel: ["a", "<b>", 3], editing: "bad id" }, { boardId, now });
  assert.deepEqual(presence.sel, ["a"]);
  assert.equal("editing" in presence, false);
  const portal = ops({ objects: { p: note("p", { type: "portal", props: { boardId: "javascript:alert(1)" } }) } }).ops.objects.p;
  assert.equal(portal.props.boardId, undefined);
});

check("only known object types are accepted", () => {
  assert.equal(ops({ objects: { a: note("a", { type: "iframe" }) } }).ops.objects.a, undefined);
  assert.equal(ops({ objects: { a: note("a", { type: "__proto__" }) } }).ops.objects.a, undefined);
  for (const type of ["note", "text", "code", "math", "plot", "shape", "frame", "image", "comment", "portal", "arrow"]) {
    assert.ok(ops({ objects: { a: note("a", { type }) } }).ops.objects.a, type);
  }
});

check("colours: only #hex or a plain word reach CSS and SVG", () => {
  assert.equal(safeColor("#5a67eb"), "#5a67eb");
  assert.equal(safeColor("yellow"), "yellow");
  for (const bad of ['red;background:url(https://evil.test/x)', '"/><img src=x onerror=alert(1)>', "rgb(1,2,3)", "var(--x)", "#12", 5, null]) assert.equal(safeColor(bad), undefined, String(bad));
  const arrow = ops({ objects: { a: note("a", { type: "arrow", props: { color: '"/><img src=x onerror=alert(1)>', width: "2\" onload=\"x" } }) } }).ops.objects.a;
  assert.equal(arrow.props.color, undefined);
  assert.equal(arrow.props.width, undefined);
  const presence = validateMessage({ type: "presence", boardId, name: "x", color: "red;background:url(//evil)" }, { boardId, now });
  assert.equal(presence.color, "#5a67eb");
  const s = ops({ strokes: { s: stroke("s", { color: "url(javascript:1)" }) } }).ops.strokes.s;
  assert.equal(s.color, "#1f2328");
  const comment = ops({ objects: { c: note("c", { type: "comment", props: { thread: [{ author: "A\u202eB", color: "red;x:y", text: "hi", at }] } }) } }).ops.objects.c;
  assert.equal(comment.props.thread[0].color, undefined);
  assert.equal(comment.props.thread[0].author, "AB");
});

check("URLs: https, our own blob:, and raster data: images only", () => {
  const opts = { origin: "https://app.test", base: "https://app.test/app/" };
  assert.equal(safeUrl("https://example.com/a.png", opts), "https://example.com/a.png");
  assert.equal(safeUrl("blob:https://app.test/1234-5678", opts), "blob:https://app.test/1234-5678");
  assert.equal(safeUrl("blob:https://evil.test/1234", opts), "");
  assert.equal(safeUrl("demo/figure.png", opts), "demo/figure.png", "relative paths resolve to our https origin");
  for (const type of ["png", "jpeg", "gif", "webp"]) assert.ok(safeUrl(`data:image/${type};base64,AAAA`, opts));
  for (const bad of [
    "javascript:alert(1)", " javascript:alert(1)", "JaVaScRiPt:alert(1)", "java\nscript:alert(1)", "vbscript:x",
    "data:image/svg+xml;base64,PHN2Zz4=", "data:image/svg+xml,<svg onload=alert(1)>", "data:text/html;base64,PHNjcmlwdD4=",
    "data:image/png,<script>", "DATA:image/png;base64,AAAA", "http://example.com/a.png", "https://user:pw@example.com/",
    "file:///etc/passwd", "ftp://x/y", "//user@evil.test/x", `https://x.test/${"a".repeat(LIMITS.link)}`, 42, null,
  ]) assert.equal(safeUrl(bad, opts), "", String(bad));
  assert.equal(safeUrl("data:audio/webm;codecs=opus;base64,AAAA", opts), "", "audio only where audio is expected");
  assert.ok(safeUrl("data:audio/webm;codecs=opus;base64,AAAA", { ...opts, audio: true }));
  assert.equal(safeUrl("http://localhost:4173/x.png", { origin: "http://localhost:4173", base: "http://localhost:4173/" }), "http://localhost:4173/x.png", "our own origin while developing");
});

check("URL fields on cards are cleaned, not trusted", () => {
  const image = ops({ objects: { i: note("i", { type: "image", props: { src: "javascript:alert(1)" } }) } }).ops.objects.i;
  assert.equal(Object.hasOwn(image.props, "src"), false);
  const code = ops({ objects: { c: note("c", { type: "code", props: { lang: "javascript", output: { ok: true, text: "x", images: ["data:image/svg+xml;base64,PHN2Zz4=", "data:image/png;base64,AAAA"] } } }) } }).ops.objects.c;
  assert.deepEqual(code.props.output.images, ["data:image/png;base64,AAAA"]);
  const frame = ops({ objects: { f: note("f", { type: "frame", props: { audioClips: [{ id: "c1", src: "javascript:x" }, { id: "c2", src: "data:audio/webm;base64,AAAA" }] } }) } }).ops.objects.f;
  assert.deepEqual(frame.props.audioClips.map((clip) => clip.id), ["c2"]);
  const lang = ops({ objects: { c: note("c", { type: "code", props: { lang: "<script>" } }) } }).ops.objects.c;
  assert.equal(lang.props.lang, undefined);
});

check("names: trimmed, capped, no control or bidi characters", () => {
  assert.equal(cleanName("  Ola  "), "Ola");
  assert.equal(cleanName("x".repeat(100)).length, LIMITS.name);
  assert.equal(cleanName("Ad\u202emi\u0000n\u200b"), "Admin");
  assert.equal(cleanName(""), "Guest");
  assert.equal(cleanName({ toString: () => "x" }), "Guest");
  const hello = validateMessage({ type: "hello", boardId, name: "<img src=x onerror=alert(1)>", color: "#fff", board: null, version: 1 }, { boardId, now });
  assert.equal(hello.name, "<img src=x onerror=alert(1)>".slice(0, LIMITS.name), "markup is kept as text; renderers set textContent");
  assert.equal(validateMessage({ type: "rename", boardId, name: "n".repeat(500), at }, { boardId, now }).name.length, LIMITS.boardName);
});

check("presence: live ink and selection are bounded", () => {
  const points = Array.from({ length: LIMITS.inkPoints }, (_, i) => [i, i]);
  const ok = validateMessage({ type: "presence", boardId, ink: { id: "ink1", tool: "pen", color: "#000", size: 2, from: 0, points } }, { boardId, now });
  assert.equal(ok.ink.points.length, LIMITS.inkPoints);
  const big = validateMessage({ type: "presence", boardId, ink: { id: "ink1", tool: "pen", color: "#000", size: 2, from: 0, points: [...points, [0, 0]] } }, { boardId, now });
  assert.equal(big, null, "more live ink points than one presence carries");
  assert.equal(validateMessage({ type: "presence", boardId, ink: { id: "ink1", size: 2, from: -1, points: [] } }, { boardId, now }).ink, undefined);
  assert.deepEqual(validateMessage({ type: "presence", boardId, ink: { id: "ink1", done: true, extra: 1 } }, { boardId, now }).ink, { id: "ink1", done: true });
  assert.equal(validateMessage({ type: "presence", boardId, sel: Array(1000).fill("a") }, { boardId, now }).sel.length, LIMITS.selection);
  assert.equal(validateMessage({ type: "presence", boardId, x: NaN, y: Infinity }, { boardId, now }).x, undefined);
});

check("sanitizeBoard keeps good content and drops the rest", () => {
  const cleaned = sanitizeBoard(board({ folderId: "f1", objects: { a: note("a"), bad: note("bad", { x: NaN }), img: note("img", { type: "image", props: { src: "data:image/svg+xml;base64,AA" } }) } }), { now });
  assert.deepEqual(Object.keys(cleaned.objects).sort(), ["a", "img"]);
  assert.equal(Object.hasOwn(cleaned.objects.img.props, "src"), false);
  assert.equal("folderId" in cleaned, false, "folders are this device's own");
  assert.equal(sanitizeBoard(null), null);
  assert.equal(sanitizeBoard({ id: "../../etc" }), null);
  assert.equal(sanitizeBoard(board({ objects: [] }), { now }), null);
  const huge = Object.fromEntries(Array.from({ length: LIMITS.boardEntities + 1 }, (_, i) => [`d${i}`, at]));
  assert.equal(sanitizeBoard(board({ deleted: huge }), { now }), null);
  const mismatch = validateMessage({ type: "hello", boardId, name: "x", color: "#fff", version: 1, board: board({ id: "another" }) }, { boardId, now });
  assert.equal(mismatch, null, "a hello cannot carry a different board");
  // The input is not mutated, and the result shares nothing with it.
  const input = board();
  const out = sanitizeBoard(input, { now });
  out.objects.a.text = "changed";
  assert.equal(input.objects.a.text, "hi");
});

check("arrowSvg cannot be broken out of with colour or width", () => {
  const svg = arrowSvg({ x: 0, y: 0, w: 10, h: 10, props: { color: '"/><img src=x onerror=alert(1)>', width: '2"><script>' } }, 4);
  assert.doesNotMatch(svg, /<img|<script|onerror/);
  assert.match(svg, /stroke="#3a3f45"/);
});

check("results from the sandbox are bounded before the app stores them", () => {
  const result = cleanResult({ ok: true, value: { x: 1 }, logs: [{ level: "evil", text: 5 }], images: ["data:image/svg+xml;base64,AA", "https://evil.test/beacon.png", "data:image/png;base64,AAAA"], ms: "5", extra: 1 });
  assert.deepEqual(result, { ok: true, value: '{"x":1}', logs: [{ level: "log", text: "5" }], images: ["data:image/png;base64,AAAA"] });
  assert.deepEqual(cleanResult(null), { ok: false });
  assert.equal(cleanResult({ ok: "yes" }).ok, false);
});

const memory = () => { const data = new Map(); return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, String(v)) }; };
const trust = createTrust(memory(), "trust");
assert.equal(await trust.trusted("b", "c", "1 + 1"), false);
await trust.trust("b", "c", "1 + 1");
assert.equal(await trust.trusted("b", "c", "1 + 1"), true);
assert.equal(await trust.trusted("b", "c", "fetch('https://evil.test')"), false, "a peer's edit is not trusted");
assert.equal(await trust.trusted("b", "other", "1 + 1"), false, "trust is per card");
assert.equal(trust.isShared("b"), false);
trust.markShared("b");
assert.equal(trust.isShared("b"), true);
assert.equal(await createTrust({ getItem: () => "{not json", setItem() { throw new Error("full"); } }, "k").trusted("b", "c", "x"), false);
checks += 1;
console.log("ok  code-card trust follows the exact text, per card");

// The sandbox page's CSP names its inline script by hash; editing one means the other.
const host = await readFile(new URL("../dist/site/app/src/sandbox/run-host.html", import.meta.url), "utf8");
const script = /<script>([\s\S]*?)<\/script>/.exec(host)[1];
const hash = createHash("sha256").update(script).digest("base64");
assert.ok(host.includes(`'sha256-${hash}'`), `run-host.html CSP must list 'sha256-${hash}'`);
const policy = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(host)[1];
assert.doesNotMatch(policy, /unsafe-inline|connect-src[^;]*(?:'self'|\*)/);
assert.match(policy, /default-src 'none'/);
checks += 1;
console.log("ok  the sandbox page's CSP hash matches its script");

console.log(`PASS: ${checks} groups of hostile peer input`);
