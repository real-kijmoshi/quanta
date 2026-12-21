// Edits that cross on the way: several clients running the real doc.js against a small
// copy of the server's rules (src/store/ops.rs) with slow, uneven connections. Nobody's change may get lost.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
const { mergeCard, same } = await import("../packages/client/src/merge.js");
const { addCard, kanbanText, locateCard, moveCard, removeCard, setCardText } = await import("../packages/client/src/kanban.js");
const { addRow, removeRow, setCell, tableText } = await import("../packages/client/src/table.js");

const source = (await readFile(new URL("../packages/client/src/doc.js", import.meta.url), "utf8"))
  .replace(/^import .*;\r?\n/gm, "").replace(/^export /gm, "");

let now, queue, serial, board, clients, random;
const later = (delay, fn) => { queue.push({ at: now + delay, n: ++serial, fn }); return serial; };
async function run(ms) {
  const end = now + ms;
  for (;;) {
    queue.sort((a, b) => a.at - b.at || a.n - b.n);
    if (!queue.length || queue[0].at > end) break;
    const next = queue.shift();
    now = Math.max(now, next.at);
    next.fn();
    for (let i = 0; i < 8; i += 1) await null;
  }
  now = end;
}

const delta = () => ({ objects: {}, strokes: {}, deleted: {} });
function serve(from, ops) {
  const out = delta(), rejected = delta();
  for (const [id, value] of Object.entries(ops.objects)) {
    const current = board.objects[id];
    if (current && current.updatedAt > (ops.seen?.[id] ?? Infinity) && current.updatedAt !== value.updatedAt) { rejected.objects[id] = current; continue; }
    if ((board.deleted[id] ?? 0) >= value.updatedAt) { rejected.deleted[id] = board.deleted[id]; continue; }
    if (current && current.updatedAt > value.updatedAt) { rejected.objects[id] = current; continue; }
    out.objects[id] = board.objects[id] = value;
  }
  for (const [id, at] of Object.entries(ops.deleted)) { if (board.objects[id]?.updatedAt > (ops.seen?.[id] ?? Infinity)) { rejected.objects[id] = board.objects[id]; continue; } if (board.objects[id]?.updatedAt > at) { rejected.objects[id] = board.objects[id]; continue; } board.deleted[id] = out.deleted[id] = at; delete board.objects[id]; }
  for (const other of clients) if (other !== from) other.receive(structuredClone({ type: "ops", boardId: "b", ops: out }));
  return { rev: 1, rejected: structuredClone(rejected) };
}

// The real outbox.js, on storage of its own.
const outboxSource = (await readFile(new URL("../packages/client/src/outbox.js", import.meta.url), "utf8"))
  .replace(/^import .*;\r?\n/gm, "").replace(/^export /gm, "");
function outbox(me) {
  const localStorage = { setItem: (_, value) => { me.outbox = JSON.parse(value); }, removeItem: () => { me.outbox = null; } };
  return new Function("prefs", "storageKey", "localStorage", `${outboxSource}; return { queueChanges, acknowledgeChanges, readOutbox };`)(
    () => structuredClone(me.outbox), (key) => key, localStorage);
}

async function client(name, lag, skew = 0) {
  const me = { name, toasts: [], offline: false, arrives: 0, lag, loseAnswers: false, posts: 0, outbox: null };
  let socket;
  const inOrder = (delay, fn) => { me.arrives = Math.max(me.arrives, now + delay); later(me.arrives - now, fn); };
  me.receive = (message) => { if (!me.offline) inOrder(me.lag(), () => socket.onmessage?.({ data: JSON.stringify(message) })); };
  const context = vm.createContext({
    Date: class extends Date { static now() { return now + skew; } },
    app: { selection: new Set(), peers: new Map(), online: true }, demo: false,
    identity: () => ({ id: name, name, color: "#123456" }), UNNAMED: "Guest",
    emit() {}, toast: (text) => me.toasts.push(text), setPrefs() {}, uid: (prefix) => `${prefix}_${name}_${++serial}`,
    cacheBoard: async () => true, readCachedBoard: async () => null, prefs: (key) => (key.startsWith("outbox:") ? structuredClone(me.outbox) : null), ...outbox(me),
    readRenames: () => ({}), queueRename: () => true, settleRename() {},
    mergeCard, same, structuredClone, console, AbortSignal, URL,
    location: { href: "http://localhost/", protocol: "http:" },
    window: { addEventListener() {} }, document: { addEventListener() {} },
    setTimeout: (fn, delay) => (delay > 10000 ? 0 : later(delay, fn)), clearTimeout(id) { queue = queue.filter((item) => item.n !== id); }, setInterval() {},
    WebSocket: class { static OPEN = 1; readyState = 1; constructor() { socket = this; } send() {} close() {} },
    fetch: (url, options = {}) => new Promise((resolve, reject) => {
      const reply = (value) => later(me.lag(), () => resolve({ ok: true, status: 200, json: async () => value }));
      if (me.offline) return later(5, () => reject(new Error("offline")));
      if (!options.method) return reply(structuredClone(board));
      me.posts += 1;
      later(me.lag(), () => {
        const answer = serve(me, JSON.parse(options.body).ops);
        if (me.loseAnswers) later(me.lag(), () => reject(new Error("connection lost")));
        else reply(answer);
      });
    }),
  });
  vm.runInContext(source, context);
  me.do = (code, values = {}) => { Object.assign(context, values); return vm.runInContext(code, context); };
  Object.assign(me.do("derivedText"), { table: tableText, kanban: kanbanText });
  me.edit = (patcher) => me.do("updateObject('c', patcher(state.board.objects.c))", { patcher });
  me.reload = async () => { const opened = me.do("state.board = null; openBoard('b')"); await run(8000); await opened; };
  me.card = () => me.do("state.board.objects.c");
  const opened = me.do("state.board = null; openBoard('b')");
  await run(1000);
  await opened;
  return me;
}

async function start(card, lags, skews = []) {
  now = 1_000_000; queue = []; serial = 0; clients = [];
  board = { id: "b", name: "b", rev: 1, settings: {}, strokes: {}, deleted: {}, objects: { c: { id: "c", x: 0, y: 0, w: 10, h: 10, z: 1, updatedAt: 5, text: "", ...card } } };
  for (const [i, lag] of lags.entries()) clients.push(await client("abcdef"[i], lag, skews[i]));
  return clients;
}
const settled = () => {
  for (const one of clients) assert.deepEqual(JSON.parse(JSON.stringify(one.card())), JSON.parse(JSON.stringify(board.objects.c)), `${one.name} sees what the server has`);
};

const table = () => ({ type: "table", props: { header: true,
  columns: ["p", "q", "r"].map((id) => ({ id, title: id, width: 100 })),
  rows: ["1", "2", "3", "4"].map((id) => ({ id, cells: { p: "", q: "", r: "" } })) } });
const cell = (row, column, text) => (card) => { const props = setCell(card.props, row, column, text); return { props, text: tableText(props) }; };
const kanban = () => ({ type: "kanban", props: { columns: [
  { id: "todo", title: "To do", color: "blue", cards: [{ id: "k1", text: "one", done: false }, { id: "k2", text: "two", done: false }] },
  { id: "done", title: "Done", color: "green", cards: [] }] } });
const kb = (fn) => (card) => { const props = fn(card.props); return { props, text: kanbanText(props) }; };
const steady = (ms) => () => ms;

{ // Two cells at the same moment.
  const [a, b] = await start(table(), [steady(80), steady(120)]);
  a.edit(cell("1", "p", "Ann")); await run(30); b.edit(cell("2", "q", "Bob"));
  await run(5000);
  settled();
  assert.equal(a.card().props.rows[0].cells.p, "Ann");
  assert.equal(a.card().props.rows[1].cells.q, "Bob");
  assert.equal(a.card().text, tableText(a.card().props), "the searchable text follows");
}
{ // A card moves to another column while somebody rewrites it; a third person adds one.
  const [a, b, c] = await start(kanban(), [steady(60), steady(90), steady(150)]);
  a.edit(kb((props) => moveCard(props, "k1", "done", 0)));
  b.edit(kb((props) => setCardText(props, "k1", "one, rewritten")));
  c.edit(kb((props) => addCard(props, "todo", "three").props));
  await run(5000);
  settled();
  const board = JSON.parse(JSON.stringify(a.card().props));
  assert.deepEqual(board.columns.map((column) => column.cards.map((card) => card.text)), [["two", "three"], ["one, rewritten"]]);
  assert.equal(locateCard(board, "k1").column.id, "done");
}
{ // Later, deliberate changes are never reverted.
  const [a, b] = await start({ type: "note", props: { color: "yellow" } }, [steady(50), steady(50)]);
  a.edit(() => ({ props: { color: "blue" } })); await run(4000);
  b.edit(() => ({ props: { color: "yellow" } })); await run(4000);
  settled();
  assert.equal(a.card().props.color, "yellow");
}
{ // Offline work comes back on top of what the others did meanwhile.
  const [a, b] = await start(table(), [steady(50), steady(50)]);
  a.offline = true;
  a.edit(cell("1", "p", "offline")); await run(3000);
  b.edit(cell("3", "r", "online")); await run(3000);
  a.offline = false; await run(6000);
  settled();
  assert.equal(b.card().props.rows[0].cells.p, "offline");
  assert.equal(b.card().props.rows[2].cells.r, "online");
}
{ // Undo takes back my part and keeps theirs; redo brings mine back.
  const [a, b] = await start(table(), [steady(50), steady(50)]);
  a.edit(cell("1", "p", "mine")); await run(4000);
  b.edit(cell("2", "q", "theirs")); await run(4000);
  a.do("undo()"); await run(3000);
  settled();
  assert.deepEqual([b.card().props.rows[0].cells.p, b.card().props.rows[1].cells.q], ["", "theirs"]);
  assert.equal(a.toasts.length, 0);
  a.do("redo()"); await run(3000);
  settled();
  assert.deepEqual([b.card().props.rows[0].cells.p, b.card().props.rows[1].cells.q], ["mine", "theirs"]);

  // The same cell: theirs stays, and the person is told.
  b.edit(cell("1", "p", "replaced")); await run(4000);
  a.do("undo()"); await run(3000);
  assert.equal(b.card().props.rows[0].cells.p, "replaced");
  assert.deepEqual([...a.toasts], ["Kept what someone else changed since"]);
}
{ // Undoing my new card does not remove it once somebody worked in it; untouched, it goes.
  const [a, b] = await start(table(), [steady(50), steady(50)]);
  a.do("addObject({ id: 'n1', type: 'note' }); addObject({ id: 'n2', type: 'note' })"); await run(3000);
  b.do("updateObject('n1', { text: 'hello' })"); await run(3000);
  a.do("undo(); undo()"); await run(3000);
  assert.deepEqual([b.do("object('n1')?.text"), b.do("object('n2')")], ["hello", null]);

  // Steps joined on purpose are undone together, and a delete comes back.
  a.do("const file = {}; for (const id of ['p1', 'p2', 'p3']) transact(() => addObject({ id, type: 'frame' }), { join: file })");
  a.do("undo()");
  assert.equal(a.do("['p1', 'p2', 'p3'].some(object)"), false);
  a.do("redo()");
  assert.equal(a.do("['p1', 'p2', 'p3'].every(object)"), true);
  a.do("removeObjects(['p1']); undo()");
  assert.ok(a.do("object('p1')"));
}

const cells = (one) => { const rows = one.card().props.rows; return [rows[0].cells.p, rows[1].cells.q]; };
{ // However slow one line is, nothing gets lost.
  const [a, b] = await start(table(), [steady(50), steady(50)]);
  b.lag = steady(3000);
  a.edit(cell("1", "p", "Ann")); await run(60); b.edit(cell("2", "q", "Bob"));
  await run(30000);
  settled();
  assert.deepEqual(cells(a), ["Ann", "Bob"]);
}
{ // The offline edit is the newer one: the other person's work survives it all the same.
  const [a, b] = await start(table(), [steady(50), steady(50)]);
  b.offline = true;
  a.edit(cell("1", "p", "Ann")); await run(5000);
  b.edit(cell("2", "q", "Bob")); await run(5000);
  b.offline = false; await run(8000);
  settled();
  assert.deepEqual(cells(b), ["Ann", "Bob"]);

  // The same when the page is reloaded before the edit was sent.
  b.offline = true;
  a.edit(cell("1", "p", "Ann 2")); await run(5000);
  b.edit(cell("2", "q", "Bob 2")); await run(500);
  b.do("clearTimeout(retryTimer); clearTimeout(saveTimer); saveTimer = null");
  b.offline = false;
  await b.reload();
  settled();
  assert.deepEqual(cells(b), ["Ann 2", "Bob 2"]);
  assert.equal(b.outbox, null, "nothing left to send");
}
{ // The server has an edit but its answer never arrives, and the person types on.
  const [a, b] = await start({ type: "note", props: {} }, [steady(50), steady(50)]);
  a.loseAnswers = true;
  a.edit(() => ({ text: "hello" })); await run(1000);
  assert.equal(board.objects.c.text, "hello");
  a.edit(() => ({ text: "hello world" })); await run(400);
  a.loseAnswers = false; await run(6000);
  settled();
  assert.equal(b.card().text, "hello world");
  a.loseAnswers = true;
  a.edit(() => ({ text: "hello world, again" })); await run(1000);
  a.edit(() => ({ text: "hello world, again and again" })); await run(400);
  a.do("clearTimeout(retryTimer); clearTimeout(saveTimer); saveTimer = null");
  a.loseAnswers = false;
  await a.reload();
  settled();
  assert.equal(b.card().text, "hello world, again and again");
}
{ // Typing while somebody drags the same note.
  const [a, b] = await start({ type: "note", props: {} }, [() => 20 + Math.floor(Math.random() * 400), steady(80)]);
  const words = "every letter of this has to arrive".split("");
  for (let i = 1; i <= words.length; i += 1) {
    a.edit(() => ({ text: words.slice(0, i).join("") })); await run(45);
    b.edit(() => ({ x: i * 10, y: i })); await run(45);
  }
  await run(8000);
  settled();
  assert.deepEqual([a.card().text, a.card().x, a.card().y], [words.join(""), words.length * 10, words.length]);
}
{ // Undoing a drag keeps what somebody else did in the card while it was being dragged.
  const [a, b] = await start(table(), [steady(50), steady(50)]);
  a.do("beginGesture(); updateObject('c', { x: 7 }, { history: false })"); await run(300);
  b.edit(cell("2", "q", "Bob")); await run(2000);
  a.do("updateObject('c', { x: 9 }, { history: false }); endGesture()"); await run(2000);
  a.do("undo()"); await run(3000);
  settled();
  assert.deepEqual([b.card().x, b.card().props.rows[1].cells.q], [0, "Bob"]);
  a.do("redo()"); await run(3000);
  settled();
  assert.deepEqual([b.card().x, b.card().props.rows[1].cells.q], [9, "Bob"]);
}
{ // Nobody keeps sending once it is quiet.
  const people = await start(kanban(), [steady(50), steady(70), steady(90)]);
  for (const person of people) person.edit(kb((props) => moveCard(props, "k1", person.name === "a" ? "todo" : "done", 1)));
  await run(8000);
  const sent = people.map((person) => person.posts);
  await run(20000);
  settled();
  assert.deepEqual(people.map((person) => person.posts), sent);
}

{ // Deleting a card does not take along work in it that had not arrived here yet.
  const [a, b] = await start(table(), [steady(50), steady(50)]);
  a.offline = true;
  b.edit(cell("1", "p", "Bob")); await run(3000);
  a.do("removeObjects(['c'])"); await run(3000);
  a.offline = false; await run(8000);
  settled();
  assert.equal(a.card().props.rows[0].cells.p, "Bob");
  assert.deepEqual([...a.toasts], ["Kept a card someone else just changed"]);
  a.do("removeObjects(['c'])"); await run(3000); // now it was seen
  assert.deepEqual([board.objects.c, a.card(), b.card()], [undefined, undefined, undefined]);

  // My own edit, saved without an answer, is no reason to keep it.
  await start(table(), [steady(50), steady(50)]);
  const [me] = clients;
  me.loseAnswers = true;
  me.edit(cell("1", "p", "mine")); await run(1000);
  me.do("removeObjects(['c'])"); await run(300);
  me.loseAnswers = false; await run(8000);
  assert.deepEqual([board.objects.c, me.card(), me.toasts.length], [undefined, undefined, 0]);
}
{ // Undoing a new card while it is being saved keeps what somebody did in it already.
  const [a, b] = await start(table(), [steady(50), steady(50)]);
  let slow = false;
  a.lag = () => (slow ? 3000 : 50);
  a.do("addObject({ id: 'n1', type: 'note' })"); await run(150);
  slow = true; await run(150);
  b.do("updateObject('n1', { text: 'from b' })"); await run(600);
  assert.equal(board.objects.n1.text, "from b");
  slow = false; a.arrives = 0; a.receive({ type: "ops", boardId: "b", ops: { objects: { n1: board.objects.n1 } } }); await run(100);
  assert.ok(a.do("held.n1"), "waits for the answer");
  a.do("undo()"); await run(12000);
  assert.deepEqual([board.objects.n1?.text, a.do("object('n1')?.text")], ["from b", "from b"]);
}
{ // A merged card is safe on this device at once, not only after the next save.
  const [a, b] = await start(table(), [steady(50), steady(50)]);
  b.edit(cell("2", "q", "Bob")); await run(60);
  a.edit(cell("1", "p", "Ann"));
  while (!a.posts) await run(1);
  a.do("const real = acknowledgeChanges; acknowledgeChanges = (...args) => { const done = real(...args); acknowledged = true; return done; }; var acknowledged = false");
  while (!a.do("acknowledged")) await run(1);
  assert.ok(a.do("dirty.objects.size"), "refused and merged");
  assert.equal(a.outbox?.objects.c.props.rows[0].cells.p, "Ann", "journaled in the same step");
  await run(5000);
  settled();
  assert.deepEqual(cells(a), ["Ann", "Bob"]);
}
{ // A refusal is not repeated forever, and a viewer cannot undo.
  const [a] = await start(table(), [steady(50)]);
  a.edit(cell("1", "p", "x")); await run(3000);
  a.do("state.workspace = { folders: [], boards: [], access: { readOnly: true } }");
  assert.equal(a.do("undo()"), false);
  assert.equal(a.card().props.rows[0].cells.p, "x");
  a.do("state.workspace = { folders: [], boards: [] }; fetch = async () => ({ ok: false, status: 403, statusText: 'no', json: async () => ({}) }); var asked = 0; { const refuse = fetch; fetch = (...args) => { asked += 1; return refuse(...args); }; }");
  a.edit(cell("1", "p", "y")); await run(30000);
  assert.equal(a.do("asked"), 1);
}
{ // Edits made while another board loads are not forgotten.
  const [a] = await start(table(), [steady(50)]);
  a.lag = steady(400);
  const opening = a.do("openBoard('b')"); await run(380);
  a.edit(cell("1", "p", "just in time")); await run(8000); await opening; await run(3000);
  assert.equal(board.objects.c.props.rows[0].cells.p, "just in time");
}

// Moves, rewrites, deletes, drops of the line and reloads, all at once: everyone ends up with
// the same board, nothing is there twice, and a card nobody deleted is still there.
for (let seed = 1; seed <= 150; seed += 1) {
  let state = seed * 104729;
  random = () => { state = (state * 1103515245 + 12345) % 2147483648; return state / 2147483648; };
  const pick = (list) => list[Math.floor(random() * list.length)];
  const people = await start(seed % 3 ? kanban() : table(), [steady(40), steady(40), steady(40)], [0, 3000, -20000]);
  const worst = pick([100, 600, 3000]);
  for (const person of people) person.lag = () => 10 + Math.floor(random() * worst);
  const added = new Set(), removed = new Set();
  for (let step = 0; step < 40; step += 1) {
    const person = pick(people);
    const what = random();
    if (what < 0.08) person.offline = !person.offline;
    else if (what < 0.14) person.loseAnswers = !person.loseAnswers;
    else if (what < 0.18) { if (seed % 2) person.do("undo()"); else continue; }
    else if (seed % 3) {
      const all = person.card().props.columns.flatMap((column) => column.cards.map((card) => card.id));
      if (what < 0.5 || !all.length) person.edit(kb((props) => { const made = addCard(props, pick(["todo", "done"]), `t${step}`); added.add(`t${step}`); return made.props; }));
      else if (what < 0.75) person.edit(kb((props) => moveCard(props, pick(all), pick(["todo", "done"]), Math.floor(random() * 3))));
      else if (what < 0.9) person.edit(() => ({ x: step }));
      else person.edit(kb((props) => { const id = pick(all); removed.add(locateCard(props, id).card.text); return removeCard(props, id); }));
    } else {
      const row = pick(person.card().props.rows)?.id;
      if (what < 0.5 || !row) person.edit((card) => { const made = addRow(card.props, row); added.add(`t${step}`); return cell(made.id, "p", `t${step}`)({ props: made.props }); });
      else if (what < 0.85) person.edit(cell(row, pick(["q", "r"]), `c${step}`));
      else person.edit((card) => { removed.add(card.props.rows.find((item) => item.id === row).cells.p); const props = removeRow(card.props, row); return { props, text: tableText(props) }; });
    }
    await run(Math.floor(random() * 700));
  }
  for (const person of people) { person.offline = false; person.loseAnswers = false; }
  await run(60000);
  for (const person of people) { person.lag = steady(40); await person.reload(); }
  await run(10000);
  settled();
  const items = board.objects.c.props.rows ?? board.objects.c.props.columns.flatMap((column) => column.cards);
  assert.equal(new Set(items.map((item) => item.id)).size, items.length, `seed ${seed}: nothing twice`);
  const texts = new Set(items.map((item) => item.text ?? item.cells.p));
  // Undo may take an added card away again, so only runs without it can tell.
  if (seed % 2 === 0) for (const text of added) assert.ok(texts.has(text) || removed.has(text), `seed ${seed}: "${text}" is gone`);
}

// Many people filling one table and one kanban at once, on bad connections with wrong clocks.
for (let seed = 1; seed <= 60; seed += 1) {
  let state = seed * 7919;
  random = () => { state = (state * 1103515245 + 12345) % 2147483648; return state / 2147483648; };
  const lag = () => 10 + Math.floor(random() * 250);
  const skews = [0, 4000, -4000, 60000];
  const people = await start(seed % 2 ? table() : kanban(), [lag, lag, lag, lag], skews);
  const written = [];
  for (let round = 0; round < 5; round += 1) {
    for (const [i, person] of people.entries()) {
      const text = `${person.name}${round}`;
      written.push(text);
      if (seed % 2) {
        if (round === 4) person.edit((card) => { const made = addRow(card.props); return cell(made.id, "p", text)({ props: made.props }); });
        else person.edit(cell(String(round + 1), ["p", "q", "r"][i] ?? "p", i === 3 ? (written.pop(), person.card().props.rows[round].cells.p) : text));
      } else person.edit(kb((props) => addCard(props, i % 2 ? "todo" : "done", text).props));
      await run(Math.floor(random() * 60));
    }
    await run(Math.floor(random() * 500));
  }
  await run(8000);
  settled();
  for (const text of written) assert.ok(board.objects.c.text.includes(text), `seed ${seed}: "${text}" survived in\n${board.objects.c.text}`);
  const ids = (board.objects.c.props.rows ?? board.objects.c.props.columns.flatMap((column) => column.cards)).map((item) => item.id);
  assert.equal(new Set(ids).size, ids.length, "nothing twice");
}

console.log("PASS: crossing edits merge, offline work, undo beside other people, slow lines, lost answers, reloads, 210 random runs");
