// Unit tests for the geometry behind direct manipulation: snapping, equal
// spacing, arranging, groups, connectors, shapes and text fitting. All of it is
// pure code, so nothing here needs a browser.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SpatialIndex, alignedGuides, bounds, gridStep, placeNeighbor, snapMove, snapPoint, snapResize, snapToGrid, spacingHints } from '../packages/client/src/geometry.js';
import { align, closeOverGroups, distribute, groupIndex, matchSize, readingOrder, regroupCopies, tidy } from '../packages/client/src/arrange.js';
import { bendFromPointer, branchSides, connectorGeometry, connectorSvg, headsOf, pickSides, rayEdgePoint, sidePoint, sideToward } from '../packages/client/src/connectors.js';
import { SHAPES, shapeMarkup, textInsets } from '../packages/client/src/shapes.js';
import { boardToPicture, minimapLayout, pictureToBoard } from '../packages/client/src/minimap-math.js';
import { countLines, estimateWidth, fitFontSize, noteBaseSize } from '../packages/client/src/fit-text.js';

const box = (id, x, y, w = 100, h = 60) => ({ id, x, y, w, h });
const near = (actual, expected, message, tolerance = 0.51) => assert.ok(Math.abs(actual - expected) <= tolerance, `${message}: ${actual} is not ${expected}`);

// ----------------------------------------------------------------- snapping
{
  const others = [box('a', 0, 0), box('b', 300, 200)];
  // 4 px off the left edge of "a" at 1x: snaps and shows a vertical guide.
  const moved = snapMove(box('m', 4, 150), others, 6);
  assert.equal(moved.dx, -4, 'left edges line up');
  const guide = moved.guides.find((g) => g.axis === 'x' && g.at === 0);
  assert.ok(guide, 'a vertical guide is drawn on the shared edge');
  assert.ok(guide.from <= 0 && guide.to >= 210, 'the guide spans both cards');
  // Outside the threshold nothing moves.
  const free = snapMove(box('m', 40, 120), others, 6);
  assert.equal(free.dx, 0);
  assert.equal(free.dy, 0);
  assert.equal(free.guides.length, 0);
  // Centres meet centres.
  const centred = snapMove(box('m', 52, 150, 100, 60), [box('c', 0, 0, 200, 60)], 6);
  assert.equal(centred.dx, -2, 'centre to centre snap');
  // Right edge to left edge (cards that touch) and top to bottom.
  const touching = snapMove(box('m', 103, 3), [box('a', 0, 0)], 6);
  assert.equal(touching.dx, -3);
  assert.equal(touching.dy, -3);
  // Snap distance is in screen pixels: the same 5 px screen distance is 10 world px at 0.5x.
  assert.equal(snapMove(box('m', 8, 150), others, 6 / 1).dx, 0, 'at 1x, 8 px is out of range');
  assert.equal(snapMove(box('m', 8, 150), others, 6 / 0.5).dx, -8, 'at half zoom 8 world px is 4 screen px');
  // Suspended snapping is the caller's job; a zero threshold never moves.
  assert.equal(snapMove(box('m', 1, 1), others, 0).dx, 0, 'zero threshold only matches exact alignment');
}

// ------------------------------------------------------------ equal spacing
{
  // a [0..100], b [300..400]: a card of 100 between them sits at 150 for equal 50 gaps.
  const row = [box('a', 0, 0), box('b', 300, 0)];
  const moved = snapMove(box('m', 153, 20), row, 6);
  assert.equal(moved.dx, -3, 'snaps to equal gaps between two neighbours');
  assert.ok(moved.gaps.some((g) => g.axis === 'x' && g.gap === 100 - 50), 'shows the equal gap hint');
  const hint = moved.gaps.find((g) => g.axis === 'x');
  assert.equal(hint.spans.length, 2);
  near(hint.spans[0][1] - hint.spans[0][0], hint.spans[1][1] - hint.spans[1][0], 'both gaps are equal');
  // Continuing a row: a, b with a 50 gap, new card goes 50 after b.
  const pair = [box('a', 0, 0), box('b', 150, 0)];
  const next = snapMove(box('m', 303, 5), pair, 6);
  assert.equal(next.dx, -3, 'extends an existing rhythm');
  assert.equal(next.box.x, 300);
  // Cards on other rows never count as neighbours.
  assert.equal(spacingHints(box('m', 150, 0), [box('a', 0, 300), box('b', 300, 300)], 'x').length, 0);
  // Vertical spacing works the same way.
  const column = [box('a', 0, 0), box('b', 0, 300)];
  // 240 free between a and b, minus the card's 60, leaves 90 above and below.
  const down = snapMove(box('m', 10, 154), column, 6);
  assert.equal(down.box.y, 150, 'equal vertical gaps');
  assert.ok(down.gaps.some((g) => g.axis === 'y' && g.gap === 90));
  assert.equal(snapMove(box('m', 10, 165), column, 6).dy, 0, 'too far to snap');
}

// ------------------------------------------------------------------ resize
{
  const others = [box('a', 0, 0, 300, 100)];
  const grown = snapResize(box('m', 0, 200, 296, 50), 'e', others, 6);
  assert.equal(grown.box.w, 300, 'the dragged edge snaps to the neighbour');
  assert.equal(grown.box.x, 0);
  assert.ok(grown.guides.some((g) => g.axis === 'x' && g.at === 300));
  const west = snapResize(box('m', 4, 200, 100, 50), 'w', others, 6);
  assert.equal(west.box.x, 0);
  assert.equal(west.box.w, 104, 'the opposite edge stays put');
  const corner = snapResize(box('m', 0, 0, 296, 97), 'se', others, 6);
  assert.deepEqual([corner.box.w, corner.box.h], [300, 100]);
  const point = snapPoint({ x: 3, y: 98 }, others, 6);
  assert.deepEqual([point.x, point.y], [0, 100], 'a drawn corner snaps to edges');
}

// --------------------------------------------------------------------- grid
assert.equal(snapToGrid(37, 24), 48);
assert.equal(snapToGrid(-11, 24) + 0, 0);
assert.equal(gridStep('dots'), 28);
assert.equal(gridStep('unknown'), 24);

// ----------------------------------------------------------- spatial index
{
  const index = new SpatialIndex(400);
  for (let i = 0; i < 2000; i++) index.add(`o${i}`, box(`o${i}`, (i % 50) * 150, Math.floor(i / 50) * 100, 120, 80));
  index.add('huge', { id: 'huge', x: -1e6, y: -1e6, w: 2e6, h: 2e6 });
  const hits = index.query({ x: 0, y: 0, w: 300, h: 200 });
  assert.ok(hits.includes('o0') && hits.includes('o1') && hits.includes('huge'));
  assert.ok(!hits.includes('o1999'));
  assert.ok(hits.length < 30, `only nearby cards come back, got ${hits.length}`);
  const t = performance.now();
  for (let i = 0; i < 1000; i++) index.query({ x: i, y: i, w: 800, h: 600 });
  assert.ok(performance.now() - t < 400, 'a thousand viewport queries stay fast with 2000 cards');
  // Snapping against a few hundred nearby candidates fits in a frame many times over.
  const candidates = index.query({ x: 0, y: 0, w: 3000, h: 2000 }).map((id) => index.rects.get(id));
  const s = performance.now();
  for (let i = 0; i < 200; i++) snapMove(box('m', 500 + i, 400 + i), candidates, 6);
  const per = (performance.now() - s) / 200;
  assert.ok(per < 4, `snapping ${candidates.length} candidates takes ${per.toFixed(2)} ms`);
}

// --------------------------------------------------------------- placement
{
  const source = box('s', 0, 0, 200, 100);
  assert.deepEqual(placeNeighbor(source, 'right', []), { x: 256, y: 0 });
  assert.deepEqual(placeNeighbor(source, 'left', []), { x: -256, y: 0 });
  assert.deepEqual(placeNeighbor(source, 'down', []), { x: 0, y: 156 });
  assert.deepEqual(placeNeighbor(source, 'up', []), { x: 0, y: -156 });
  // A taken spot fans out sideways instead of stacking on top.
  const taken = placeNeighbor(source, 'right', [box('t', 256, 0, 200, 100)]);
  assert.equal(taken.x, 256);
  assert.notEqual(taken.y, 0);
  const second = placeNeighbor(source, 'right', [box('t', 256, 0, 200, 100), box('u', 256, taken.y, 200, 100)]);
  assert.notDeepEqual(second, taken);
}

// ------------------------------------------------------------------ arrange
{
  const items = [box('a', 10, 100, 100, 50), box('b', 200, 20, 60, 80), box('c', 400, 60, 80, 40)];
  const b = bounds(items);
  assert.deepEqual(b, { x: 10, y: 20, w: 470, h: 130 });
  assert.equal(align(items, 'left').get('b').x, 10);
  assert.equal(align(items, 'right').get('a').x, 480 - 100);
  assert.equal(align(items, 'center').get('b').x, 10 + (470 - 60) / 2);
  assert.equal(align(items, 'top').get('a').y, 20);
  assert.equal(align(items, 'bottom').get('b').y, 150 - 80);
  assert.equal(align(items, 'middle').get('c').y, 20 + (130 - 40) / 2);
  assert.equal(align([items[0]], 'left').size, 0, 'one card has nothing to align to');
  assert.equal(align(items, 'left').has('a'), false, 'cards already in place are untouched');

  const spread = [box('a', 0, 0, 100, 50), box('b', 130, 0, 100, 50), box('c', 500, 0, 100, 50)];
  const even = distribute(spread, 'x');
  assert.equal(even.get('b').x, 250, 'equal 150 gaps: 600 - 300 = 300 over two gaps');
  assert.equal(even.has('a'), false, 'outer cards stay');
  assert.equal(distribute(spread.slice(0, 2), 'x').size, 0, 'needs three or more');
  const column = distribute([box('a', 0, 0, 50, 100), box('b', 0, 120, 50, 100), box('c', 0, 500, 50, 100)], 'y');
  assert.equal(column.get('b').y, 250);

  const sizes = matchSize([box('a', 0, 0, 100, 50), box('b', 0, 0, 220, 170), box('c', 0, 0, 80, 90)], 'both');
  assert.deepEqual(sizes.get('a'), { w: 220, h: 170 }, 'everything matches the largest');
  assert.deepEqual(matchSize([box('a', 0, 0, 100, 50), box('b', 0, 0, 220, 170)], 'width').get('a'), { w: 220 });
}

// -------------------------------------------------------------------- tidy
{
  // Six notes in two untidy rows of three: reading order is rows first, left to right.
  const messy = [
    box('c', 410, 8, 100, 80), box('a', 7, 0, 100, 80), box('b', 205, 14, 100, 80),
    box('f', 395, 210, 100, 80), box('d', 2, 190, 100, 80), box('e', 210, 200, 100, 80),
  ];
  assert.deepEqual(readingOrder(messy).map((row) => row.map((o) => o.id)), [['a', 'b', 'c'], ['d', 'e', 'f']]);
  const grid = tidy(messy);
  const place = (id) => ({ ...messy.find((o) => o.id === id), ...(grid.get(id) ?? {}) });
  const a = place('a');
  const b = place('b');
  const c = place('c');
  const d = place('d');
  assert.equal(a.y, b.y);
  assert.equal(b.y, c.y, 'a row shares one top edge');
  assert.equal(a.x, d.x, 'a column shares one left edge');
  assert.ok(b.x > a.x + 100 && c.x > b.x + 100, 'columns do not overlap');
  assert.ok(d.y > a.y + 80, 'rows do not overlap');
  assert.equal(b.x - (a.x + 100), c.x - (b.x + 100), 'gaps are even');
  // A single column stays a column; a single row stays a row.
  const column = tidy([box('a', 3, 0, 100, 50), box('b', 0, 90, 100, 50), box('c', 5, 200, 100, 50)]);
  assert.equal(new Set([3, 0, 5].map((x, i) => (column.get('abc'[i]) ?? { x }).x)).size, 1);
  const row = tidy([box('a', 0, 3, 100, 50), box('b', 200, 0, 100, 50), box('c', 400, 5, 100, 50)]);
  assert.equal(new Set(['a', 'b', 'c'].map((id, i) => (row.get(id) ?? { y: [3, 0, 5][i] }).y)).size, 1);
  // Tidying twice changes nothing.
  const once = messy.map((o) => ({ ...o, ...(grid.get(o.id) ?? {}) }));
  assert.equal(tidy(once).size, 0, 'tidy is stable');
}

// ------------------------------------------------------------------- groups
{
  const objects = {
    a: { id: 'a', props: { group: 'g1' } }, b: { id: 'b', props: { group: 'g1' } },
    c: { id: 'c', props: { group: 'g2' } }, d: { id: 'd', props: {} }, e: { id: 'e', props: { group: 'g2' } },
  };
  const strokes = { s1: { id: 's1', group: 'g1' }, s2: { id: 's2' } };
  const index = groupIndex(Object.values(objects), Object.values(strokes));
  assert.deepEqual(index.get('g1'), { objectIds: ['a', 'b'], strokeIds: ['s1'] });
  const closed = closeOverGroups({ objectIds: ['a'] }, objects, strokes);
  assert.deepEqual([...closed.objectIds].sort(), ['a', 'b'], 'picking one member picks the group');
  assert.deepEqual([...closed.strokeIds], ['s1'], 'ink in the group comes along');
  assert.deepEqual([...closeOverGroups({ objectIds: ['d'] }, objects, strokes).objectIds], ['d']);
  assert.deepEqual([...closeOverGroups({ objectIds: ['a'] }, objects, strokes, 'g1').objectIds], ['a'], 'an entered group is picked member by member');
  // Deleting down to one member dissolves the group.
  const left = { a: objects.a, d: objects.d };
  assert.equal(groupIndex(Object.values(left)).size, 0);
  assert.deepEqual([...closeOverGroups({ objectIds: ['a'] }, left, {}).objectIds], ['a']);
  // Copies get their own group ids, never the original's.
  let n = 0;
  const copies = regroupCopies([{ props: { group: 'g1' } }, { props: { group: 'g1' } }, { props: { group: 'g2' } }, { props: {} }], () => `new${++n}`);
  assert.equal(copies[0].props.group, 'new1');
  assert.equal(copies[1].props.group, 'new1');
  assert.equal(copies[2].props.group, undefined, 'a lone copy leaves its group');
  assert.equal(n, 1);
}

// --------------------------------------------------------------- connectors
{
  const from = box('f', 0, 0, 200, 100);
  const to = box('t', 400, 20, 200, 100);
  assert.deepEqual(pickSides(from, to), ['r', 'l']);
  assert.deepEqual(pickSides(to, from), ['l', 'r']);
  assert.deepEqual(pickSides(from, box('u', 10, 300, 200, 100)), ['b', 't']);
  assert.deepEqual(branchSides(from, box('u', 10, 900, 200, 100)), ['r', 'l'], 'mind-map branches leave sideways');
  assert.equal(sideToward(from, { x: 500, y: 60 }), 'r');
  assert.equal(sideToward(from, { x: 100, y: -300 }), 't');
  assert.deepEqual(sidePoint(from, 'r', 6), { x: 206, y: 50 });
  assert.deepEqual(sidePoint(from, 't', 0), { x: 100, y: 0 });
  // The ray leaves a rectangle or an ellipse at the right place.
  const out = rayEdgePoint(from, { x: 500, y: 50 }, 0);
  assert.deepEqual([out.x, out.y], [200, 50]);
  const oval = rayEdgePoint(from, { x: 500, y: 50 }, 0, 'ellipse');
  assert.equal(oval.x, 200);
  const diag = rayEdgePoint(box('e', 0, 0, 200, 200), { x: 300, y: 300 }, 0, 'ellipse');
  near(diag.x, 100 + 100 / Math.SQRT2, 'a diagonal leaves the ellipse, not its bounding box');

  const a = { x: 0, y: 0 };
  const b = { x: 300, y: 200 };
  const straight = connectorGeometry(a, b);
  assert.equal(straight.d, 'M0 0L300 200');
  assert.deepEqual(straight.mid, { x: 150, y: 100 });
  assert.equal(straight.handle, null, 'a straight line has no bend handle');
  assert.equal(connectorGeometry(a, b, { route: 'nonsense' }).d, straight.d, 'unknown routes draw straight');

  const bow = connectorGeometry(a, b, { route: 'curve', sa: 'r', sb: 'l' });
  assert.match(bow.d, /^M0 0C/);
  assert.ok(bow.handle, 'a curve has a bend handle');
  const bent = connectorGeometry(a, b, { route: 'curve', sa: 'r', sb: 'l', bend: 60 });
  assert.notDeepEqual(bent.mid, bow.mid);
  // Dragging the handle to where it is gives the same bend back.
  assert.equal(bendFromPointer(bent, bent.mid), 60, 'dragging the handle to the middle of the bent curve gives the same bend');
  assert.equal(bendFromPointer(bow, bow.mid), 0);

  const hv = connectorGeometry({ x: 0, y: 0 }, { x: 300, y: 200 }, { route: 'elbow', sa: 'r', sb: 'l' });
  assert.ok(hv.points.every((p, i, all) => i === 0 || p.x === all[i - 1].x || p.y === all[i - 1].y), 'elbows only turn at right angles');
  assert.ok(hv.points.length >= 4);
  assert.deepEqual(hv.handle, { x: hv.bend.base, y: hv.handle.y });
  const moved = connectorGeometry({ x: 0, y: 0 }, { x: 300, y: 200 }, { route: 'elbow', sa: 'r', sb: 'l', bend: 40 });
  assert.equal(moved.handle.x, hv.handle.x + 40, 'bend moves the middle segment');
  assert.equal(bendFromPointer(moved, moved.handle), 40);
  const corner = connectorGeometry({ x: 0, y: 0 }, { x: 200, y: 200 }, { route: 'elbow', sa: 'r', sb: 't' });
  assert.equal(corner.handle, null, 'a single corner has nothing to bend');
  assert.ok(corner.points.length >= 3);
  // Free ends still produce a path.
  assert.match(connectorGeometry(a, b, { route: 'elbow' }).d, /^M0 0/);

  // Heads: the old single `head` field still means what it did.
  assert.deepEqual(headsOf({}), { start: 'none', end: 'arrow' });
  assert.deepEqual(headsOf({ head: 'both' }), { start: 'arrow', end: 'arrow' });
  assert.deepEqual(headsOf({ head: 'none' }), { start: 'none', end: 'none' });
  assert.deepEqual(headsOf({ startHead: 'dot', endHead: 'arrow' }), { start: 'dot', end: 'arrow' });

  const arrow = { x: 0, y: 0, props: { color: '#111', width: 3, dash: true, startHead: 'dot', endHead: 'arrow' } };
  const svg = connectorSvg(arrow, straight, a, b, 24);
  assert.match(svg, /stroke-dasharray/);
  assert.match(svg, /<circle cx="0" cy="0" r="/, 'a dot head is drawn at the start');
  assert.match(svg, /<path d="M[^"]*L300 200L[^"]*Z"/, 'an arrow head is drawn at the end');
  assert.match(svg, /data-end="a"/);
  assert.match(svg, /translate\(24 24\)/);
  const plain = connectorSvg({ x: 0, y: 0, props: { head: 'none' } }, straight, a, b, 24);
  assert.ok(!/Z"/.test(plain), 'no head when there is none');
}

// ------------------------------------------------------------------- shapes
{
  const common = 'fill="x" stroke="y"';
  for (const [kind] of SHAPES) {
    const markup = shapeMarkup(kind, 220, 150, common);
    assert.ok(markup.includes('fill="x"'), `${kind} carries the fill`);
    assert.ok(!markup.includes('NaN') && !markup.includes('{common}'), `${kind} has no broken numbers`);
    const inset = textInsets(kind, 220, 150);
    if (inset) assert.ok(inset.left + inset.right < 220 && inset.top + inset.bottom < 150, `${kind} leaves room for text`);
  }
  assert.equal(SHAPES.length, 11);
  assert.equal(textInsets('rect', 100, 100), null, 'old shapes keep their layout');
  assert.equal(textInsets('ellipse', 100, 100), null);
  // Old shapes draw exactly as they did.
  assert.equal(shapeMarkup('rect', 100, 80, common), `<rect x="1" y="1" width="98" height="78" rx="10" ${common}/>`);
  assert.equal(shapeMarkup('ellipse', 100, 80, common), `<ellipse cx="50" cy="40" rx="48" ry="38" ${common}/>`);
  assert.equal(shapeMarkup('diamond', 100, 80, common), `<polygon points="50,2 98,40 50,78 2,40" ${common}/>`);
  assert.equal(shapeMarkup('triangle', 100, 80, common), `<polygon points="50,2 98,78 2,78" ${common}/>`);
  assert.match(shapeMarkup('whatever', 100, 80, common), /^<rect /, 'unknown kinds fall back to the rectangle');
  assert.equal(shapeMarkup('star', 100, 100, common).match(/\d+(\.\d+)?,\d+(\.\d+)?/g).length, 10);
}

// ------------------------------------------------------------------ fit text
{
  const measure = (text, size) => text.length * size * 0.5;
  assert.equal(countLines('hello world', 1000, 10, measure), 1);
  assert.equal(countLines('a\n\nb', 1000, 10, measure), 3, 'blank lines count');
  assert.equal(countLines('one two three four', 45, 10, measure), 3, 'wraps at word boundaries');
  assert.equal(countLines('x'.repeat(100), 100, 10, measure), 5, 'a long word breaks across lines');
  // Short text keeps the full size; long text shrinks; huge text stops at the minimum.
  const box = { width: 190, height: 140, max: 13.5, min: 9, measure };
  assert.equal(fitFontSize('Hi', box), 13.5);
  const long = 'word '.repeat(60);
  const size = fitFontSize(long, box);
  assert.ok(size < 13.5 && size >= 9, `shrinks long text, got ${size}`);
  assert.equal(fitFontSize('word '.repeat(2000), box), 9, 'never below the readable minimum');
  // The chosen size really does fit, and one step larger would not.
  const lines = (s) => countLines(long, box.width, s, measure) * s * 1.5;
  assert.ok(lines(size) <= box.height);
  assert.ok(lines(size + 0.5) > box.height || size + 0.5 > 13.5);
  // A taller note allows a bigger size.
  assert.ok(fitFontSize(long, { ...box, height: 400 }) > size);
  assert.equal(fitFontSize('', box), 13.5);
  assert.equal(fitFontSize('# **bold** heading', box), 13.5, 'markdown marks take no room');
  // The browser-free estimate behaves sensibly.
  assert.ok(estimateWidth('WWWW', 10) > estimateWidth('iiii', 10));
  assert.ok(estimateWidth('日本語', 10) >= 30);
  // Notes grow their text with the card, never below the normal size.
  assert.equal(noteBaseSize(220, 170), 15);
  assert.equal(noteBaseSize(120, 90), 15);
  assert.ok(noteBaseSize(440, 340) > 15);
  assert.ok(noteBaseSize(4000, 4000) <= 15 * 1.8 + 0.01);
}

// ------------------------------------------------------------------ minimap
{
  const layout = minimapLayout({ x: 0, y: 0, w: 1000, h: 500 }, [{ x: -200, y: 100, w: 400, h: 300 }], 200, 132);
  // Everything that must stay visible fits inside the picture.
  for (const r of [{ x: 0, y: 0, w: 1000, h: 500 }, { x: -200, y: 100, w: 400, h: 300 }]) {
    const a = boardToPicture(layout, r.x, r.y);
    const b = boardToPicture(layout, r.x + r.w, r.y + r.h);
    assert.ok(a.x >= 0 && a.y >= 0 && b.x <= 200 && b.y <= 132, 'rectangle stays inside the picture');
  }
  // Clicking a spot and mapping it back round-trips.
  const back = pictureToBoard(layout, ...Object.values(boardToPicture(layout, 123, 77)));
  near(back.x, 123, 'round trip x', 0.001);
  near(back.y, 77, 'round trip y', 0.001);
  assert.equal(minimapLayout(null, [], 200, 132).key, 'empty', 'an empty board still has a layout');
}

console.log('Canvas geometry passed: snapping, equal spacing, resize, arrange, tidy, groups, connectors, shapes and text fit.');

{
  // view.js needs a page, so the one pure rule in it is read from the source.
  const source = readFileSync(new URL('../packages/client/src/view.js', import.meta.url), 'utf8');
  const isWheelNotch = new Function(`${source.match(/export function isWheelNotch[\s\S]*?\n}/)[0].replace('export ', 'return ')}`)();
  const wheel = (deltaX, deltaY, wheelDeltaY, deltaMode = 0) => ({ deltaX, deltaY, wheelDeltaY, deltaMode });
  for (const [name, event] of Object.entries({
    'Chrome on Windows': wheel(0, 100, -120), 'Chrome on Linux': wheel(0, 120, -120), 'two notches at once': wheel(0, -200, 240),
    'a Mac mouse': wheel(0, 40, -120), 'a Mac mouse turned fast': wheel(0, 120, -360), 'Firefox counting lines': wheel(0, 3, 0, 1),
  })) assert.equal(isWheelNotch(event), true, `${name} is a mouse wheel`);
  for (const [name, event] of Object.entries({
    'a slow swipe': wheel(0, 3, -9), 'a slanted swipe': wheel(12, 40, -120), 'a brisk start': wheel(0, 47, -141), 'a pinch': wheel(0, -2.5, 7), 'a sideways swipe': wheel(30, 0, 0),
  })) assert.equal(isWheelNotch(event), false, `${name} is a trackpad`);

  // A swipe can start on a whole notch; its next event gives it away.
  const block = source.slice(source.indexOf('export function isWheelNotch'), source.indexOf('/** Safari on a Mac')).replaceAll('export ', '');
  const turn = (events) => new Function('events', `
    const view = { x: 0, y: 0, zoom: 1 };
    const clamp = (n, low, high) => Math.min(high, Math.max(low, n));
    const stopViewAnimation = () => {};
    const smoothZoom = (factor) => { view.zoom *= factor; };
    const zoomAt = (zoom) => { view.zoom = zoom; };
    const panBy = (dx, dy) => { view.x += dx; view.y += dy; };
    ${block}
    for (const event of events) wheelView(event);
    return view;`)(events.map(([timeStamp, deltaY, wheelDeltaY, deltaX = 0]) => ({ timeStamp, deltaY, wheelDeltaY, deltaX, deltaMode: 0, clientX: 0, clientY: 0 })));
  assert.deepEqual(turn([[0, 40, -120], [16, 33, -99], [32, 21, -63]]), { x: 0, y: -94, zoom: 1 }, 'a swipe starting at 40 px only pans');
  assert.deepEqual(turn([[0, 80, -240], [8, 80, -240], [16, 61, -183]]), { x: 0, y: -221, zoom: 1 }, 'a swipe starting at 80 px only pans');
  const spin = turn([[0, 40, -120], [16, 120, -360], [32, 40, -120]]);
  assert.equal(spin.y, 0, 'a mouse wheel never pans');
  assert.ok(spin.zoom < 1, 'a mouse wheel zooms');
}
