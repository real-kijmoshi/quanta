// Node 22, no project imports. PASS here means the predicted outcome was observed,
// including a counterexample. The contract runner instead requires safe outcomes.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

// Verbatim from client/src/doc.js:381-411 at 7d254b0.
function applyChanges(local, remote) {
  const ids = [];
  let ink = false;
  for (const kind of ["objects", "strokes"]) {
    for (const [id, value] of Object.entries(remote[kind] ?? {})) {
      if (!value) continue;
      const at = value.updatedAt ?? 0;
      if ((local.deleted[id] ?? 0) >= at) continue;
      const mine = local[kind][id];
      if (!mine || at > (mine.updatedAt ?? 0)) {
        local[kind][id] = value;
        if (kind === "objects") ids.push(id);
        else ink = true;
      }
    }
  }
  for (const [id, raw] of Object.entries(remote.deleted ?? {})) {
    const at = Number(raw) || 0;
    local.deleted[id] = Math.max(at, local.deleted[id] ?? 0);
    if (local.objects[id] && (local.objects[id].updatedAt ?? 0) <= at) {
      delete local.objects[id];
      ids.push(id);
    }
    if (local.strokes[id] && (local.strokes[id].updatedAt ?? 0) <= at) {
      delete local.strokes[id];
      ink = true;
    }
  }
  if (remote.settings) local.settings = { ...local.settings, ...remote.settings };
  return { ids, ink };
}

export const seed = Number(process.env.SEED ?? 0x51ac2026) >>> 0;
const day = 86_400_000, now = 1_800_000_000_000, id = 'b_sync';
export const cap = 32 * 1024 ** 2;
const clone = structuredClone;
export const board = (patch = {}) => ({
  id, kind: 'board', name: 'Board', updatedAt: now, rev: 1,
  objects: {}, strokes: {}, deleted: {}, settings: { background: 'dots' }, ...patch,
});
const ops = (patch = {}) => ({ objects: {}, strokes: {}, deleted: {}, ...patch });
const note = (text, updatedAt, id = 'x') => ({
  id, text, updatedAt, type: 'note', x: 0, y: 0, w: 100, h: 80, z: 1, props: {},
});
const ink = (color, updatedAt, id = 'x') => ({
  id, color, updatedAt, tool: 'pen', width: 3, points: [[0, 0], [10, 10]],
});
const put = (text, at, key = 'x') => ops({ objects: { [key]: note(text, at, key) } });
const remove = at => ops({ deleted: { x: at } });
const settings = (background, grid) => ops({ settings: { background, grid } });
const msg = (type, fields) => ({ type, boardId: id, ...fields });
const hello = doc => msg('hello', { board: doc, name: 'Peer', color: '#112233', version: 1 });
const delta = ops => msg('ops', { ops });
const rename = (name, at) => msg('rename', { name, at });

function random(seed) {
  return () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
}
function shuffle(values, next) {
  const result = values.slice();
  for (let i = result.length - 1; i; i--) {
    const j = Math.floor(next() / 2 ** 32 * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

export function mergeCases(test, merge) {
  const fold = (...messages) => {
    const doc = board();
    for (const m of messages) merge(doc, clone(m));
    return doc;
  };
  for (const [kind, value] of [['objects', note], ['strokes', ink]]) {
    test('tie-' + kind, false, () => {
      const a = { [kind]: { x: value('#111111', 2) } };
      const b = { [kind]: { x: value('#222222', 2) } };
      assert.deepEqual(fold(a, b, b)[kind], fold(b, a, a)[kind]);
    });
  }
  test('seeded-replay', true, () => {
    const next = random(seed);
    for (let i = 0; i < 128; i++) {
      const batch = [put('old', 1), remove(2), put('live', 3), remove(2),
        { strokes: { y: ink('#111111', 4, 'y') } }, { deleted: { y: 4 } }];
      const result = fold(...shuffle(batch, next), ...shuffle(batch, next));
      assert.equal(result.objects.x.text, 'live');
      assert.deepEqual(result.strokes, {});
      assert.equal(result.deleted.y, 4);
      assert.ok((result.deleted.x ?? 0) < 3);
    }
  });
  test('seeded-split', false, () => {
    const next = random(seed);
    let splits = 0;
    for (let i = 0; i < 128; i++) {
      const batch = [put('A', 3), put('B', 3), remove(2), put('old', 1), put('B', 3)];
      const a = fold(...shuffle(batch, next)), b = fold(...shuffle(batch, next));
      const snapshot = clone(a);
      merge(a, clone(b));
      merge(b, snapshot);
      if (a.objects.x.text !== b.objects.x.text) splits++;
    }
    assert.equal(splits, 0, splits + '/128 schedules still split after hello');
  });
  test('zero-time', false, () => assert.ok(fold(put('legacy', undefined)).objects.x));
  test('delete-tie', true, () => {
    for (const t of [1, 2]) {
      assert.deepEqual(fold(put('old', t), remove(2)), fold(remove(2), put('old', t)));
      assert.equal(fold(remove(2), board(put('old', t))).objects.x, undefined);
    }
  });
  test('delete-vs-later-write', true, () => {
    for (const doc of [fold(remove(2), put('new', 3)), fold(put('new', 3), remove(2))]) {
      assert.equal(doc.objects.x.text, 'new');
      assert.ok((doc.deleted.x ?? 0) < 3);
    }
  });
  test('skew-edit', false, () => {
    const fast = fold(put('fast', now + day)), slow = clone(fast);
    // Local updateObject overwrites directly after observing the fast write.
    slow.objects.x = note('causally later', now + 1);
    merge(fast, slow);
    merge(slow, fast);
    assert.equal(slow.objects.x.text, 'causally later');
  });
  test('skew-delete', false, () => {
    const local = board(remove(now + 1));
    merge(local, board(put('pre-delete', now + day)));
    assert.equal(local.objects.x, undefined);
  });
  test('clock-rollback', false, () => {
    const a = fold(remove(10), put('restored', 11));
    a.objects.x = note('rollback', 9);
    const b = fold(a);
    merge(a, clone(a));
    assert.deepEqual(a, b);
    assert.ok(a.objects.x);
  });
  test('pruned-hello', false, () => {
    const a = fold(remove(2));
    delete a.deleted.x; // counterfactual TTL/compaction
    merge(a, board(put('old', 1)));
    assert.equal(a.objects.x, undefined);
  });
  test('cross-kind', false, () => {
    const a = board({ ...put('note', 1), strokes: { x: ink('#222222', 2) } });
    merge(a, remove(3)); // erase pen only
    assert.ok(a.objects.x);
  });
  test('cross-kind-order', true, () => {
    const stroke = { strokes: { x: ink('#111111', 3) } };
    assert.deepEqual(fold(put('old', 1), remove(2), stroke), fold(put('old', 1), stroke, remove(2)));
  });
  test('field-loss', false, () => {
    const move = put('original', 3);
    move.objects.x.x = 40;
    const doc = fold(put('typed', 2), move);
    assert.equal(doc.objects.x.x, 40);
    assert.equal(doc.objects.x.text, 'typed');
  });
  test('settings-split', false, () => {
    const a = settings('lines', 10), b = settings('dots', 20);
    assert.deepEqual(fold(a, b).settings, fold(b, a).settings);
  });
  test('settings-patch', true, () => {
    assert.deepEqual(fold({ settings: { grid: 20 } }).settings, { background: 'dots', grid: 20 });
  });
  test('render-order', false, () => {
    const layer = (key, color) => ({
      ...put(key, 1, key), strokes: { [key + 's']: ink(color, 1, key + 's') },
    });
    const a = layer('a', '#111111'), b = layer('b', '#222222');
    const order = d => [Object.values(d.objects).sort((a, b) => a.z - b.z), Object.values(d.strokes)]
      .map(values => values.map(v => v.id));
    assert.deepEqual(order(fold(a, b)), order(fold(b, a)));
  });
  test('board-time', false, () => {
    const d = fold(put('later remote', now + 100));
    assert.ok(d.updatedAt > now);
  });
  test('growth', false, () => {
    const d = board();
    for (let i = 0; i < 4096; i++) merge(d, { deleted: { ['ink_' + i]: now + i } });
    assert.ok(Object.keys(d.deleted).length < 4096, 'all 4096 distinct tombstones retained');
  });
}

// One possible implementation of unspecified choices in sections 4 and 5.2.
// This is a witness for an underspecified contract, never a claim about shipping code.
function modelSync({ room, boardId, me, getBoard, onBoard, applyRemote, onRename, validate }) {
  let at = 0, pending, timer;
  const send = (to, m) => room.send(to, m);
  room.on('peer:open', to => {
    if (getBoard()) send(to, { ...hello(getBoard()), ...me() });
  });
  room.on('message', ({ message }) => {
    const m = validate(message);
    if (!m || m.boardId !== boardId) return;
    if (m.type === 'hello') getBoard() ? applyRemote(m.board) : onBoard(m.board);
    if (m.type === 'ops' && getBoard()) applyRemote(m.ops);
    if (m.type === 'rename' && m.at > at) { at = m.at; onRename(m.name); }
  });
  function flush() {
    if (room.bufferedAmount() > 1024 ** 2) {
      timer ??= setTimeout(() => { timer = null; flush(); }, 20);
      return;
    }
    send(null, delta(pending));
    pending = null;
  }
  return {
    sendOps(update) {
      pending ??= ops();
      // Keep independent maxima in the queue, including pending deletes.
      applyChanges(pending, update);
      flush();
    },
    sendRename(name) { at = Date.now(); send(null, rename(name, at)); },
    close() { clearTimeout(timer); },
  };
}

export function syncCases(test, createBoardSync, merge, validate = m => m) {
  function scenario(label, safe, run) {
    test(label, safe, async () => {
      const endpoints = [];
      function endpoint(doc = board(), { slow = false, reject = false, drop = false } = {}) {
        const events = new Map(), sent = [], delivered = [], peers = new Map();
        let staged, count = 0;
        const room = {
          id: 'room', ready: Promise.resolve(), status: 'online', self: 'self' + endpoints.length, peers,
          bufferedAmount: () => room.busy ? 2 ** 21 : 0,
          on(event, fn) {
            if (!events.has(event)) events.set(event, new Set());
            events.get(event).add(fn);
            return () => events.get(event).delete(fn);
          },
          send(to, message) {
            const wire = JSON.stringify(message);
            const bytes = Buffer.byteLength(wire);
            sent.push({ to, type: message.type, bytes });
            if (room.reject || bytes > cap) return false;
            if (!room.drop) delivered.push(JSON.parse(wire));
            return true;
          },
          leave() {}, reject, drop,
        };
        function emit(event, data) { for (const f of events.get(event) ?? []) f(data); }
        const sync = createBoardSync({
          room, boardId: id, me: () => ({ name: room.self, color: '#223344' }),
          getBoard: () => doc, validate,
          onBoard: d => { count++; if (slow) staged = d; else doc = d; },
          applyRemote: changes => { if (doc) merge(doc, changes); },
          onRename: name => { if (doc) doc.name = name; },
          onPresence() {}, onPeerLeft() {},
        });
        endpoints.push(sync);
        return {
          room, sync, sent, delivered, get doc() { return doc; }, get installs() { return count; },
          open(peer = 'peer1') { peers.set(peer, { open: true }); emit('peer:open', peer); },
          receive(message, from = 'peer1') { emit('message', { from, message: clone(message) }); },
          installed() { doc = staged; },
        };
      }
      try { await run(endpoint); }
      finally { for (const sync of endpoints) sync.close(); }
    });
  }
  scenario('open-and-filter', true, make => {
    const e = make(board(put('mine', now)));
    e.open();
    assert.equal(e.sent[0]?.to, 'peer1');
    assert.equal(e.delivered[0]?.type, 'hello');
    assert.equal(e.delivered[0]?.board.objects.x.text, 'mine');
    e.receive({ ...delta(remove(now + 1)), boardId: 'other' });
    assert.ok(e.doc.objects.x);
  });
  scenario('late-hello', true, make => {
    const e = make();
    e.open(); e.open('peer2');
    e.receive(delta(put('new', 3)));
    e.receive(hello(board(put('old', 2))), 'peer2');
    e.receive(delta(put('new', 3)));
    assert.equal(e.doc.objects.x.text, 'new');
  });
  scenario('late-settings', false, make => {
    const e = make();
    e.open(); e.open('peer2');
    e.receive(delta({ settings: { background: 'lines', grid: 20, updatedAt: 2 } }));
    e.receive(hello(board()), 'peer2');
    assert.equal(e.doc.settings.background, 'lines');
  });
  scenario('before-hello', false, make => {
    const e = make(null);
    e.open(); e.open('peer2');
    e.receive(delta(put('early', 3)));
    e.receive(hello(board()), 'peer2');
    assert.equal(e.doc?.objects.x?.text, 'early');
  });
  scenario('install-gap', false, async make => {
    const e = make(null, { slow: true });
    e.open();
    e.receive(hello(board()));
    e.receive(delta(put('during save', 3)));
    e.installed();
    await delay(120);
    assert.equal(e.doc?.objects.x?.text, 'during save');
  });
  scenario('guest-edit', true, make => {
    const e = make(null);
    e.open(); e.open('peer2');
    e.receive(hello(board(put('old', 1))));
    e.doc.objects.x = note('typing', 3);
    e.receive(hello(board(put('other', 2, 'y'))), 'peer2');
    assert.equal(e.installs, 1);
    assert.equal(e.doc.objects.x.text, 'typing');
    assert.ok(e.doc.objects.y);
  });
  scenario('rename-order', true, make => {
    const e = make();
    e.open(); e.open('peer2');
    e.receive(rename('later', now + 1));
    e.receive(rename('earlier', now), 'peer2');
    e.receive(rename('later', now + 1));
    assert.equal(e.doc.name, 'later');
  });
  scenario('rename-tie', false, make => {
    const a = make(), b = make();
    a.open(b.room.self); b.open(a.room.self);
    const orig = Date.now;
    try {
      Date.now = () => now;
      for (const [e, name] of [[a, 'Alpha'], [b, 'Beta']]) {
        e.doc.name = name;
        e.sync.sendRename(name);
      }
    } finally { Date.now = orig; }
    for (const [e, peer] of [[a, b], [b, a]]) {
      const m = peer.delivered.find(m => m.type === 'rename');
      assert.ok(m);
      e.receive(m, peer.room.self);
    }
    assert.equal(a.doc.name, b.doc.name);
  });
  scenario('rename-restart', false, make => {
    const a = make();
    a.open(); a.receive(rename('new', now + 1));
    assert.equal(a.doc.name, 'new');
    const b = make({ ...clone(a.doc), renamedAt: now + 1 });
    b.open(); b.receive(rename('stale', now));
    assert.equal(b.doc.name, 'new');
  });
  scenario('rename-hello', false, make => {
    const e = make(board({ name: 'stale', renamedAt: 1 }));
    e.open();
    e.receive(hello(board({ name: 'new', renamedAt: 2 })));
    assert.equal(e.doc.name, 'new');
  });
  scenario('observed-skew', false, make => {
    const e = make();
    e.open();
    e.receive(delta(put('fast', now + day)));
    e.doc.objects.x = note('observed and edited', now);
    e.sync.sendOps(put('observed and edited', now));
    e.receive(hello(board(put('fast', now + day))));
    assert.equal(e.doc.objects.x.text, 'observed and edited');
  });
  scenario('skew-before-tick', false, make => {
    const e = make(board(put('fast', now + day)));
    e.open();
    e.doc.objects.x = note('typing', now);
    e.receive(hello(board(put('fast', now + day))));
    e.sync.sendOps(ops({ objects: { x: e.doc.objects.x } }));
    assert.equal(e.doc.objects.x.text, 'typing');
  });
  scenario('settings-fields', false, make => {
    const e = make(board({ settings: { grid: 10, background: 'lines', updatedAt: 2 } }));
    e.open();
    e.receive(delta({ settings: { grid: 20, background: 'dots', updatedAt: 3 } }));
    assert.equal(e.doc.settings.grid, 20);
    assert.equal(e.doc.settings.background, 'lines');
  });
  scenario('guest-rename', false, make => {
    const e = make(null);
    e.open(); e.open('peer2');
    e.receive(rename('new', 2));
    e.receive(hello(board({ name: 'before', renamedAt: 1 })), 'peer2');
    assert.equal(e.doc.name, 'new');
  });
  scenario('resend-stale', true, make => {
    const e = make(board(put('old', 1)));
    e.open();
    const sent = put('old', 1);
    e.sync.sendOps(sent);
    e.receive(delta(put('peer', 5)));
    assert.equal(e.doc.objects.x.text, 'peer');
    e.sync.sendOps(sent); // retry cached local operation, not a new edit
    assert.equal(e.doc.objects.x.text, 'peer');
  });
  scenario('ordinary-delete', true, make => {
    const e = make(board(put('mine', Date.now() - 10)));
    e.open();
    e.receive(hello(board(remove(Date.now()))));
    assert.ok(!e.doc.objects.x);
  });
  scenario('future-wipe', false, make => {
    const e = make(board({ ...put('mine', Date.now() - 10), strokes: { ink_y: ink('#222222', Date.now() - 10, 'ink_y') } }));
    e.open();
    const future = Date.now() + 3650 * day;
    e.receive(hello(board({ deleted: { x: future, ink_y: future } })));
    e.receive(delta(put('recovery', Date.now() + 1)));
    assert.ok(e.doc.objects.x && e.doc.strokes.ink_y, 'both ids removed or recovery suppressed');
  });
  scenario('backpressure', true, async make => {
    const e = make();
    e.open();
    e.room.busy = true;
    for (const op of [put('new', 5), remove(4), put('old', 1), put('y', 2, 'y'), remove(6)]) {
      e.sync.sendOps(op);
    }
    assert.ok(!e.sent.some(m => m.type === 'ops'));
    e.room.busy = false;
    await delay(500);
    const d = board(put('before', 1));
    for (const m of e.delivered) if (m.type === 'ops') merge(d, m.ops);
    assert.ok(d.deleted.x >= 6);
    assert.ok(!d.objects.x && d.objects.y);
  });
  for (const kind of ['reject', 'drop']) {
    scenario('send-' + kind, false, async make => {
      const a = make(), b = make();
      a.open(); b.open();
      a.room[kind] = true;
      const change = put('m'.repeat(32768), now, 'lost');
      merge(a.doc, change);
      a.sync.sendOps(change);
      await delay(50);
      a.room[kind] = false;
      const later = put('later', now + 1, 'other');
      merge(a.doc, later);
      a.sync.sendOps(later);
      await delay(500);
      for (const m of a.delivered) b.receive(m);
      assert.ok(b.doc.objects.other);
      assert.ok(b.doc.objects.lost, 'missing op after next tick');
    });
  }
  scenario('oversize', false, make => {
    const e = make(board(put('é'.repeat(cap / 2), now)));
    e.open();
    assert.ok(e.sent.some(m => m.bytes > cap), 'expected a complete oversized hello attempt');
    assert.ok(e.delivered.some(m => m.type === 'hello'), 'guest receives no complete board');
  });
}

// Abstract device schedules. Storage calls commit atomically or abort. Termination
// discards volatile work. No assumption about how likely a given failure is.
function deviceCases(test) {
  function device() {
    const d = { disk: board(), live: board(), outbox: ops(), fallback: null, dirty: new Set() };
    d.edit = (key, text, at) => {
      d.live.objects[key] = note(text, at, key);
      d.dirty.add(key);
      d.live.updatedAt = at;
    };
    d.tick = (space = true) => {
      if (!space) return false;
      for (const key of d.dirty) d.outbox.objects[key] = clone(d.live.objects[key]);
      return true; // takeOps(false), no server ack
    };
    d.commit = (abort = false) => {
      if (abort) d.fallback = clone(d.live);
      else d.disk = clone(d.live);
    };
    d.reopen = () => {
      const doc = clone(d.disk ?? d.fallback ?? board());
      applyChanges(doc, clone(d.outbox));
      return doc;
    };
    return d;
  }
  for (const [label, tick, space, safe] of [
    ['pre-tick', false, true, false], ['journal-recovery', true, true, true],
    ['quota-gap', true, false, false], ['pagehide-journal', true, true, true],
  ]) {
    test(label, safe, () => {
      const d = device();
      d.edit('x', 'local', 2);
      if (tick) d.tick(space); // timer or pagehide, snapshot not committed
      assert.equal(d.reopen().objects.x?.text, 'local');
    });
  }
  test('remote-only', false, () => {
    const d = device();
    applyChanges(d.live, put('remote', 2));
    d.tick(); // even a pagehide journal has no remote dirty id
    assert.ok(d.reopen().objects.x);
  });
  test('dirty-overwrite', false, () => {
    const d = device();
    d.edit('x', 'typing', 2);
    applyChanges(d.live, put('remote', 3));
    d.tick();
    assert.equal(d.outbox.objects.x.text, 'typing');
  });
  test('outbox-retained', false, () => {
    const d = device();
    for (let i = 0; i < 50; i++) d.edit('n' + i, 'local', i + 1);
    d.tick(); d.commit();
    assert.equal(Object.keys(d.outbox.objects).length, 0);
  });
  test('outbox-settings', false, () => {
    const d = device();
    d.live.settings = { background: 'lines' };
    d.outbox.settings = clone(d.live.settings);
    applyChanges(d.live, { settings: { background: 'dots' } });
    d.commit();
    assert.deepEqual(d.reopen().settings, d.live.settings);
  });
  test('outbox-undo', false, () => {
    const d = device();
    d.outbox.deleted.x = 2;
    d.edit('x', 'undo', 2); // same clock tick, undo removes only the live tombstone
    d.tick(); d.commit();
    assert.ok(d.reopen().objects.x);
  });
  test('quota-shadow', false, () => {
    const d = device();
    applyChanges(d.live, put('remote', 2));
    d.commit(true);
    assert.ok(d.reopen().objects.x);
  });
  test('two-tabs', false, () => {
    const d = device();
    const [a, b] = [clone(d.disk), clone(d.disk)];
    applyChanges(a, put('a', 2)); applyChanges(b, put('b', 3, 'y'));
    d.disk = a;
    d.disk = b;
    assert.ok(d.reopen().objects.x && d.reopen().objects.y);
  });
  test('eviction', false, () => {
    const d = device();
    d.edit('x', 'only copy', 2);
    d.commit(); d.tick();
    d.disk = d.fallback = null; d.outbox = ops();
    assert.ok(d.reopen().objects.x);
  });
  test('upgrade-preserve', true, () => {
    const stores = { boards: new Map([[id, board(put('v1', 1))]]) };
    // v1 uses out-of-line keys. Only add the two missing stores.
    Object.assign(stores, { trash: new Map(), meta: new Map() });
    assert.equal(stores.boards.get(id).objects.x.text, 'v1');
  });
  test('upgrade-blocked', false, () => {
    const v1 = { open: true }; // cached connection in local-cache.js
    v1.onversionchange?.();
    assert.equal(v1.open, false, 'v2 cannot start while v1 remains open');
  });
  test('upgrade-split', false, () => {
    const d = device();
    d.fallback = board(put('v1 tab after VersionError', 2));
    assert.ok(d.reopen().objects.x);
  });
  // Persistence at e6d4a74. Model only the state transitions in each schedule.
  test('rollback', false, () => {
    const d = device();
    const open = requested => requested < 2 ? d.fallback : d.disk;
    assert.equal(open(1)?.id, id);
  });
  test('v1-reappear', false, () => {
    const v1 = new Map([[id, board()]]);
    const listing = new Set([id]);
    listing.delete(id); // v1 delete removes just the workspace row
    const index = new Set(v1.keys());
    assert.equal(index.has(id), listing.has(id));
  });
  test('import-open', false, () => {
    const d = device();
    const trash = [clone(d.disk)];
    d.disk = board({ name: 'import', updatedAt: now + 1 });
    d.commit(); // pre-import editor still has the old snapshot
    assert.ok([d.disk, ...trash].some(copy => copy.name === 'import'));
  });
  test('export-gap', false, () => {
    const d = device();
    d.edit('x', 'journaled', 2);
    d.tick();
    const exported = clone(d.disk ?? d.fallback);
    assert.ok(exported.objects.x);
  });
  test('fallback-older', false, () => {
    const d = device();
    d.edit('x', 'rollback', now - 1);
    d.commit(true);
    if (d.fallback.updatedAt >= d.disk.updatedAt) d.disk = d.fallback;
    d.fallback = null;
    assert.ok(d.reopen().objects.x);
  });
  test('trash-kept', false, () => {
    const trash = board();
    const stale = board({ name: 'unseen', updatedAt: now - 1 });
    if (stale.updatedAt >= trash.updatedAt) Object.assign(trash, stale);
    const kept = true; // saveBoard throws trashed with kept:true in either case
    assert.ok(!kept || trash.name === stale.name);
  });
  const saveName = (known, incoming) => known.renamedAt > incoming.renamedAt ? known : incoming;
  for (const [label, stamp] of [['renamedAt-guard', 0], ['renamedAt-tie', 1]]) {
    test(label, stamp === 0, () => {
      const a = { name: 'Alpha', renamedAt: 1 }, b = { name: 'Beta', renamedAt: stamp };
      assert.equal(saveName(a, b).name, saveName(b, a).name);
    });
  }
  test('import-loser', true, () => {
    const d = device();
    d.disk = board({ ...put('new', 3), updatedAt: 3 });
    const incoming = board({ ...put('old', 2), updatedAt: 2 });
    const [active, trash] = [d.disk, incoming].sort((a, b) => b.updatedAt - a.updatedAt);
    assert.equal(active.objects.x.text, 'new');
    assert.equal(trash.objects.x.text, 'old');
  });
  test('import-stale-clock', false, () => {
    const local = board({ updatedAt: 1 });
    applyChanges(local, put('latest', 3));
    const incoming = board({ ...put('older', 2), updatedAt: 2 });
    const active = incoming.updatedAt > local.updatedAt ? incoming : local;
    assert.equal(active.objects.x.text, 'latest');
  });
  for (const action of ['undo', 'redo']) {
    test(action, false, () => {
      const local = board(put('before', 1));
      const saved = action === 'undo' ? local.objects.x : note('mine', 2);
      local.objects.x = note(action === 'undo' ? 'mine' : 'before', 2);
      const peer = board(put('peer', 3));
      applyChanges(local, peer);
      local.objects.x = { ...saved, updatedAt: 4 }; // applyEntry
      applyChanges(peer, local);
      assert.equal(peer.objects.x.text, 'peer');
    });
  }
}

export function suite(model = false) {
  const cases = [];
  return {
    test: (label, safe, check) => cases.push({ label, safe, check }),
    async run() {
      console.log('SEED', seed);
      let failures = 0, witnesses = 0;
      for (const { label, safe, check } of cases) {
        try {
          await check();
          if (model && !safe) throw new Error('expected counterexample was absent');
          console.log('PASS', label);
        } catch (error) {
          if (model && !safe && error instanceof assert.AssertionError) {
            witnesses++;
            console.log('PASS reproduced ' + label + (label === 'seeded-split' ? ' ' + error.message.split('\n')[0] : ''));
          } else {
            failures++;
            console.error('FAIL', label, error instanceof assert.AssertionError ? error.message.slice(0, 350) : error.stack);
          }
        }
      }
      console.log(`PASS ${cases.length - failures} FAIL ${failures}` + (model ? ' counterexamples ' + witnesses : ''));
      if (failures) process.exitCode = 1;
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { test, run } = suite(true);
  mergeCases(test, applyChanges);
  syncCases(test, modelSync, applyChanges);
  deviceCases(test);
  await run();
}
