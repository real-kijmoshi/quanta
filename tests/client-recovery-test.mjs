import { documentKind } from "../shared/document-kind.js";
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
const storage = new Map();
globalThis.localStorage = {
  getItem: key => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, value),
  removeItem: key => storage.delete(key),
};
const outbox = await import('../client/src/outbox.js');
const { queueChanges, acknowledgeChanges, readOutbox } = outbox;
const { cacheBoard, readCachedBoard } = await import('../client/src/local-cache.js');
const entity = (id, text, updatedAt) => ({ id, type: 'note', x: 0, y: 0, w: 100, h: 80, text, updatedAt });
const ops = value => ({ objects: { [value.id]: value }, strokes: {}, deleted: {} });
const first = ops(entity('n1', 'first', 1));
queueChanges('a', first);
queueChanges('a', ops(entity('n1', 'later', 2)));
acknowledgeChanges('a', first);
assert.equal(readOutbox('a').objects.n1.text, 'later', 'an old acknowledgement must not clear a newer queued edit');
acknowledgeChanges('a', ops(entity('n1', 'later', 2)));
assert.equal(readOutbox('a'), null);
await cacheBoard({ id: 'legacy', objects: {} });
assert.equal((await readCachedBoard('legacy')).id, 'legacy', 'private-mode/legacy fallback can recover snapshots');

let pending = [];
let fail = false;
let observeEvent = null;
const names = new Map();
const saved = new Map();
let renameError = null;
let failBoardGet = 0;
let holdRename = null;
let listingDown = false;
const statuses = [];
const renames = [];
const workspace = () => ({ folders: [], boards: ['r1', 'r2'].map(id => ({ id, name: names.get(id) ?? id })) });
const board = id => ({ id, name: names.get(id) ?? id, objects: {}, strokes: {}, deleted: {}, settings: {}, rev: 1 });
const environment = {
  ...outbox, demo: false,
  documentKind,
  app: { me: {}, selection: new Set(), peers: new Map() },
  emit: (...args) => observeEvent?.(...args), identity: () => ({ id: 'test-client' }),
  prefs: (key, fallback = null) => saved.get(key) ?? fallback,
  setPrefs: (key, value) => saved.set(key, JSON.parse(JSON.stringify(value))),
  uid: prefix => `${prefix}_new`,
  queueChanges, acknowledgeChanges, readOutbox, cacheBoard, readCachedBoard,
  structuredClone, console, URL,
  window: { addEventListener() {} }, document: { addEventListener() {} },
  setTimeout() { return 1; }, clearTimeout() {}, setInterval() {},
  location: { href: "http://localhost:4173/", protocol: "http:" },
  WebSocket: class { static OPEN = 1; close() {} },
  fetch: async (path, options = {}) => {
    if (!options.method && path.endsWith('/missing')) return { ok: false, status: 404, json: async () => ({ error: 'Board not found' }) };
    if (!options.method && path.startsWith('/api/boards/') && failBoardGet > 0) { failBoardGet -= 1; throw new Error('Network unavailable'); }
    if (!options.method && path === '/api/workspace') {
      if (fail || listingDown) throw new Error('Network unavailable');
      return { ok: true, status: 200, json: async () => workspace() };
    }
    if (!options.method) return { ok: true, status: 200, json: async () => board(path.split('/').at(-1)) };
    if (fail) throw new Error('Network unavailable');
    if (options.method === 'PATCH') {
      const id = path.split('/').at(-1), { name } = JSON.parse(options.body);
      if (holdRename) await holdRename;
      if (renameError) return { ok: false, status: renameError, json: async () => ({ error: 'Rename refused' }) };
      names.set(id, name);
      renames.push([id, name]);
      return { ok: true, status: 200, json: async () => board(id) };
    }
    return new Promise(resolve => pending.push({ path, body: JSON.parse(options.body), resolve }));
  },
};
const context = vm.createContext(environment);
const source = (await readFile(new URL('../client/src/doc.js', import.meta.url), 'utf8')).replace(/^import .*;\r?\n/gm, '').replace(/^export /gm, '');
vm.runInContext(source, context);
vm.runInContext(`state.board = ${JSON.stringify(board('a'))}; state.board.objects.n1 = ${JSON.stringify(entity('n1', 'before request', 1))}; dirty.objects.add('n1');`, context);
const initialFlush = vm.runInContext('flushSave()', context);
assert.equal(pending.length, 1);
vm.runInContext(`state.board.objects.n2 = ${JSON.stringify(entity('n2', 'during request', 2))}; dirty.objects.add('n2');`, context);
const switching = vm.runInContext("openBoard('b')", context);
assert.equal(vm.runInContext('state.board.id', context), 'a', 'switch waits for the active save');
pending.shift().resolve({ ok: true, status: 200, json: async () => ({ rev: 2 }) });
await new Promise(setImmediate);
assert.equal(pending.length, 1, 'edits made during the active save get a second request');
assert.ok(pending[0].body.ops.objects.n2);
pending.shift().resolve({ ok: true, status: 200, json: async () => ({ rev: 3 }) });
await Promise.all([initialFlush, switching]);
assert.equal(vm.runInContext('state.board.id', context), 'b');
assert.equal(readOutbox('a'), null);

fail = true;
vm.runInContext(`state.board.objects.n3 = ${JSON.stringify(entity('n3', 'offline', 3))}; dirty.objects.add('n3');`, context);
await vm.runInContext("openBoard('c')", context);
assert.equal(readOutbox('b').objects.n3.text, 'offline', 'failed saves survive board switching');
await vm.runInContext("openBoard('b')", context);
assert.equal(vm.runInContext('state.board.objects.n3.text', context), 'offline', 'reopening recovers offline edits over the server snapshot');
assert.ok(vm.runInContext("dirty.objects.has('n3')", context));

// A link to a missing board changes nothing, so the app can say so.
assert.equal(await vm.runInContext("openBoard('missing')", context), null);
assert.equal(vm.runInContext('state.board.id', context), 'b', 'no other board is swapped in');

// UI listeners read both stacks synchronously while handling these events.
// Check what they observe, rather than only checking state after undo returns.
const historyEvents = [];
observeEvent = event => {
  if (event !== 'doc:changed' && event !== 'history') return;
  historyEvents.push({
    event,
    canUndo: vm.runInContext('canUndo()', context),
    canRedo: vm.runInContext('canRedo()', context),
    text: vm.runInContext('object("history-note")?.text ?? null', context),
  });
};
const expectHistory = (operation, canUndo, canRedo, text) => {
  historyEvents.length = 0;
  assert.equal(vm.runInContext(`${operation}()`, context), true);
  assert.deepEqual(historyEvents, ['doc:changed', 'history'].map(event => ({ event, canUndo, canRedo, text })),
    `${operation} observers must see the updated document and both completed history stacks`);
};
vm.runInContext(`state.board = ${JSON.stringify(board('history'))}; undoStack.length = 0; redoStack.length = 0;
  addObject({ id: 'history-note', text: 'first' });`, context);
expectHistory('undo', false, true, null);
expectHistory('redo', true, false, 'first');

vm.runInContext(`updateObject('history-note', { text: 'second' }); updateObject('history-note', { text: 'third' });`, context);
expectHistory('undo', true, true, 'second');
expectHistory('undo', true, true, 'first');
expectHistory('undo', false, true, null);
historyEvents.length = 0;
assert.equal(vm.runInContext('undo()', context), false);
assert.deepEqual(historyEvents, [], 'an empty undo stack must not emit changes');
expectHistory('redo', true, true, 'first');
expectHistory('redo', true, true, 'second');
expectHistory('redo', true, false, 'third');
historyEvents.length = 0;
assert.equal(vm.runInContext('redo()', context), false);
assert.deepEqual(historyEvents, [], 'an empty redo stack must not emit changes');
// A mixed paste reconnects copied endpoints, detaches missing ones and undoes as one gesture.
vm.runInContext(`
  const originals = [
    { id: 'a', type: 'note', x: 10, y: 30, props: {} },
    { id: 'b', type: 'text', x: 80, y: 40, props: {} },
    { id: 'c', type: 'arrow', x: 20, y: 40, props: { from: 'a', to: 'b' } },
  ];
  transact(() => {
    insertCopies(originals, 24, 50);
    addStrokes([{ id: 'ink_copy', points: [[34, 80, 0.6]] }]);
  });
`, context);
assert.equal(vm.runInContext('object("ar_new").props.from', context), 'no_new');
assert.equal(vm.runInContext('object("ar_new").props.to', context), 'te_new');
assert.equal(vm.runInContext('object("no_new").y', context), 80);
assert.equal(vm.runInContext('originals[2].props.from', context), 'a');
assert.equal(vm.runInContext('undo(); objectList().length', context), 1);
assert.equal(vm.runInContext('strokeList().length', context), 0);
assert.equal(vm.runInContext('insertCopies(originals.slice(1), 0, 0)[1].props.from', context), null);
vm.runInContext('undo()', context);

vm.runInContext("removeObjects(['history-note']); const restoreNote = undoCurrentEntry();", context);
assert.equal(vm.runInContext('historyDescription()', context), 'restore note');
assert.equal(vm.runInContext('restoreNote()', context), true);
assert.equal(vm.runInContext('restoreNote()', context), false, 'a stale undo cannot affect another entry');
vm.runInContext("updateObject('history-note', { text: 'latest' })", context);
assert.equal(vm.runInContext('restoreNote()', context), false);
assert.equal(vm.runInContext('object("history-note").text', context), 'latest');

// A large import should update the DOM once and retain connector references
// across undo/redo, while respecting the existing layer order.
historyEvents.length = 0;
vm.runInContext(`addObjectBatch(add => {
  add({ id: "batch-frame", type: "frame" });
  add({ id: "batch-a", z: 120 });
  add({ id: "batch-b" });
  add({ id: "batch-line", type: "arrow", props: { from: "batch-a", to: "batch-b" } });
});`, context);
assert.equal(historyEvents.filter(item => item.event === "doc:changed").length, 1);
assert.equal(vm.runInContext('object("batch-frame").z', context), -1000);
assert.equal(vm.runInContext('object("batch-b").z', context), 121);
assert.equal(vm.runInContext('undo(); objectList().length', context), 1);
assert.equal(vm.runInContext('redo(); object(object("batch-line").props.to).z', context), 121);
vm.runInContext('undo()', context);

// A rename made while the server is down is queued, not dropped: it survives a
// reconnect, is persisted, and the client never says "Saved" while it is pending.
const run = code => vm.runInContext(code, context);
const sockets = [];
context.WebSocket = class { static OPEN = 1; constructor() { this.readyState = 1; sockets.push(this); } send() {} close() {} };
observeEvent = (event, value) => {
  if (event === 'status') statuses.push(value);
  if (event === 'rename:failed') statuses.push(`failed:${value.name}`);
};
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(setImmediate); };
const reconnect = async () => { run('connectSync()'); sockets.at(-1).onmessage({ data: JSON.stringify({ type: 'hello', peers: [] }) }); await settle(); };
const message = data => sockets.at(-1).onmessage({ data: JSON.stringify(data) });

run('state.board = null; dirty.objects.clear(); dirty.strokes.clear(); dirty.settings = false;');
fail = false;
await run('loadWorkspace()');
await run("openBoard('r1')");
// The reported repro: rename while the server is stopped, then restart it.
fail = true;
sockets.at(-1).onclose();
await run("renameBoard('r1', 'Renamed while stopped')");
fail = false;
await reconnect();
assert.deepEqual({ shown: run('state.board.name'), onServer: names.get('r1'), status: run('state.status') },
  { shown: 'Renamed while stopped', onServer: 'Renamed while stopped', status: 'saved' }, 'an offline rename must reach the server');
names.delete('r1');
await run('loadWorkspace()');
await run("openBoard('r1')");
fail = true;
sockets.at(-1).onclose();
await run("renameBoard('r1', 'Offline name')");
await run("renameBoard('r2', 'Other offline name')");
assert.equal(run('state.status'), 'offline');
assert.deepEqual(run('state.workspace.boards.map(b => b.name)'), ['Offline name', 'Other offline name']);
// Updates that still carry the old name must not undo a pending rename.
for (const data of [
  { type: 'meta', boardId: 'r1', name: 'r1', settings: {} },
  { type: 'board', board: board('r1') },
  { type: 'workspace', workspace: workspace() },
]) {
  message(data);
  assert.equal(run('state.board.name'), 'Offline name', `${data.type} keeps the pending name`);
  assert.equal(run('state.workspace.boards[0].name'), 'Offline name');
}
// The server answers reads before it accepts the rename: still not "Saved".
fail = false;
renameError = 503;
statuses.length = 0;
await reconnect();
assert.equal(run('state.board.name'), 'Offline name');
assert.equal(run('state.status'), 'error');
assert.ok(!statuses.includes('saved'), 'never "Saved" while a rename is pending');
// A reload keeps the queued names; they are sent once the server accepts them.
await run("openBoard('r2')");
assert.equal(run('state.board.name'), 'Other offline name');
renameError = null;
await run('loadWorkspace()');
assert.equal(names.get('r1'), 'Offline name');
assert.equal(names.get('r2'), 'Other offline name');
await reconnect();
assert.equal(run('state.status'), 'saved');
assert.equal(run('state.board.name'), 'Other offline name');
assert.deepEqual(outbox.readRenames(), {});

// A newer name typed while an older one is in flight wins, and A → B → A works.
let release;
holdRename = new Promise(resolve => { release = resolve; });
renames.length = 0;
const renaming = [run("renameBoard('r2', 'A')"), run("renameBoard('r2', 'B')"), run("renameBoard('r2', 'A')"), run("renameBoard('r2', 'C')")];
assert.notEqual(run('state.status'), 'saved', 'a rename in flight is not saved yet');
holdRename = null;
release();
await Promise.all(renaming);
assert.deepEqual(renames, [['r2', 'A'], ['r2', 'C']]);
assert.equal(run('state.status'), 'saved');

// A rename the server refuses for good is reported and reverted, never "Saved".
fail = true;
await run("renameBoard('r2', 'Forbidden')");
fail = false;
renameError = 403;
statuses.length = 0;
await reconnect();
assert.ok(statuses.includes('failed:Forbidden'), 'the user is told');
assert.ok(!statuses.includes('saved'));
assert.equal(run('state.status'), 'rename-failed');
assert.equal(run('state.board.name'), 'C');
assert.equal(run('state.workspace.boards[1].name'), 'C');
assert.deepEqual(outbox.readRenames(), {});
renameError = null;

// If the follow-up read fails too, the rejected name still reverts to the last
// name the server confirmed, never staying on screen.
fail = true;
await run("renameBoard('r2', 'Rejected offline')");
fail = false;
renameError = 403;
failBoardGet = 1;
statuses.length = 0;
await reconnect();
assert.equal(run('state.status'), 'rename-failed');
assert.equal(run('state.board.name'), 'C');
assert.equal(run('state.workspace.boards[1].name'), 'C');
assert.deepEqual(outbox.readRenames(), {});
renameError = null;

// A queued rename that succeeds over HTTP clears a stale offline status even
// while the WebSocket stays down.
sockets.at(-1).onclose();
fail = true;
await run("renameBoard('r1', 'HTTP only')");
assert.equal(run('state.status'), 'offline');
fail = false;
await run('loadWorkspace()');
assert.equal(names.get('r1'), 'HTTP only');
assert.equal(run('state.status'), 'saved');
assert.equal(run('app.online'), false);
assert.deepEqual(outbox.readRenames(), {});

// With no server at all (page loaded offline) the rename waits for the next load.
fail = true;
await run('loadWorkspace()');
await run("renameBoard('r1', 'Serverless name')");
assert.deepEqual(outbox.readRenames(), { r1: 'Serverless name' });
fail = false;
await run('loadWorkspace()');
assert.equal(names.get('r1'), 'Serverless name');

// A refusal during startup, before anything is loaded, keeps the cached listing.
outbox.queueRename('r1', 'Refused at startup');
renameError = 403;
listingDown = true;
run('state.board = null; state.workspace = { folders: [], boards: [] }');
await run('loadWorkspace()');
assert.deepEqual(run('state.workspace.boards.map(b => b.id)'), ['r1', 'r2'], 'the cached listing survives');
assert.deepEqual(outbox.readRenames(), {});
renameError = null;
listingDown = false;

// The website demo has no server, so nothing is queued for one.
environment.demo = context.demo = true;
await run('loadWorkspace()');
await run("renameBoard('r1', 'Demo name')");
assert.deepEqual(outbox.readRenames(), {});

console.log('PASS: offline rename queueing, replay, precedence, refusal and serverless recovery');
console.log('PASS: offline outbox, version-aware acknowledgements, cache fallback, save-in-flight switching, recovery after failed saves, and atomic undo/redo notifications');
