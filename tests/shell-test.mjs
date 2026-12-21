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

const core = await import('../packages/client/src/core.js');
const dialogs = await import('../packages/client/src/dialog.js');
const theme = await import('../packages/client/src/theme.js');

const source = (name) => readFileSync(new URL(`../packages/client/src/${name}`, import.meta.url), 'utf8')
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
  const html = readFileSync(new URL('../packages/client/index.html', import.meta.url), 'utf8');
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

  const main = readFileSync(new URL('../packages/client/src/main.js', import.meta.url), 'utf8');
  assert.match(main, /await showMissingBoard\(/, 'boot shows the notice');
}

// ------------------------------------------------- labels, presence, filters
{
  const read = (path) => readFileSync(new URL(`../packages/client/${path}`, import.meta.url), 'utf8');
  const html = read('index.html');
  for (const [id, label] of [['commentsBtn', 'Comments'], ['sessionBtn', 'Session tools'], ['presentBtn', 'Present'], ['aiBtn', 'Assistant']]) {
    const markup = new RegExp(`<button[^>]*id="${id}"[^>]*>[\\s\\S]*?</button>`).exec(html)[0];
    assert.match(markup, /aria-label="/, `${id} has an accessible name`);
    assert.match(markup, /title="/, `${id} has a tooltip`);
    assert.doesNotMatch(markup, /<span>/, `${id} is icon-only`);
  }
  assert.match(html, /class="menu-quick"[\s\S]*id="framesBtn"[\s\S]*<span>Frames<\/span>/, 'Frames is in the board menu');
  for (const id of ['overviewBtn', 'boardLinksBtn']) assert.match(html, new RegExp(`class="menu-quick"[\\s\\S]*id="${id}"`), `${id} is in the board menu`);
  assert.doesNotMatch(html, /data-proxy=/, 'the board menu has no duplicate proxy buttons');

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

console.log('Dialog focus, theme default, labels, presence and missing-board checks passed');
