import assert from "node:assert/strict";
import { stat } from "node:fs/promises";
import { test } from "node:test";

const moduleUrl = new URL("../../client/src/p2p-validate.js", import.meta.url);
const exists = await stat(moduleUrl).catch((err) => {
  if (err.code !== "ENOENT") throw err;
  return null;
});
// Only absence of the target is optional. Syntax errors and missing imports must fail.
if (!exists) {
  test("SKIP validation contract", { skip: "client/src/p2p-validate.js is missing" }, () => {});
} else {
  suite(await import(moduleUrl));
}

function suite({ validateMessage, sanitizeBoard, LIMITS }) {
  const boardId = "b_hardening01", id = "no_hardening01", now = Date.now();
  const identity = { name: "Rae", color: "#5a67eb" };
  const board = () => ({
    id: boardId, name: "Sketch", kind: "board", rev: 1, createdAt: now, updatedAt: now,
    settings: { background: "dots" }, deleted: {}, strokes: {},
    objects: { [id]: {
      id, type: "note", text: "Hello", props: { color: "yellow" }, author: "Rae",
      x: 10, y: 20, w: 220, h: 170, z: 1, createdAt: now, updatedAt: now,
    } },
  });
  const hello = (doc) => ({ type: "hello", version: 1, boardId, ...identity, board: doc });
  const ops = ({ objects, strokes, deleted, settings }) => ({ type: "ops", boardId, ops: { objects, strokes, deleted, settings } });
  const presence = () => ({ type: "presence", boardId, id: "peer_rae", ...identity, x: 10, y: 20, sel: [id] });
  const validate = (value) => validateMessage(value, { boardId });
  const hex = /^#[0-9a-f]{6}$/i;

  test("exports limits and preserves a valid board, hello, ops, presence, rename and bye", () => {
    assert.ok(LIMITS && typeof LIMITS === "object" && Object.keys(LIMITS).length);
    assert.equal(sanitizeBoard(board()).objects[id].text, "Hello");
    assert.equal(validate(hello(board())).board.objects[id].text, "Hello");
    assert.equal(validate(ops(board())).ops.objects[id].text, "Hello");
    assert.equal(validate(presence()).x, 10);
    assert.equal(validate({ type: "rename", boardId, name: "New", at: now }).name, "New");
    assert.equal(validate({ type: "bye", boardId }).type, "bye");
  });

  for (const [label, value] of [
    ["null", null], ["array", []], ["unknown type", { type: "admin", boardId }],
    ["missing board", { type: "bye" }], ["wrong board", { type: "bye", boardId: "b_elsewhere" }],
    ["wrong hello version", { ...hello(board()), version: 2 }],
    ["mismatched inner board", hello({ ...board(), id: "b_elsewhere" })],
    ["missing changes", { type: "ops", boardId }],
  ]) test(`reject ${label}`, () => assert.strictEqual(validate(value), null));

  // Check returned data, including nested settings, instead of requiring a particular
  // error policy. Dropping an unsafe field, item or entire message is acceptable.
  function inspect(value, depth = 0) {
    assert.ok(depth <= 18, "excessive nesting survived validation");
    if (typeof value === "number") assert.ok(Number.isFinite(value), "non-finite number survived");
    if (value === null || typeof value !== "object") return;
    const proto = Object.getPrototypeOf(value);
    assert.ok(proto === null || proto === Object.prototype || (Array.isArray(value) && proto === Array.prototype));
    assert.equal(value.quantaFixture, undefined, "reserved-key data survived");
    for (const key of Object.keys(value)) {
      assert.ok(!["__proto__", "constructor", "prototype"].includes(key), `unsafe own key: ${key}`);
      inspect(value[key], depth + 1);
    }
  }

  function fixture(label, change, verify = () => {}, includeOps = true) {
    const paths = [
      ["board", sanitizeBoard, (out) => out],
      ["hello", (doc) => validate(hello(doc)), (out) => out.board],
      ["ops", (doc) => validate(ops(doc)), (out) => out.ops],
    ];
    for (const [path, run, extract] of paths.slice(0, includeOps ? 3 : 2)) {
      test(`${path}: ${label}`, () => {
        const doc = board();
        change(doc.objects[id], doc);
        const result = run(doc);
        assert.equal(Object.hasOwn(Object.prototype, "quantaFixture"), false, "prototype was modified");
        if (result === null) return;
        inspect(result);
        const clean = extract(result);
        assert.ok(clean && typeof clean === "object" && !Array.isArray(clean));
        verify(clean.objects?.[id], clean);
      });
    }
  }

  fixture("invalid board id", (_, doc) => { doc.id = "../board"; }, (_, doc) => assert.match(doc.id, /^[\w-]{1,64}$/), false);
  fixture("unsafe object map key", (obj, doc) => {
    obj.id = "bad/id";
    doc.objects = { [obj.id]: obj };
  }, (_, doc) => {
    for (const [key, obj] of Object.entries(doc.objects ?? {})) {
      assert.match(key, /^[\w-]{1,64}$/);
      assert.equal(obj.id, key);
    }
  });
  fixture("object id disagrees with map key", (obj) => { obj.id = "no_other"; }, (_, doc) => {
    for (const [key, obj] of Object.entries(doc.objects ?? {})) assert.equal(obj.id, key);
  });
  fixture("unsupported object", (obj) => { obj.type = "iframe"; }, (obj) => assert.notEqual(obj?.type, "iframe"));
  fixture("object count above the board budget", (obj, doc) => {
    for (let i = 0; i < 2000; i++) {
      const key = `no_extra_${i}`;
      doc.objects[key] = { ...obj, id: key };
    }
  }, (_, doc) => assert.ok(Object.keys(doc.objects ?? {}).length <= 2000));
  fixture("oversized UTF-8 note", (obj) => { obj.text = "é".repeat(1024 * 1024); },
    (obj) => assert.ok(!obj || Buffer.byteLength(obj.text ?? "") <= 64 * 1024));
  fixture("non-finite coordinate", (obj) => { obj.x = Infinity; });
  fixture("NaN in ink", (_, doc) => {
    doc.strokes.ink_1234 = { id: "ink_1234", tool: "pen", size: 2, color: "#111111", points: [[0, NaN, 0.5]], createdAt: now, updatedAt: now };
  });
  fixture("non-finite tombstone", (_, doc) => { doc.deleted.no_old = -Infinity; });
  fixture("implausible future write", (obj) => { obj.updatedAt = Number.MAX_SAFE_INTEGER; },
    (obj) => assert.ok(!obj || obj.updatedAt <= Date.now() + 300000));
  fixture("nested reserved keys", (_, doc) => {
    doc.settings = JSON.parse('{"background":"dots","__proto__":{"quantaFixture":true},"constructor":{"prototype":{}}}');
  });
  fixture("reserved map key", (_, doc) => { doc.deleted = JSON.parse('{"__proto__":123}'); });
  fixture("excessive nesting", (obj) => {
    let child = obj.props;
    for (let i = 0; i < 80; i++) child = child.extra = {};
  });
  fixture("arrow paint must be a color", (obj) => {
    obj.type = "arrow";
    obj.props = { color: 'blue" unwanted="value', width: 2 };
  }, (obj) => {
    if (obj?.props?.color !== undefined) assert.match(obj.props.color, hex);
  });
  fixture("arrow width must be numeric", (obj) => {
    obj.type = "arrow";
    obj.props = { color: "#111111", width: "wide" };
  }, (obj) => {
    if (obj?.props?.width !== undefined) assert.ok(Number.isFinite(obj.props.width) && obj.props.width > 0);
  });
  const raster = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
  for (const src of ["javascript:void(0)", "file:///example", "blob:untrusted", "data:text/html,example",
    "data:image/svg+xml;base64,PHN2Zy8+", "https://example.invalid/a.png", "//example.invalid/a", "/assets/unknown"]) {
    fixture(`unsafe image ${src}`, (obj) => { obj.type = "image"; obj.props = { src }; },
      (obj) => { if (obj?.props?.src != null) assert.match(obj.props.src, raster); });
  }
  fixture("nested code output image", (obj) => {
    obj.type = "code";
    obj.props = { lang: "javascript", output: { ok: true, text: "", images: ["data:text/html,example"] } };
  }, (obj) => { for (const src of obj?.props?.output?.images ?? []) assert.match(src, raster); });
  fixture("nested audio source", (obj) => {
    obj.props.audioClips = [{ id: "audio_clip", name: "Clip", duration: 1, src: "file:///example" }];
  }, (obj) => {
    for (const clip of obj?.props?.audioClips ?? []) assert.match(clip.src, /^data:audio\/(?:webm|ogg|mp4)(?:;codecs=opus)?;base64,/i);
  });

  for (const [label, message, verify] of [
    ["presence color", { ...presence(), color: "red;display:none" }, (out) => assert.match(out.color, hex)],
    ["non-finite viewport", { ...presence(), view: { cx: 0, cy: 0, w: Infinity, h: 100 } }, () => {}],
    ["oversized selection", { ...presence(), sel: Array.from({ length: 5000 }, (_, i) => `no_${i}`) }, (out) => assert.ok((out.sel?.length ?? 0) <= 64)],
    ["oversized rename", { type: "rename", boardId, name: "x".repeat(65536), at: now }, (out) => assert.ok(Buffer.byteLength(out.name) <= 256)],
  ]) test(label, () => {
    const result = validate(message);
    if (result === null) return;
    assert.equal(result.type, message.type);
    inspect(result);
    verify(result);
  });
}
