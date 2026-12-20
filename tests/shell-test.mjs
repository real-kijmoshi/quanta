// The shell around the board: dialog focus, sharing, the missing-board notice
// and the default theme. Runs the real modules against a minimal DOM.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

class Node {
  constructor(tag) {
    Object.assign(this, { tagName: tag.toUpperCase(), children: [], attrs: {}, dataset: {}, listeners: new Map(), parentElement: null, hidden: false, disabled: false, value: '', className: '', text: '' });
    this.style = { setProperty() {} };
    const classes = () => this.className.split(/\s+/).filter(Boolean);
    this.classList = {
      add: (name) => { this.className = [...new Set([...classes(), name])].join(' '); },
      remove: (name) => { this.className = classes().filter((c) => c !== name).join(' '); },
      contains: (name) => classes().includes(name),
      toggle: (name, on) => this.classList[(on ?? !classes().includes(name)) ? 'add' : 'remove'](name),
    };
  }
  get id() { return this.attrs.id ?? ''; }
  set id(value) { this.attrs.id = value; }
  get tabIndex() { return Number(this.attrs.tabindex ?? 0); }
  get type() { return this.attrs.type; }
  get isConnected() { return this === document.body || Boolean(this.parentElement?.isConnected); }
  get textContent() { return this.children.length ? this.children.map((c) => c.textContent).join('') : this.text; }
  set textContent(value) { this.replaceChildren(); this.text = String(value); }
  set innerHTML(value) { this.text = ''; }
  setAttribute(key, value) {
    this.attrs[key] = String(value);
    if (key === 'value') this.value = String(value);
    if (key === 'class') this.className = String(value);
  }
  getAttribute(key) { return this.attrs[key] ?? null; }
  removeAttribute(key) { delete this.attrs[key]; }
  append(...items) {
    for (const item of items) {
      const child = typeof item === 'string' ? Object.assign(new Node('#text'), { text: item }) : item;
      child.remove();
      child.parentElement = this;
      this.children.push(child);
    }
  }
  replaceChildren(...items) {
    for (const child of this.children) child.parentElement = null;
    this.children = [];
    this.text = '';
    this.append(...items);
  }
  remove() {
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
    this.parentElement = null;
  }
  matches(selector) {
    return selector.split(',').map((s) => s.trim()).some((part) => {
      const [, tag, id, cls, attr] = /^([a-z0-9]*)(?:#([\w-]+))?(?:\.([\w-]+))?(?:\[([\w-]+)\])?/i.exec(part);
      return (!tag || tag.toUpperCase() === this.tagName) && (!id || this.id === id)
        && (!cls || this.classList.contains(cls)) && (!attr || (attr === 'open' ? this.open : attr in this.attrs));
    });
  }
  querySelectorAll(selector) {
    return this.children.flatMap((c) => [...(c.matches(selector) ? [c] : []), ...c.querySelectorAll(selector)]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  contains(node) { return node === this || this.children.some((c) => c.contains(node)); }
  closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null; }
  addEventListener(type, handler) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), handler]); }
  dispatchEvent(event) { this.dispatch(event.type); return true; }
  dispatch(type, extra = {}) {
    const event = { type, target: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...extra };
    for (const handler of this.listeners.get(type) ?? []) handler(event);
    return event;
  }
  focus() { document.activeElement = this; }
  select() { this.selected = true; }
  showModal() { this.open = true; }
  close() { this.open = false; this.dispatch('close'); }
}

const document = {
  body: null,
  activeElement: null,
  execResult: false,
  createElement: (tag) => new Node(tag),
  querySelector: (selector) => document.body.querySelector(selector),
  querySelectorAll: (selector) => document.body.querySelectorAll(selector),
  execCommand: () => document.execResult,
  documentElement: new Node('html'),
};
document.body = new Node('body');

const store = new Map();
const media = { matches: true, addEventListener() {} };
globalThis.document = document;
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
globalThis.matchMedia = () => media;
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { platform: 'Win32', clipboard: { writeText: async () => { throw new Error('blocked'); } } } });

const core = await import('../client/src/core.js');
const dialogs = await import('../client/src/dialog.js');
const theme = await import('../client/src/theme.js');

const source = (name) => readFileSync(new URL(`../client/src/${name}`, import.meta.url), 'utf8')
  .replace(/^import .*;\r?\n/gm, '').replace(/^export /gm, '');
const button = (text) => document.querySelectorAll('button').find((node) => node.textContent === text);
const press = (node, key, shiftKey = false) => node.dispatch('keydown', { key, shiftKey });
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(setImmediate); };

// ------------------------------------------------------------- dialog focus
{
  const opener = core.el('button', { text: 'Open' });
  document.body.append(opener);
  opener.focus();
  const box = dialogs.createDialog({ title: 'Test' });
  const first = box.querySelector('button');
  const last = core.el('button', { text: 'Last' });
  box.append(core.el('input'), last);
  dialogs.openModal(box, { focus: last });
  assert.equal(document.activeElement, last, 'a dialog takes focus');
  press(box, 'Tab');
  assert.equal(document.activeElement, first, 'Tab wraps to the first control');
  press(box, 'Tab', true);
  assert.equal(document.activeElement, last, 'Shift+Tab wraps to the last control');
  press(box, 'Escape');
  assert.equal(box.open, false, 'Escape closes');
  assert.equal(document.activeElement, opener, 'focus returns to the opener');

  const held = dialogs.createDialog({ title: 'Busy' });
  dialogs.openModal(held, { canDismiss: () => false });
  press(held, 'Escape');
  assert.equal(held.open, true, 'a busy dialog ignores Escape');
  dialogs.closeModal(held);
  opener.remove();
}

// ------------------------------------------------------------ default theme
{
  store.clear();
  assert.equal(theme.themeChoice(), 'system');
  assert.equal(theme.activeTheme(), 'studio', 'follows a dark system');
  media.matches = false;
  assert.equal(theme.activeTheme(), 'paper');
  media.matches = true;
  store.set('quanta:theme', 'paper');
  assert.equal(theme.activeTheme(), 'paper', 'a saved choice wins');

  // The before-first-paint script in index.html must agree.
  const html = readFileSync(new URL('../client/index.html', import.meta.url), 'utf8');
  const inline = /<script>([\s\S]*?)<\/script>/.exec(html)[1];
  for (const [saved, expected] of [[null, 'studio'], ['paper', 'paper'], ['system', 'studio']]) {
    const root = { dataset: {} };
    vm.runInNewContext(inline, { localStorage: { getItem: () => saved }, matchMedia: () => ({ matches: true }), document: { documentElement: root, querySelector: () => ({}) } });
    assert.equal(root.dataset.theme, expected, `first paint with ${saved}`);
  }
  store.clear();
}

// ------------------------------------------------------------ copy fallback
document.execResult = true;
assert.equal(await core.copyText('x'), true, 'falls back to a selection copy on plain HTTP');
document.execResult = false;
assert.equal(await core.copyText('x'), false);

// -------------------------------------------------------------------- share
function shareContext({ serverless = false, hostname = 'localhost' } = {}) {
  const state = { serverless, status: 'saved', board: { id: 'b1', name: 'Plan', folderId: null }, workspace: { access: { owner: true }, folders: [], boards: [{ id: 'b1', name: 'Plan' }] } };
  const context = vm.createContext({
    ...core, ...dialogs, state, document, navigator, URL, URLSearchParams,
    demo: false,
    account: { enabled: false },
    location: { hostname, origin: `http://${hostname}:4173`, pathname: '/' },
    fetch: async () => ({ ok: true, json: async () => ({ shared: false, lan: [] }) }),
    api: async () => ({ invitations: [] }),
    createFolder() {}, loadWorkspace() {}, moveBoard() {}, confirmSheet() {},
  });
  vm.runInContext(source('share.js'), context);
  return { context, state, open: async () => { const box = await context.openShare(); await settle(); return box; } };
}

{
  const f = shareContext({ serverless: true });
  const box = await f.open();
  assert.match(box.textContent, /works only on this computer/);
  assert.match(box.textContent, /quanta --share/);
  assert.match(box.textContent, /quanta --tunnel/);
  dialogs.closeModal(box);
}

{
  const f = shareContext();
  const box = await f.open();
  assert.match(box.textContent, /works only on this computer/);
  assert.match(box.textContent, /quanta restart --share/);

  // Copying with no clipboard at all selects the link and says what to press.
  const field = box.querySelectorAll('input').find((node) => node.getAttribute('aria-label') === 'Board link');
  button('Copy link').dispatch('click');
  await settle();
  assert.equal(document.activeElement, field);
  assert.equal(field.selected, true);
  assert.match(box.textContent, /Press Ctrl\+C/);

  // The people list follows joins, leaves and lost connections while open.
  const people = () => box.querySelector('.share-people').textContent;
  assert.doesNotMatch(people(), /Ada/);
  core.app.peers.set('p', { id: 'p', name: 'Ada', color: '#4c6ef5' });
  core.emit('peers');
  assert.match(people(), /Ada/);
  f.state.status = 'offline';
  core.emit('status', 'offline');
  assert.doesNotMatch(people(), /Ada/, 'presence is not claimed while disconnected');
  assert.match(box.textContent, /Reconnecting/);
  f.state.status = 'saved';
  core.app.peers.delete('p');
  core.emit('peers');
  assert.match(box.textContent, /Only you are here/);

  // An invitation is for this board unless the folder is chosen instead.
  const scopes = box.querySelectorAll('input').filter((node) => node.type === 'radio');
  assert.equal(scopes.length, 2);
  assert.deepEqual(scopes.map((node) => Boolean(node.checked)), [true, false], 'this board is preselected');
  dialogs.closeModal(box);
  core.emit('peers');
}

// ------------------------------------- share states: local, sharing, stopped
function liveShare({ tunnelError = null, shareSheet = false, saved = false } = {}) {
  const server = { mode: 'local', busy: null, phase: null, error: null, reason: null, canControl: true, canRemember: true, remembered: saved };
  const posts = [], invitations = [], shares = [], created = [];
  const state = { serverless: false, status: 'saved', board: { id: 'b1', name: 'Mechanics', folderId: 'p' }, workspace: { access: { owner: true }, folders: [{ id: 'p', name: 'Physics', parentId: null }], boards: [{ id: 'b1', name: 'Mechanics', folderId: 'p' }] } };
  const address = () => (server.mode === 'lan' ? 'http://192.168.1.20:4173' : null);
  const status = () => ({ ...server, url: server.mode === 'tunnel' ? 'https://fake.trycloudflare.com' : address() });
  let finishTunnel = false;
  const context = vm.createContext({
    ...core, ...dialogs, state, document, URL, URLSearchParams, CustomEvent,
    setTimeout: (run) => setImmediate(run),
    navigator: shareSheet ? { ...navigator, share: async (data) => { shares.push(data); } } : navigator,
    demo: false,
    account: { enabled: false },
    location: { hostname: 'localhost', origin: 'http://localhost:4173', pathname: '/' },
    fetch: async () => ({ ok: true, json: async () => ({ lan: address() ? [address()] : [], tunnelUrl: server.mode === 'tunnel' ? 'https://fake.trycloudflare.com' : null }) }),
    api: async (path, options = {}) => {
      if (path === '/api/sharing') {
        if (options.method === 'POST') {
          assert.equal(options.headers['x-quanta-request'], 'sharing');
          posts.push(options.body);
          server.error = null;
          if (options.body.mode === 'tunnel') Object.assign(server, { busy: 'tunnel', phase: 'Asking Cloudflare for a link' });
          else Object.assign(server, { mode: options.body.mode, busy: null, remembered: options.body.remember ?? server.remembered });
        } else if (server.busy && finishTunnel) {
          Object.assign(server, { busy: null, phase: null, ...(tunnelError ? { error: tunnelError } : { mode: 'tunnel' }) });
        }
        return status();
      }
      if (options.method === 'POST') {
        invitations.push({ id: `i${invitations.length + 1}`, name: options.body.name });
        created.push(path);
        return { ...invitations.at(-1), token: `token${invitations.length}` };
      }
      return { invitations };
    },
    createFolder() { assert.fail('a board alone in its folder is not moved'); },
    loadWorkspace: async () => {}, moveBoard() {}, confirmSheet() {},
  });
  vm.runInContext(source('share.js'), context);
  return { context, state, server, posts, invitations, shares, created, finishTunnel: () => { finishTunnel = true; },
    open: async () => { const box = await context.openShare(); await settle(); return box; } };
}
const until = async (ready, message) => {
  for (let i = 0; i < 200 && !ready(); i++) await new Promise(setImmediate);
  assert.ok(ready(), message);
};
const inviteLink = (box) => box.querySelectorAll('input').find((node) => node.getAttribute('aria-label') === 'Invitation link');
const inviteSectionOf = (box) => box.querySelector('.invite-form').parentElement;

{
  const f = liveShare({ shareSheet: true });
  const box = await f.open();
  assert.match(box.textContent, /Only this computer can open this board/);
  assert.ok(button('Share on my network') && button('Share over the internet'));
  assert.doesNotMatch(box.textContent, /quanta restart/, 'no terminal needed');
  assert.equal(inviteSectionOf(box).hidden, true, 'no invite link until it can be reached');
  assert.equal(f.posts.length, 0);

  button('Share on my network').dispatch('click');
  await until(() => inviteLink(box), 'the invite link appears once shared');
  await settle();
  assert.equal(JSON.stringify(f.posts), JSON.stringify([{ mode: 'lan' }]), 'nothing is remembered unless ticked');
  assert.match(box.textContent, /Shared on your network/);
  assert.equal(inviteSectionOf(box).hidden, false);
  assert.match(inviteLink(box).value, /^http:\/\/192\.168\.1\.20:4173\/\?board=b1#invite=token1$/);
  assert.deepEqual(f.created, ['/api/folders/p/invitations']);
  assert.ok(button('Copy invite'));
  button('Share…').dispatch('click');
  await settle();
  assert.equal(f.shares[0].url, inviteLink(box).value, 'the native share sheet gets the invite link');

  // Reopening shows the same link rather than inviting again.
  dialogs.closeModal(box);
  const again = await f.open();
  await until(() => inviteLink(again), 'the link is still there');
  assert.equal(f.invitations.length, 1);

  button('Stop sharing').dispatch('click');
  await until(() => /Only this computer can open this board/.test(again.textContent), 'one click stops sharing');
  await settle();
  assert.equal(f.posts.at(-1).mode, 'local');
  assert.equal(inviteSectionOf(again).hidden, true);
  dialogs.closeModal(again);
}

{
  const f = liveShare();
  const box = await f.open();
  assert.equal(button('Share…'), undefined, 'no share button without navigator.share');
  const remember = box.querySelectorAll('input').find((node) => node.getAttribute('name') === 'rememberSharing');
  remember.checked = true;
  remember.dispatch('change');
  assert.equal(f.posts.length, 0, 'ticking alone does not share');
  button('Share over the internet').dispatch('click');
  await until(() => /Creating your internet link/.test(box.textContent), 'progress is shown');
  assert.match(box.textContent, /Asking Cloudflare for a link/);
  assert.ok(button('Cancel'));
  f.finishTunnel();
  await until(() => /Shared over the internet/.test(box.textContent), 'and then the result');
  await settle();
  assert.equal(f.posts[0].remember, true);
  dialogs.closeModal(box);
}

{
  const message = 'Could not share over the internet. cloudflared download failed. Install cloudflared manually.';
  const f = liveShare({ tunnelError: message });
  const box = await f.open();
  button('Share over the internet').dispatch('click');
  f.finishTunnel();
  await until(() => box.textContent.includes(message), 'the reason and what to do are shown');
  assert.ok(button('Share on my network'), 'sharing can still be chosen');
  assert.equal(f.invitations.length, 0);
  dialogs.closeModal(box);
}

// ------------------------------------------------------------ missing board
{
  const context = vm.createContext({ ...core, ...dialogs, state: {}, location: {} });
  vm.runInContext(source('screens.js'), context);
  const boards = [{ id: 'b1', name: 'Roadmap' }];

  const latest = context.showMissingBoard(boards);
  const notice = () => document.querySelector('.missing-board');
  assert.equal(notice().open, true);
  assert.match(notice().textContent, /Board not found/);
  assert.match(notice().textContent, /No other board was opened/);
  press(notice(), 'Escape');
  assert.equal(await latest, null);

  const chosen = context.showMissingBoard(boards);
  notice().querySelectorAll('button').find((node) => node.textContent === 'Roadmap').dispatch('click');
  assert.equal(await chosen, 'b1');

  const main = readFileSync(new URL('../client/src/main.js', import.meta.url), 'utf8');
  assert.match(main, /await showMissingBoard\(/, 'boot shows the notice');
}

// ------------------------------------------------- labels, presence, filters
{
  const read = (path) => readFileSync(new URL(`../client/${path}`, import.meta.url), 'utf8');
  const html = read('index.html');
  for (const [id, label] of [['pagesBtn', 'Pages'], ['commentsBtn', 'Comments'], ['aiBtn', 'Assistant'], ['presentBtn', 'Present']]) {
    const markup = new RegExp(`<button[^>]*id="${id}"[^>]*>[\\s\\S]*?</button>`).exec(html)[0];
    assert.match(markup, /aria-label="/, `${id} has an accessible name`);
    assert.match(markup, new RegExp(`<span>${label}</span>`), `${id} shows its label`);
  }
  for (const id of ['overviewBtn', 'boardLinksBtn', 'notesToolsBtn']) assert.match(html, new RegExp(`class="menu-tools"[\\s\\S]*id="${id}"`), `${id} is in the board menu`);

  store.clear();
  core.app.me = null;
  assert.equal(core.identity().name, core.UNNAMED);
  core.app.me = null;
  core.setPrefs('identity', { name: 'You', color: '#1f9d60' });
  assert.equal(core.identity().name, core.UNNAMED, 'a saved "You" is renamed, so nobody reads "You (you)"');
  core.app.me = null;
  store.clear();
  assert.doesNotMatch(source('workspace.js'), /\(you\)/, 'the people panel says "You" once');

  assert.match(read('styles/styles.css'), /\.side-nav \{[^}]*overflow-x: auto/, 'filter tabs stay on one row');
  assert.doesNotMatch(read('styles/styles.css'), /\.side-nav \{[^}]*flex-wrap/);
}

console.log('Dialog focus, theme default, sharing, labels, presence and missing-board checks passed');

// Board overview can reach cards beyond the first batch and find text outside titles.
{
  const { searchableObjectText } = await import('../shared/content-search.js');
  const cards = Array.from({ length: 151 }, (_, i) => ({ id: 'n' + i, type: 'note', text: 'Note ' + i }));
  cards[150].props = { audioClips: [{ transcript: 'A <MAGIC> word' }] };
  const nodes = { '#overviewSearch': new Node('input'), '#overviewList': new Node('div'), '#overviewCount': new Node('small') };
  const overview = vm.createContext({ document, $: key => nodes[key], el: core.el, objectList: () => cards, searchableObjectText });
  vm.runInContext(source('workspace.js'), overview);
  overview.resetOverview();
  const list = nodes['#overviewList'];
  assert.equal(list.querySelectorAll('.overview-item').length, 150);
  list.children.at(-1).dispatch('click');
  assert.equal(document.activeElement.dataset.card, 'n150');
  nodes['#overviewSearch'].value = '<magic>';
  overview.resetOverview();
  assert.equal(nodes['#overviewCount'].textContent, '1 result');
  assert.equal(list.querySelector('mark').textContent, '<MAGIC>');
  assert.equal(list.children[0].dataset.card, 'n150');
  nodes['#overviewSearch'].value = '';
  overview.resetOverview();
  assert.equal(list.querySelectorAll('.overview-item').length, 150);
  console.log('Board overview pagination and transcript search passed');
}

{
  const { indexCards, findCards } = await import('../client/src/card-search.js');
  const index = indexCards([
    { id: 'm', type: 'math', text: 'Energy and its kinetic component' },
    { id: 'a', type: 'note', text: 'x'.repeat(250) + ' kinetic energy' },
    { id: 'b', type: 'code', text: 'Kinetic\nenergy = 0.5 * m * v²' },
    { id: 'f', type: 'frame', text: 'Kinetic energy' },
    { id: 's', type: 'note', props: { recognizedText: 'Prędkość' } },
  ]);
  assert.deepEqual(findCards(index, ['kinetic', 'energy']).map(c => c.id), ['b', 'a', 'm']);
  assert.match(findCards(index, ['kinetic', 'energy'])[1].label, /^….*kinetic energy/);
  assert.equal(findCards(index, ['prędkość'])[0].id, 's');
  assert.equal(findCards(index, ['energy'], 1).length, 1);
}

{
  const visits = [], data = new Map();
  const state = { board: { id: 'one' } };
  const app = { following: 'peer' };
  const context = vm.createContext({
    ...core, state, app, prefs: (key, fallback) => data.get(key) ?? fallback,
    view: { zoom: 1 }, viewportWorldRect: () => ({ x: 100, y: 200, r: 300, b: 500 }),
    centerOn: (...args) => visits.push(args), $: () => document.body,
  });
  vm.runInContext(source('saved-views.js'), context);
  const position = { id: 'view_1', name: 'Diagrams', x: -420, y: 805, zoom: 2 };
  data.set('savedViews:one', [position, { ...position, zoom: 0 }, { ...position, y: Infinity }, null]);
  assert.deepEqual(Array.from(context.savedViews('one')), [position]);
  assert.equal(context.savedViews('two').length, 0);
  context.visitView('two', position);
  assert.equal(visits.length, 0, 'views cannot move a different board');
  context.visitView('one', position);
  assert.deepEqual(visits, [[-420, 805, 2]]);
  context.navigateView();
  assert.deepEqual(visits.at(-1), [200, 350, 1]);
  assert.equal(context.canNavigateView(true), true);
  context.visitView('one', position);
  assert.equal(context.canNavigateView(true), false, 'a new jump replaces forward history');
  for (let i = 0; i < 60; i++) {
    context.view.zoom = 1 + i / 100;
    context.rememberView();
  }
  for (let i = 0; i < 50; i++) context.navigateView();
  assert.equal(context.canNavigateView(), false, 'history is bounded to fifty visits');
  assert.equal(app.following, null);
}
