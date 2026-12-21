// Run from any directory. Missing wave modules are SKIP. Any failed safety
// assertion sets exit 1. --browser adds real IndexedDB and editor exercises.
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { board, mergeCases, syncCases, suite } from './sync-model-test.mjs';

const root = new URL('../../', import.meta.url);
const file = name => new URL('client/src/' + name + '.js', root);
async function exists(name) {
  try { await stat(file(name)); return true; }
  catch (e) { if (e.code !== 'ENOENT') throw e; return false; }
}
// Load only the two persistence files from the reviewed commit when requested.
// This keeps the base editor and the review checkout unchanged.
const persistence = process.argv.includes('--persistence') && 'e6d4a7492a089369880969723b002678558cfcba';
const legacy = '7d254b03310670cd2c0bfbe334089dfeb743411f';
const fromGit = (revision, path) => execFileSync('git', ['show', revision + ':' + path], { cwd: root, encoding: 'utf8' });
const syncRevision = process.argv.includes('--sync') && 'eed800466cf8670945c8a82404b2b9a978d6a9df';
const fixtures = new Map();
if (syncRevision) {
  // Resolve the two relative module specifiers in memory, without a checkout.
  const source = name => fromGit(syncRevision, 'client/src/' + name + '.js');
  const data = body => 'data:text/javascript;base64,' + Buffer.from(body).toString('base64');
  fixtures.set('board-merge', data(source('board-merge').replace('../../shared/document-kind.js',
    new URL('shared/document-kind.js', root).href)));
  fixtures.set('p2p-sync', data(source('p2p-sync').replace('./board-merge.js', fixtures.get('board-merge'))));
}
async function load(name) {
  if (fixtures.has(name)) return import(fixtures.get(name));
  if (await exists(name)) return import(file(name)); // propagate broken imports
  console.log('SKIP missing client/src/' + name + '.js');
}
const { test, run } = suite();
const merge = await load('board-merge');
const sync = await load('p2p-sync');
if (merge) {
  test('normalize', true, () => {
    const d = merge.normalize({ id: 'b_sync', settings: { notesNotebook: true } });
    assert.equal(d.kind, 'notebook');
    for (const kind of ['objects', 'strokes', 'deleted']) assert.deepEqual(d[kind], {});
  });
  mergeCases(test, merge.applyChanges);
} else {
  const doc = await readFile(file('doc'), 'utf8');
  const model = await readFile(new URL('./sync-model-test.mjs', import.meta.url), 'utf8');
  const body = model.match(/^function applyChanges\(local, remote\) \{[^]*?^\}/m)[0];
  test('base-merge-copy', true, () => assert.ok(doc.includes(body), 'model drifted from doc.js'));
}
if (sync && merge) {
  syncCases(test, sync.createBoardSync, merge.applyChanges);
  if (await exists('p2p-validate')) {
    const { validateMessage } = await load('p2p-validate');
    syncCases((label, safe, check) => {
      if (['ordinary-delete', 'future-wipe'].includes(label)) test('validated-' + label, safe, check);
    }, sync.createBoardSync, merge.applyChanges, m => validateMessage(m, { boardId: 'b_sync' }));
  } else console.log('SKIP validated-future-wipe without p2p-validate.js');
} else console.log('SKIP Room scenarios require both wave modules');

let browser;
if (process.argv.includes('--browser')) {
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
  browser = await chromium.launch();
  console.log('Chromium', browser.version());
  browserCases(persistence || await exists('local-library'));
} else console.log('SKIP device integration without --browser');
try { await run(); }
finally { await browser?.close(); }

function browserCases(library) {
  // Each test has a disposable, offline origin. Re-export the private mergeRemote
  // only in the browser fixture, so the real history and dirty sets see the merge.
  function device(label, check) {
    test(label, true, async () => {
      const context = await browser.newContext();
      try {
        await context.route('**/*', async route => {
          const url = new URL(route.request().url());
          if (url.origin !== 'https://quanta.test') return route.abort();
          if (url.pathname === '/') return route.fulfill({
            contentType: 'text/html', body: '<meta name="quanta-demo">',
          });
          if (!/^\/(client\/src|shared)\/[\w./-]+\.js$/.test(url.pathname)) return route.abort();
          const path = url.pathname.slice(1);
          const revision = url.search === '?v1' ? legacy : persistence;
          let body = syncRevision && /^client\/src\/(doc|board-merge)\.js$/.test(path)
            ? fromGit(syncRevision, path) : revision && /^client\/src\/local-(cache|library)\.js$/.test(path)
            ? fromGit(revision, path) : await readFile(new URL(path, root), 'utf8');
          if (url.pathname === '/client/src/doc.js' && /^function mergeRemote\(/m.test(body)) {
            body += '\nexport { mergeRemote as receive };';
          }
          return route.fulfill({ contentType: 'application/javascript', body });
        });
        async function tab() {
          const page = await context.newPage();
          await page.goto('https://quanta.test/');
          await page.evaluate(async doc => {
            window.cache = await import('/client/src/local-cache.js');
            window.outbox = await import('/client/src/outbox.js');
            window.editor = await import('/client/src/doc.js');
            window.initial = doc;
            window.key = doc.id;
            editor.state.serverless = true;
            editor.state.board = structuredClone(doc);
            window.remote = editor.receive ?? (changes => window.fold(editor.state.board, changes));
            if (!editor.receive) window.fold = (await import('/client/src/board-merge.js')).applyChanges;
          }, board());
          return page;
        }
        await check(await tab(), tab);
      } finally { await context.close(); }
    });
  }

  for (const action of ['undo', 'redo']) {
    device(action, async page => {
      const text = await page.evaluate(action => {
        let clock = Date.now();
        Date.now = () => ++clock;
        editor.state.board.objects.x = { id: 'x', type: 'note', text: 'before', updatedAt: clock };
        editor.updateObject('x', { text: 'mine' });
        if (action === 'redo') editor.undo();
        remote({ objects: { x: { ...editor.object('x'), text: 'peer', updatedAt: Date.now() } } });
        const observed = editor.object('x').text;
        editor[action]();
        return [observed, editor.object('x').text];
      }, action);
      assert.deepEqual(text, ['peer', 'peer']);
    });
  }

  for (const phase of ['pre-tick', 'journal-recovery', 'pagehide-journal', 'quota-gap', 'remote-only', 'dirty-overwrite']) {
    device(phase, async page => {
      const recovered = await page.evaluate(async phase => {
        await cache.cacheBoard(initial);
        // Freeze scheduled tasks. Only the explicit flush/pagehide runs. Read
        // recovery state while the 1200ms cache write is still outstanding.
        window.setTimeout = () => 1;
        if (phase === 'quota-gap') Storage.prototype.setItem = () => {
          throw new DOMException('injected', 'QuotaExceededError');
        };
        if (phase !== 'remote-only') editor.addObject({ id: 'x', text: 'mine' });
        if (phase === 'remote-only' || phase === 'dirty-overwrite') {
          remote({ objects: { x: { id: 'x', type: 'note', text: 'peer', updatedAt: Date.now() + 1 } } });
        }
        if (phase === 'pagehide-journal') {
          dispatchEvent(new Event('pagehide'));
          return outbox.readOutbox(key)?.objects.x?.text;
        }
        if (phase !== 'pre-tick') await editor.flushSave();
        editor.state.board = null;
        return (await editor.readBoard(key)).objects.x?.text;
      }, phase);
      assert.equal(recovered, phase === 'remote-only' ? 'peer' : 'mine');
    });
  }
  device('outbox-retained', async page => {
    const remains = await page.evaluate(async () => {
      editor.addObject({ id: 'x', text: 'mine' });
      await editor.flushSave();
      await cache.cacheBoard(editor.state.board);
      return Boolean(outbox.readOutbox(key)?.objects.x);
    });
    assert.equal(remains, false);
  });
  device('outbox-settings', async page => {
    const bg = await page.evaluate(async () => {
      editor.setBoardSettings({ background: 'lines' });
      await editor.flushSave();
      remote({ settings: { background: 'dots' } });
      await cache.cacheBoard(editor.state.board);
      editor.state.board = null;
      return (await editor.readBoard(key)).settings.background;
    });
    assert.equal(bg, 'dots');
  });
  device('outbox-undo', async page => {
    const restored = await page.evaluate(async () => {
      const time = Date.now();
      Date.now = () => time;
      editor.state.board.objects.x = { id: 'x', type: 'note', text: 'undo', updatedAt: time - 1 };
      editor.removeObjects(['x']);
      await editor.flushSave();
      editor.undo();
      await editor.flushSave();
      await cache.cacheBoard(editor.state.board);
      editor.state.board = null;
      return (await editor.readBoard(key)).objects.x?.text;
    });
    assert.equal(restored, 'undo');
  });
  device('quota-shadow', async page => {
    const result = await page.evaluate(async () => {
      await cache.cacheBoard(initial);
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args) {
        const request = put.apply(this, args);
        this.transaction.abort();
        return request;
      };
      const saved = await cache.cacheBoard({ ...initial, name: 'newer' });
      IDBObjectStore.prototype.put = put;
      return { saved, name: (await cache.readCachedBoard(key))?.name };
    });
    assert.ok(!result.saved || result.name === 'newer', JSON.stringify(result));
  });
  device('two-tabs', async (a, tab) => {
    const b = await tab();
    await a.evaluate(() => cache.cacheBoard(initial));
    for (const p of [a, b]) await p.evaluate(async () => { window.snapshot = await cache.readCachedBoard(key); });
    for (const [p, id] of [[a, 'x'], [b, 'y']]) {
      const ok = await p.evaluate(id => {
        snapshot.objects[id] = { id, type: 'note', text: id, updatedAt: Date.now() };
        return cache.cacheBoard(snapshot);
      }, id);
      if (ok === false && id === 'y') return; // stale save explicitly rejected
      assert.equal(ok, true);
    }
    assert.deepEqual(await a.evaluate(async () => Object.keys((await cache.readCachedBoard(key)).objects).sort()), ['x', 'y']);
  });
  device('eviction', async (a, tab) => {
    await a.evaluate(async () => {
      editor.addObject({ id: 'x', text: 'only copy' });
      await editor.flushSave();
      await cache.cacheBoard(editor.state.board);
    });
    // Fresh origin approximates loss of all origin stores, not browser eviction policy.
    const empty = await tab();
    const session = await empty.context().newCDPSession(empty);
    await session.send('Storage.clearDataForOrigin', { origin: 'https://quanta.test', storageTypes: 'all' });
    const recovered = await (await tab()).evaluate(async () => (await cache.readCachedBoard(key))?.objects.x?.text);
    assert.equal(recovered, 'only copy');
  });
  if (!library) {
    device('upgrade-blocked', async (a, tab) => {
      await a.evaluate(() => cache.cacheBoard(initial));
      const outcome = await (await tab()).evaluate(() => new Promise((resolve, reject) => {
        const request = indexedDB.open('quanta-local', 2);
        request.onblocked = () => resolve('blocked');
        request.onerror = () => reject(request.error);
        request.onsuccess = () => { request.result.close(); resolve('opened'); };
      }));
      assert.equal(outcome, 'opened');
    });
    device('upgrade-split', async page => {
      const result = await page.evaluate(async () => {
        const db = await new Promise((resolve, reject) => {
          const r = indexedDB.open('quanta-local', 2);
          r.onupgradeneeded = () => r.result.createObjectStore('boards').put(initial, key);
          r.onerror = () => reject(r.error);
          r.onsuccess = () => resolve(r.result);
        });
        const saved = await cache.cacheBoard({ ...initial, name: 'v1 write' });
        const active = await new Promise((resolve, reject) => {
          const r = db.transaction('boards').objectStore('boards').get(key);
          r.onsuccess = () => resolve(r.result.name);
          r.onerror = () => reject(r.error);
        });
        db.close();
        return { saved, active };
      });
      assert.ok(!result.saved || result.active === 'v1 write', JSON.stringify(result));
    });
    console.log('SKIP v2 upgrade and import without local-library.js');
    return;
  }
  device('v1-reappear', async page => {
    const oldId = await page.evaluate(async () => {
      const old = await import('/client/src/local-cache.js?v1');
      await old.cacheBoard(initial);
      localStorage.setItem('quanta:cache:workspace', JSON.stringify({ boards: [], folders: [] }));
      return key;
    });
    const context = page.context();
    await page.close();
    const next = await context.newPage();
    await next.goto('https://quanta.test/');
    const active = await next.evaluate(async () => {
      const lib = await import('/client/src/local-library.js');
      return (await lib.listBoards()).map(b => b.id);
    });
    assert.ok(!active.includes(oldId), 'unlisted v1 snapshot became an active board');
  });
  device('blocked-recovery', async (page, tab) => {
    await page.evaluate(async () => (await import('/client/src/local-cache.js?v1')).cacheBoard(initial));
    const other = await tab();
    const code = await other.evaluate(async () => {
      const lib = await import('/client/src/local-library.js');
      try { await lib.listBoards(); return 'opened'; } catch (e) { return e.code; }
    });
    assert.equal(code, 'blocked');
    await page.close();
    await other.waitForFunction(async () => {
      const lib = await import('/client/src/local-library.js');
      return lib.loadBoard(key).then(d => d?.name === 'Board', () => false);
    }, null, { timeout: 5000 });
  });
  device('rollback', async page => {
    const name = await page.evaluate(async () => {
      await cache.cacheBoard(initial);
      const old = await import('/client/src/local-cache.js?v1');
      return (await old.readCachedBoard(key))?.name;
    });
    assert.equal(name, 'Board');
  });
  device('import-open', async page => {
    const versions = await page.evaluate(async () => {
      const lib = await import('/client/src/local-library.js');
      await lib.saveBoard(initial);
      const stale = await lib.loadBoard(key);
      const incoming = { ...initial, name: 'import', updatedAt: initial.updatedAt + 1 };
      const data = JSON.stringify({ format: 'quanta-library', version: 1, boards: [incoming] });
      await lib.importLibrary(new Blob([data]));
      const before = (await lib.loadBoard(key)).name;
      await cache.cacheBoard(stale);
      return [before, (await lib.loadBoard(key)).name, ...(await lib.listTrash()).map(d => d.name)];
    });
    assert.equal(versions[0], 'import');
    assert.ok(versions.slice(1).includes('import'), JSON.stringify(versions));
  });
  device('renamedAt-guard', async page => {
    const result = await page.evaluate(async () => {
      const lib = await import('/client/src/local-library.js');
      await lib.saveBoard(initial);
      await lib.renameBoard(key, 'new name');
      await lib.saveBoard(initial);
      const saved = await lib.loadBoard(key);
      return [saved.name, saved.renamedAt > 0];
    });
    assert.deepEqual(result, ['new name', true]);
  });
  device('renamedAt-tie', async page => {
    const active = await page.evaluate(async () => {
      const lib = await import('/client/src/local-library.js');
      await lib.saveBoard({ ...initial, renamedAt: 1, name: 'Alpha' });
      await lib.saveBoard({ ...initial, renamedAt: 1, name: 'Beta' });
      const first = await lib.loadBoard(key);
      await lib.saveBoard({ ...initial, renamedAt: 1, name: 'Alpha' });
      return [first.name, (await lib.loadBoard(key)).name];
    });
    assert.equal(active[0], active[1]);
  });
  device('trash-kept', async page => {
    const result = await page.evaluate(async () => {
      const lib = await import('/client/src/local-library.js');
      await lib.saveBoard(initial);
      await lib.deleteBoard(key);
      const saved = await cache.cacheBoard({ ...initial, updatedAt: initial.updatedAt - 1, name: 'unseen' });
      const restored = await lib.restoreBoard(key);
      return { saved, name: restored.name };
    });
    assert.ok(!result.saved || result.name === 'unseen', JSON.stringify(result));
  });
  device('fallback-older', async page => {
    const result = await page.evaluate(async () => {
      const lib = await import('/client/src/local-library.js');
      await lib.saveBoard(initial);
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args) {
        const request = put.apply(this, args);
        this.transaction.abort();
        return request;
      };
      const kept = await cache.cacheBoard({ ...initial, updatedAt: initial.updatedAt - 1, name: 'unsaved edit' });
      IDBObjectStore.prototype.put = put;
      const reopened = await import('/client/src/local-library.js?reopened');
      const active = await reopened.loadBoard(key);
      const copies = (await reopened.listTrash()).map(d => d.name);
      return { kept, names: [active.name, ...copies], fallback: localStorage.getItem('quanta:cache:board:' + key) };
    });
    assert.ok(!result.kept || result.fallback || result.names.includes('unsaved edit'), JSON.stringify(result));
  });
  device('export-gap', async page => {
    const text = await page.evaluate(async () => {
      const lib = await import('/client/src/local-library.js');
      await lib.saveBoard(initial);
      window.setTimeout = () => 1;
      editor.addObject({ id: 'x', text: 'journaled' });
      await editor.flushSave();
      return JSON.parse(await (await lib.exportLibrary()).text()).boards[0].objects.x?.text;
    });
    assert.equal(text, 'journaled');
  });
  device('upgrade-preserve', async page => {
    const names = await page.evaluate(async () => {
      await new Promise((resolve, reject) => {
        const r = indexedDB.open('quanta-local', 1);
        r.onupgradeneeded = () => r.result.createObjectStore('boards').put(initial, key);
        r.onerror = () => reject(r.error);
        r.onsuccess = () => { r.result.close(); resolve(); };
      });
      const lib = await import('/client/src/local-library.js');
      return [(await lib.loadBoard(key))?.name, (await cache.readCachedBoard(key))?.name];
    });
    assert.deepEqual(names, ['Board', 'Board']);
  });
  for (const mode of ['import-loser', 'import-newer', 'import-stale-clock']) {
    device(mode, async page => {
      const result = await page.evaluate(async mode => {
        const lib = await import('/client/src/local-library.js');
        const local = { ...structuredClone(initial), name: 'local', updatedAt: mode === 'import-loser' ? 3 : 1 };
        if (mode === 'import-stale-clock') {
          editor.state.board = local;
          remote({ objects: { x: { id: 'x', type: 'note', text: 'latest', updatedAt: 3 } } });
        }
        await lib.saveBoard(local);
        const incoming = { ...initial, name: 'import', updatedAt: 2 };
        const data = JSON.stringify({ format: 'quanta-library', version: 1, boards: [incoming] });
        await lib.importLibrary(new File([data], 'test.json', { type: 'application/json' }));
        const active = await lib.loadBoard(key);
        return { name: active.name, latest: active.objects.x?.text, trash: (await lib.listTrash()).map(d => d.name) };
      }, mode);
      if (mode === 'import-stale-clock') assert.equal(result.latest, 'latest', JSON.stringify(result));
      else {
        const newer = mode === 'import-newer';
        assert.equal(result.name, newer ? 'import' : 'local');
        assert.ok(result.trash.includes(newer ? 'local' : 'import'));
      }
    });
  }
}
