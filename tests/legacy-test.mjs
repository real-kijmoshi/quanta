// Old notebooks open as ordinary boards, and a view-only guest cannot change anything.
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import vm from 'node:vm';

const storage = new Map();
globalThis.localStorage = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) };
const outbox = await import('../packages/client/src/outbox.js');
const { cacheBoard, readCachedBoard } = await import('../packages/client/src/local-cache.js');
const fixture = JSON.parse(await readFile(new URL('./fixtures/notebook-0.14.json', import.meta.url), 'utf8'));
const strip = text => text.replace(/^import .*;\r?\n/gm, '').replace(/^export /gm, '');

const requests = [];
const events = [];
const toasts = [];
const sockets = [];
class Socket {
  static OPEN = 1;
  constructor(url) { this.url = String(url); this.readyState = 1; this.sent = []; sockets.push(this); }
  send(message) { this.sent.push(message); }
  close() {}
}
const environment = {
  ...outbox, cacheBoard, readCachedBoard, demo: false, console, URL, structuredClone,
  app: { me: {}, selection: new Set(), peers: new Map() },
  emit: (...args) => events.push(args), identity: () => ({ id: 'me', name: 'Me', color: '#000' }),
  prefs: (key, fallback = null) => fallback, setPrefs() {}, toast: (...args) => toasts.push(args), uid: prefix => `${prefix}_new`,
  window: { addEventListener() {} }, document: { addEventListener() {} },
  setTimeout() { return 1; }, clearTimeout() {}, setInterval() {},
  location: { href: 'http://localhost:4173/', protocol: 'http:' },
  WebSocket: Socket,
  fetch: async (path, options = {}) => {
    requests.push([options.method ?? 'GET', path]);
    if (!options.method && path === `/api/boards/${fixture.id}`) return { ok: true, status: 200, json: async () => structuredClone(fixture) };
    return { ok: true, status: 200, json: async () => ({}) };
  },
};
const context = vm.createContext(environment);
const run = code => vm.runInContext(code, context);
run(strip(await readFile(new URL('../packages/client/src/doc.js', import.meta.url), 'utf8')));
run("state.workspace = { folders: [], boards: [{ id: 'b_nb014', name: 'Physics lectures' }], access: { owner: true } };");

// ---------------------------------------------------- a 0.14 notebook opens as a board
await run("openBoard('b_nb014')");
await new Promise(setImmediate);
const opened = JSON.parse(run('JSON.stringify(state.board)'));
assert.deepEqual(opened.objects, fixture.objects, 'cards, pages and PDF slides are intact');
assert.deepEqual(opened.strokes, fixture.strokes, 'ink is intact');
assert.deepEqual(opened.settings, fixture.settings, 'settings, including notesNotebook, are kept as they were');
assert.equal(opened.kind, 'notebook', 'the stored kind is neither read nor rewritten');
assert.equal(run('dirty.objects.size + dirty.strokes.size + (dirty.settings ? 1 : 0)'), 0, 'opening marks nothing as changed');
assert.deepEqual(requests.filter(([method]) => method !== 'GET'), [], 'opening saves nothing');
assert.equal(outbox.readOutbox('b_nb014'), null, 'opening queues nothing');
assert.ok(run('canEdit()'), 'a notebook is editable like any board');

// Pages are ordinary frames, listed in reading order.
let counter = 0;
const frames = vm.createContext({ uid: prefix => `${prefix}_${counter++}`, objectList: () => Object.values(opened.objects).sort((a, b) => (a.z ?? 0) - (b.z ?? 0)), ...Object.fromEntries(['$', 'el', 'toast', 'addObject', 'state', 'strokeList', 'transact', 'uploadAsset', 'nodeFor', 'select', 'paintStroke', 'strokeBounds', 'boxesTouch', 'centerOn', 'contentBounds', 'fitRect', 'shellRect'].map(name => [name, () => {}])) });
vm.runInContext(strip(await readFile(new URL('../packages/client/src/frames.js', import.meta.url), 'utf8')), frames);
const listed = vm.runInContext('frames().map((f) => f.id)', frames);
assert.deepEqual(listed, ['fr_page1', 'fr_page2', 'fr_pdf'], 'pages show up as frames, top to bottom');
assert.deepEqual(vm.runInContext('frames().filter((f) => f.props.page).map((f) => f.props.paper)', frames), ['ruled', 'graph', 'none'], 'paper is kept');


// No client code reads the old markers.
const files = (await readdir(new URL('../packages/client/src/', import.meta.url))).filter(name => name.endsWith('.js'));
for (const name of files) {
  const text = await readFile(new URL(`../packages/client/src/${name}`, import.meta.url), 'utf8');
  assert.doesNotMatch(text, /notesNotebook|isNotebook|documentKind|document-kind/, `${name} ignores notebook markers`);
}

// -------------------------------------------------------------- view-only guests
run("state.workspace.access = { owner: false, readOnly: true, boardId: 'b_nb014' }; ");
const before = run('JSON.stringify(state.board.objects) + JSON.stringify(state.board.strokes)');
assert.equal(run('canEdit()'), false);
run("addObject({ type: 'note', x: 1, y: 1 })");
run("updateObject('no_card', { text: 'changed' })");
run("updateObjects(['no_card'], () => ({ x: 5 }))");
assert.equal(run("removeObjects(['no_card', 'ma_free'])"), 0);
assert.equal(run("duplicateObjects(['no_card']).length"), 0);
run("addStroke({ id: 'st_new', tool: 'pen', points: [[0, 0, 1], [5, 5, 1]] })");
assert.equal(run("removeStrokes(['st_a'])"), 0);
run("updateStrokes(['st_a'], () => ({ color: '#fff' }))");
run("setBoardSettings({ background: 'grid' })");
assert.equal(run('JSON.stringify(state.board.objects) + JSON.stringify(state.board.strokes)'), before, 'nothing changed');
assert.equal(run('state.board.settings.background'), 'blank');
assert.equal(run('dirty.objects.size + dirty.strokes.size + (dirty.settings ? 1 : 0)'), 0, 'nothing is queued to save');
assert.equal(toasts.length, 1, 'the refusal is polite and not repeated for every attempt');
assert.match(toasts[0][0], /view this board but not change it/);

run("state.workspace.access = { owner: true };");
run("addObject({ type: 'note', x: 1, y: 1, id: 'n_ok' })");
assert.ok(run("object('n_ok')"), 'editing works again once the access allows it');

// ------------------------------------------------------------------- live signals
run('connectSync()');
const socket = sockets.at(-1);
assert.ok(socket, 'the board opens a live connection');
assert.equal(run("sendSignal('laser', { x: 10, y: 20 })"), true);
assert.deepEqual(JSON.parse(socket.sent.at(-1)), { type: 'signal', kind: 'laser', data: { x: 10, y: 20 } });
assert.equal(run("sendSignal('Bad Kind', {})"), false, 'kinds are lowercase slugs');
assert.equal(run("sendSignal('9lives', {})"), false);
assert.equal(run(`sendSignal('big', { text: ${JSON.stringify('x'.repeat(9000))} })`), false, 'messages stay under 8 KB');
const sent = socket.sent.length;
run("sendSignal('vote-tick')");
assert.equal(socket.sent.length, sent + 1, 'data is optional');

events.length = 0;
socket.onmessage({ data: JSON.stringify({ type: 'signal', from: 'c2', name: 'Ola', kind: 'laser', data: { x: 1 } }) });
assert.equal(JSON.stringify(events.find(([name]) => name === 'signal')), JSON.stringify(['signal', { from: 'c2', name: 'Ola', kind: 'laser', data: { x: 1 } }]), 'an incoming signal reaches the bus');
run("state.serverless = true");
assert.equal(run("sendSignal('laser', {})"), false, 'no connection, no signal');

console.log('PASS: 0.14 notebook opens as a board untouched, view-only guests cannot edit, live signals send and arrive');
