import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { alignmentTargets, arrangeCards, snapAxis } from '../client/src/alignment.js';
import { pointInPolygon, strokeBounds, strokeHits, strokeInPolygon } from '../client/src/stroke.js';

const canvas = readFileSync(new URL('../client/src/canvas.js', import.meta.url), 'utf8');
const ink = readFileSync(new URL('../client/src/ink.js', import.meta.url), 'utf8');
const withoutExports = source => source.replace(/^export /gm, '');

function fixture(pointerType, zoom = 1) {
  const app = { mode: 'select', selection: new Set() };
  const view = { x: 42, y: 15, zoom };
  const board = {
    strokes: { ink: { id: 'ink', size: 3, points: [[30, 30, .5], [60, 50, .5], [90, 30, .5]] } },
    objects: { card: { id: 'card', type: 'note', x: 110, y: 20, w: 40, h: 50 } },
  };
  const object = id => board.objects[id];
  const patch = (records, ids, update) => ids.forEach(id => { records[id] = { ...records[id], ...update(records[id]) }; });
  const shell = { classList: { add() {}, remove() {}, toggle() {} }, dataset: {}, style: { setProperty() {} }, setPointerCapture() {}, focus() {} };
  const context = vm.createContext({
    app, view, alignmentTargets, snapAxis, prefs: (_, fallback) => fallback,
    viewportWorldRect: () => ({ x: 0, y: 0, r: 1000, b: 800 }), state: { board }, lasso: null, hidden: new Set(),
    object, objectList: () => Object.values(board.objects), strokeList: () => Object.values(board.strokes),
    objectAt: point => Object.values(board.objects).find(o => point.x >= o.x && point.x <= o.x + o.w && point.y >= o.y && point.y <= o.y + o.h),
    strokeBounds, strokeHits, strokeInPolygon, pointInPolygon,
    isInkTool: mode => ['pen', 'highlighter', 'eraser', 'lasso'].includes(mode),
    inkSettings: { fingerDraws: false }, drawingCursorSize: () => 10, inkCursor: () => 'crosshair',
    screenToWorld: (x, y) => ({ x: (x - view.x) / zoom, y: (y - view.y) / zoom }),
    select(ids) { app.selection = new Set(ids); }, clearSelection() { app.selection.clear(); },
    toggleSelect(id) { if (app.selection.has(id)) app.selection.delete(id); else app.selection.add(id); },
    updateObjects: (ids, update) => patch(board.objects, ids, update),
    updateStrokes: (ids, update) => patch(board.strokes, ids, update),
    removeStrokes: ids => ids.forEach(id => delete board.strokes[id]),
    removeObjects: ids => ids.forEach(id => delete board.objects[id]),
    transact: fn => fn(),
    beginGesture() {}, endGesture() {}, scheduleLive() {}, scheduleRedraw() {}, positionLassoBar() {},
    emit() {}, sendPresence() {}, updateSelectionUI() {}, stopEdit() {},
    createObjectAt() { assert.fail('selection must never create objects'); },
    startEdit() {},
  });
  vm.runInContext(withoutExports(ink.slice(ink.indexOf('let lassoBar ='), ink.indexOf('function drawLasso('))), context);
  vm.runInContext(withoutExports(ink.slice(ink.indexOf('export function deleteInkSelection('), ink.indexOf('export function duplicateInkSelection('))), context);
  vm.runInContext(withoutExports(canvas.replace(/^import\b[\s\S]*?from "[^"\n]+";\r?\n/gm, '')), context);
  context.testShell = shell;
  vm.runInContext('shell = testShell; marquee = {hidden: true, style: {}};', context);
  const call = code => vm.runInContext(code, context);
  const event = (x, y, extras = {}) => ({
    clientX: x * zoom + view.x, clientY: y * zoom + view.y, pointerType, pointerId: 1,
    button: 0, buttons: 1, target: { closest: () => null }, ...extras,
  });
  const pointer = (phase, x, y, extras) => { context.event = event(x, y, extras); call(`onPointer${phase}(event)`); };
  const selected = () => call('inkSelection()');
  return { app, board, call, pointer, selected };
}

for (const pointerType of ['mouse', 'pen', 'touch']) {
  for (const zoom of [.25, 1, 2]) {
    const f = fixture(pointerType, zoom);
    // Release can be the only event carrying the final rectangle corner.
    f.pointer('Down', 10, 10);
    f.pointer('Up', 170, 90);
    assert.deepEqual(Array.from(f.selected().strokeIds), ['ink']);
    assert.deepEqual(Array.from(f.selected().objectIds), ['card']);
    assert.equal(f.app.selection.size, 0, 'mixed selection has one owner');
    f.pointer('Down', 100, 60);
    f.pointer('Up', 120, 70);
    assert.equal(f.board.objects.card.x, 130, 'mixed selection moves the card');
    assert.equal(f.board.strokes.ink.points[0][0], 50, 'mixed selection moves handwriting');
    f.call('deleteInkSelection()');
    assert.equal(Object.keys(f.board.strokes).length, 0);
    assert.equal(Object.keys(f.board.objects).length, 0);

    const l = fixture(pointerType, zoom);
    l.call("setMode('lasso')");
    l.pointer('Down', 10, 10);
    l.pointer('Move', 170, 10);
    l.pointer('Move', 170, 90);
    l.pointer('Up', 10, 90);
    assert.deepEqual(Array.from(l.selected().strokeIds), ['ink'], `${pointerType} lasso selects ink at ${zoom}x`);
    assert.deepEqual(Array.from(l.selected().objectIds), ['card']);
    l.call("setMode('select')");
    assert.ok(l.selected(), 'switching to Select keeps the lasso selection');
    assert.equal(l.call('endLasso()'), 2, 'ending an idle selection is harmless');
    const bounds = { ...l.selected().bounds };
    l.pointer('Down', bounds.r, bounds.b);
    l.pointer('Up', bounds.x + 2 * (bounds.r - bounds.x), bounds.y + 2 * (bounds.b - bounds.y));
    assert.equal(l.board.objects.card.w, 80, 'selected cards resize with the ink');
    assert.equal(l.board.strokes.ink.size, 6, 'selected ink resizes');

    const c = fixture(pointerType, zoom);
    c.pointer('Down', 60, 50);
    c.pointer('Up', 60, 50);
    assert.deepEqual(Array.from(c.selected().strokeIds), ['ink'], 'click selects handwriting');
    c.pointer('Down', 125, 30, { shiftKey: true });
    c.pointer('Up', 125, 30, { shiftKey: true });
    assert.deepEqual(Array.from(c.selected().objectIds), ['card'], 'Shift-click adds a card to selected ink');
    c.pointer('Down', 200, 200);
    c.pointer('Up', 200, 200);
    assert.equal(c.selected(), null, 'clicking empty space clears selection');
    c.call('onDoubleClick(event); onDoubleClick(event)');
    assert.equal(Object.keys(c.board.objects).length, 1, 'repeated empty double clicks never create notes');
  }
}
console.log('Selection regressions passed: mouse, pen, and touch at three zoom levels select, move, resize, and delete ink and cards; empty double clicks create nothing.');

{
  const f = fixture('pen');
  const ui = readFileSync(new URL('../client/src/ui.js', import.meta.url), 'utf8');
  const fit = ui.slice(ui.indexOf('function fitSelection()')).split('\n}')[0] + '\n}';
  f.call(fit + '\nfunction fitRect(box) { return globalThis.fitted = box; }');
  f.call("selectInk(['ink'], ['card']); fitSelection()");
  assert.equal(f.call('fitted.r'), 150);
  assert(f.call('fitted.x') <= 30, 'zoom includes the ink as well as the card');
  f.call("selectInk(Array(160000).fill('ink')); fitSelection()");
  assert.equal(f.call('fitted.r'), strokeBounds(f.board.strokes.ink).r);
}

{
  const f = fixture('touch');
  f.call(`
    let depth = 0, cancelled = 0, finished = 0;
    beginGesture = () => depth++;
    endGesture = () => depth--;
    function beginStroke() {}
    function cancelStroke() { cancelled++; }
    function extendStroke() {}
    function endStroke() { finished++; }
    inkSettings.fingerDraws = true;
    setMode('pen');
  `);
  f.pointer('Down', 10, 10);
  f.pointer('Down', 20, 20, { pointerId: 2 });
  assert.equal(f.call('cancelled'), 1);
  assert.equal(f.call('depth'), 0, 'pinching ends the interrupted drawing gesture');
  f.pointer('Up', 20, 20, { pointerId: 2 });
  f.pointer('Up', 10, 10);
  f.pointer('Down', 30, 30, { pointerType: 'pen', pointerId: 3 });
  f.pointer('Down', 10, 10);
  f.pointer('Down', 20, 20, { pointerId: 2 });
  f.pointer('Up', 30, 30, { pointerType: 'pen', pointerId: 3 });
  assert.equal(f.call('finished'), 1, 'palm touches leave the active stylus stroke alone');
  assert.equal(f.call('depth'), 0);
  f.pointer('Up', 10, 10);
  f.pointer('Up', 20, 20, { pointerId: 2 });
  f.call("setMode('note')");
  f.pointer('Down', 20, 20);
  f.pointer('Cancel', 20, 20);
  assert.equal(f.call('drag'), null, 'cancelling a tap creates no card');
}

{
  const f = fixture('mouse');
  f.call(`
    let zooms = 0;
    function zoomAt() { zooms++; }
    const strip = { scrollWidth: 700, clientWidth: 320, scrollHeight: 50, clientHeight: 50, scrollLeft: 0 };
    const math = { scrollHeight: 900, clientHeight: 200 };
    function wheel(region, ctrlKey = false) {
      onWheel({ target: { closest: selectors => selectors.includes(region) ? (region === ".toolbar" ? strip : math) : null },
        deltaX: 0, deltaY: 100, deltaMode: 0, ctrlKey, preventDefault() {} });
    }
  `);
  assert.equal(f.call("wheel('.toolbar'); strip.scrollLeft"), 100);
  assert.equal(f.call("wheel('.math-view'); zooms"), 0, 'scrolling long content does not zoom');
  assert.equal(f.call("wheel('.math-view', true); zooms"), 1, 'pinch zoom stays available over long content');
  assert.equal(f.call("wheel('.canvas-shell'); zooms"), 2);
}

{
  const f = fixture('touch');
  f.call("setMode('pen'); penSeen = true; inkSettings.fingerDraws = true; function beginStroke() {}");
  f.pointer('Down', 30, 30, { target: { closest: s => s.includes('.ink-bar') } });
  assert.equal(f.call('drag'), null, 'the space between ink controls is not canvas');
  f.pointer('Down', 30, 30);
  assert.equal(f.call('drag.kind'), 'pan', 'a stylus overrides automatic finger drawing');
  f.pointer('Up', 30, 30);
  f.call('inkSettings.fingerDrawsChosen = true');
  f.pointer('Down', 30, 30);
  assert.equal(f.call('drag.kind'), 'ink', 'an explicit finger drawing preference is honored');
}

for (const zoom of [.5, 1, 2]) {
  const f = fixture('mouse', zoom);
  f.board.objects.target = { id: 'target', type: 'note', x: 300, y: 250, w: 40, h: 50 };
  f.pointer('Down', 120, 35);
  f.pointer('Move', 310 - 4 / zoom, 130);
  assert.equal(f.board.objects.card.x, 300, 'snap within four screen pixels');
  f.pointer('Move', 310 - 4 / zoom, 130, { altKey: true });
  assert.equal(f.board.objects.card.x, 300 - 4 / zoom, 'Alt bypasses alignment');
  f.pointer('Move', 310 - 4 / zoom, 130, { shiftKey: true });
  assert.equal(f.board.objects.card.y, 20, 'Shift keeps the original axis');
  f.pointer('Up', 310, 130);
}

{
  const cards = [
    { id: 'a', x: 90, y: 1, w: 40, h: 60 },
    { id: 'b', x: 1, y: 2, w: 180, h: 40 },
    { id: 'c', x: 3, y: 3, w: 50, h: 50 },
    { id: 'd', x: 50, y: 4, w: 50, h: 40 },
    { id: 'locked', x: -40, y: 12, w: 80, h: 80, props: { locked: true } },
    { id: 'page', type: 'frame', x: -100, y: -100, w: 700, h: 900 },
  ];
  const grid = arrangeCards(cards, 'grid');
  assert.equal(grid.size, 4);
  assert.deepEqual(grid.get('a'), { x: 205, y: 1 });
  assert.deepEqual(grid.get('d'), { x: 205, y: 85 });
  assert.deepEqual(arrangeCards(cards, 'right').get('a'), { x: 141 });
  assert.deepEqual(arrangeCards(cards, 'row').get('c'), { x: 205, y: 1 });
  assert.deepEqual(arrangeCards(cards, 'column').get('b'), { x: 1, y: 85 });
  assert.equal(cards[0].x, 90);
}

{
  const f = fixture('pen');
  f.call("selectInk(['ink']); removeStrokes = () => { lasso = null; }");
  assert.equal(f.call('deleteInkSelection()'), 1, 'synchronous selection cleanup cannot interrupt a delete');
}

{
  const f = fixture('mouse');
  f.call("setMode('note')");
  f.pointer('Down', 40, 100, { button: 2, buttons: 2 });
  f.pointer('Up', 40, 100, { button: 2, buttons: 0 });
  assert.equal(f.call('drag'), null);
}
