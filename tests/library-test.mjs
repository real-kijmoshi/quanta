import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { connectorGeometry } from "../packages/client/src/connectors.js";
import {
  branchInk,
  createMindMap,
  hiddenMindIds,
  isMindNode,
  mindArrowGeometry,
  mindRecords,
  tidyTree,
} from "../packages/client/src/mindmap.js";
import {
  addCard,
  addColumn,
  cycleCardColor,
  cycleColumnColor,
  defaultKanbanProps,
  doneCount,
  kanbanText,
  locateCard,
  moveCard,
  moveColumn,
  normalizeKanban,
  removeCard,
  removeColumn,
  renameColumn,
  setCardText,
  shiftCardColumn,
  toggleCardDone,
} from "../packages/client/src/kanban.js";
import {
  MIN_COLUMN_WIDTH,
  addColumn as tableAddColumn,
  addRow as tableAddRow,
  defaultTableProps,
  normalizeTable,
  parseTableText,
  pasteCells,
  removeColumn as tableRemoveColumn,
  removeRow as tableRemoveRow,
  resizeColumn as tableResizeColumn,
  setCell,
  setColumnTitle,
  tableText,
  toggleHeader,
} from "../packages/client/src/table.js";
import {
  EMOJI_STICKERS,
  STICKERS,
  SVG_STICKERS,
  defaultStickerProps,
  normalizeSticker,
  stickerById,
  stickerPropsFor,
  stickerText,
} from "../packages/client/src/stickers.js";
import { defaultLinkProps, findFreeSpot, linkInfo, linkText, parseLinkAddress } from "../packages/client/src/links.js";

const rectsOverlap = (a, b) =>
  a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

// ------------------------------------------------------------------- mind maps
const nodes = [
  { id: "root", parent: null, order: 0, w: 160, h: 64 },
  { id: "a", parent: "root", order: 0, w: 170, h: 58 },
  { id: "b", parent: "root", order: 1, w: 170, h: 58 },
  { id: "c", parent: "root", order: 2, w: 170, h: 58 },
  { id: "a1", parent: "a", order: 0, w: 150, h: 54 },
  { id: "a2", parent: "a", order: 1, w: 150, h: 54 },
  { id: "b1", parent: "b", order: 0, w: 150, h: 54 },
];
const layout = tidyTree(nodes);
assert.equal(layout.visible.length, nodes.length);
const boxes = Object.entries(layout.positions).map(([id, pos]) => {
  const node = nodes.find((item) => item.id === id);
  return { id, x: pos.x, y: pos.y, w: node.w, h: node.h };
});
for (let i = 0; i < boxes.length; i += 1) {
  for (let j = i + 1; j < boxes.length; j += 1) {
    assert.equal(rectsOverlap(boxes[i], boxes[j]), false, `${boxes[i].id} overlaps ${boxes[j].id}`);
  }
}
for (const node of nodes.filter((item) => item.parent)) {
  const parent = boxes.find((item) => item.id === node.parent);
  const child = boxes.find((item) => item.id === node.id);
  assert.ok(child.x >= parent.x + parent.w, `${node.id} stays right of ${node.parent}`);
}
const withCollapsed = nodes.map((node) => (node.id === "a" ? { ...node, collapsed: true } : node));
const collapsedLayout = tidyTree(withCollapsed);
assert.equal(collapsedLayout.positions.a1, undefined, "collapsed children are not laid out");
assert.equal(collapsedLayout.positions.a2, undefined);
assert.ok(collapsedLayout.positions.a, "the collapsed node itself remains");
const objectsForMind = [
  { id: "root", type: "shape", x: 0, y: 0, w: 160, h: 64, props: { mind: { root: "root", parent: null, order: 0 } } },
  { id: "a", type: "shape", x: 200, y: 0, w: 160, h: 64, props: { mind: { root: "root", parent: "root", order: 0 } } },
  { id: "a1", type: "shape", x: 400, y: 0, w: 160, h: 64, props: { mind: { root: "root", parent: "a", order: 0, collapsed: false } } },
];
assert.equal(isMindNode(objectsForMind[0]), true);
assert.equal(isMindNode({ type: "shape", props: {} }), false);
assert.equal(mindRecords(objectsForMind).length, 3);
objectsForMind[1].props.mind.collapsed = true;
assert.deepEqual([...hiddenMindIds(objectsForMind)], ["a1"]);

let serial = 0;
let store = {
  root: {
    id: "root",
    type: "shape",
    x: 100,
    y: 100,
    w: 160,
    h: 64,
    text: "Topic",
    props: { kind: "rect", color: "yellow", mind: { root: "root", parent: null, order: 0, collapsed: false } },
  },
};
let selected = ["root"];
const api = {
  object: (id) => store[id],
  objectList: () => Object.values(store),
  addObject(input) {
    const object = { ...input, id: input.id ?? `fake_${++serial}` };
    store[object.id] = object;
    return object;
  },
  updateObject(id, patch) {
    store[id] = { ...store[id], ...patch };
    return store[id];
  },
  updateObjects(ids, patcher) {
    for (const id of ids) {
      if (!store[id]) continue;
      const patch = patcher(store[id]);
      const changed = Object.keys(patch).some((key) => !Object.is(store[id][key], patch[key]));
      if (changed) store[id] = { ...store[id], ...patch };
    }
  },
  transact(fn) { return fn(); },
  select(ids) { selected = [...ids]; },
  selection: () => selected,
};
const key = (name, extra = {}) => {
  const event = { key: name, shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...extra };
  return event;
};
const map = createMindMap(api);
let ev = key("Tab");
assert.equal(map.keyDown(ev), true);
assert.equal(ev.defaultPrevented, true);
const childId = selected[0];
assert.ok(childId && childId !== "root");
assert.equal(store[childId].props.mind.parent, "root");
assert.equal(store[childId].props.mind.root, "root");
const firstArrow = Object.values(store).find((item) => item.type === "arrow");
assert.equal(firstArrow.props.from, "root");
assert.equal(firstArrow.props.to, childId);
assert.equal(firstArrow.props.route, "curve");
assert.equal(firstArrow.props.startHead, "none");
assert.equal(firstArrow.props.endHead, "none");
assert.equal(firstArrow.props.head, undefined);
assert.equal(firstArrow.props.color, branchInk(store[childId].props.color));
assert.ok(firstArrow.props.sa && firstArrow.props.sb);
const firstGeometry = mindArrowGeometry(store.root, store[childId], store[childId].props.color);
assert.deepEqual(
  { x: firstArrow.x, y: firstArrow.y, w: firstArrow.w, h: firstArrow.h },
  { x: firstGeometry.x, y: firstGeometry.y, w: firstGeometry.w, h: firstGeometry.h },
  "the arrow box follows the midpoints of the parent and child sides",
);
const legacyArrow = Object.values(store).find((item) => item.type === "arrow");
legacyArrow.props = { from: "root", to: childId, head: "end", color: "#5a67eb" };
map.layout("root");
const normalizedArrow = store[legacyArrow.id];
assert.equal(normalizedArrow.props.route, "curve");
assert.equal(normalizedArrow.props.startHead, "none");
assert.equal(normalizedArrow.props.endHead, "none");
assert.equal(normalizedArrow.props.head, undefined);
assert.equal(normalizedArrow.props.color, branchInk(store[childId].props.color));


ev = key("Enter");
assert.equal(map.keyDown(ev), true);
const siblingId = selected[0];
assert.notEqual(siblingId, childId);
assert.equal(store[siblingId].props.mind.parent, "root");
assert.equal(store[siblingId].props.mind.order, store[childId].props.mind.order + 1, "the new sibling sits right after the selected child");

// Layout leaves no shape overlaps after keyboard building.
const shapes = Object.values(store).filter((item) => item.type === "shape");
for (let i = 0; i < shapes.length; i += 1) {
  for (let j = i + 1; j < shapes.length; j += 1) {
    assert.equal(rectsOverlap(shapes[i], shapes[j]), false, "keyboard-built mind map stays tidy");
  }
}
selected = ["root"];
ev = key("Enter", { shiftKey: true });
assert.equal(map.keyDown(ev), true);
assert.equal(store.root.props.mind.collapsed, true);
assert.equal(hiddenMindIds(Object.values(store)).has(childId), true);
assert.equal(map.keyDown(key("Enter", { shiftKey: true })), true);
assert.equal(store.root.props.mind.collapsed, false);
assert.equal(hiddenMindIds(Object.values(store)).size, 0);
selected = [siblingId];
ev = key("Enter");
assert.equal(map.keyDown(ev), true, "a child of the root can add a sibling");
assert.equal(store[selected[0]].props.mind.parent, "root");
selected = ["root"];
assert.equal(map.keyDown(key("Enter")), false, "the root has no sibling; Enter can edit it");

// ---------------------------------------------------------------------- kanban
const board = defaultKanbanProps();
assert.equal(board.columns.length, 3);
assert.ok(board.columns.every((column) => typeof column.id === "string" && column.id));
assert.ok(board.columns.flatMap((column) => column.cards).every((card) => card.id));
assert.deepEqual(doneCount(board), { done: 1, total: 4 });
const originalColIds = board.columns.map((column) => column.id);
const addedCol = addColumn(board, "Later");
assert.equal(board.columns.length, 3, "operations do not mutate the source props");
assert.equal(addedCol.props.columns.at(-1).title, "Later");
assert.ok(!originalColIds.includes(addedCol.id));
let next = addedCol.props;
const addedCard = addCard(next, addedCol.id, "Ship the update");
assert.ok(addedCard.id);
next = renameColumn(next, addedCol.id, "Shipped");
assert.equal(next.columns.find((column) => column.id === addedCol.id).title, "Shipped");
next = cycleColumnColor(next, addedCol.id);
assert.notEqual(next.columns.find((column) => column.id === addedCol.id).color, addedCol.props.columns.at(-1).color);
const sourceCard = next.columns[1].cards[0];
const targetBefore = next.columns[0].cards.length;
next = moveCard(next, sourceCard.id, next.columns[0].id, targetBefore);
const found = locateCard(next, sourceCard.id);
assert.equal(found.column.id, next.columns[0].id);
assert.equal(next.columns[1].cards.some((card) => card.id === sourceCard.id), false);
assert.equal(next.columns[0].cards.at(-1).id, sourceCard.id);
next = setCardText(next, sourceCard.id, "Updated text");
assert.equal(locateCard(next, sourceCard.id).card.text, "Updated text");
next = toggleCardDone(next, sourceCard.id, true);
assert.equal(locateCard(next, sourceCard.id).card.done, true);
next = cycleCardColor(next, sourceCard.id);
assert.ok(next.columns.some((column) => column.cards.some((card) => card.id === sourceCard.id)));
const beforeOrder = next.columns.map((column) => column.id);
const movedId = beforeOrder[2];
next = moveColumn(next, movedId, 0);
assert.equal(next.columns[0].id, movedId);
assert.deepEqual(next.columns.map((column) => column.id).filter((id) => id !== movedId), beforeOrder.filter((id) => id !== movedId));
const copy = normalizeKanban(next);
assert.deepEqual(copy.columns.map((column) => column.id), next.columns.map((column) => column.id), "ids stay stable through normalisation");
assert.ok(kanbanText(next).includes("Updated text"));
assert.ok(kanbanText(next).includes("[x]"));
next = removeCard(next, sourceCard.id);
assert.equal(locateCard(next, sourceCard.id), null);
next = removeColumn(next, addedCol.id);
assert.equal(next.columns.some((column) => column.id === addedCol.id), false);

// Touch-friendly move: shift a card between adjacent columns by stable id.
const shiftStart = defaultKanbanProps();
const shiftId = shiftStart.columns[0].cards[0].id;
const shifted = shiftCardColumn(shiftStart, shiftId, 1);
assert.ok(shifted, "a card in the first column can move right");
assert.equal(locateCard(shifted, shiftId).column.id, shiftStart.columns[1].id);
assert.equal(shifted.columns[0].cards.some((card) => card.id === shiftId), false);
assert.equal(shifted.columns[1].cards.at(-1).id, shiftId, "the card lands at the end of the next column");
const shiftedBack = shiftCardColumn(shifted, shiftId, -1);
assert.equal(locateCard(shiftedBack, shiftId).column.id, shiftStart.columns[0].id, "moving left returns it to the previous column");
const edgeBoard = defaultKanbanProps();
const edgeId = edgeBoard.columns[0].cards[0].id;
assert.equal(shiftCardColumn(edgeBoard, edgeId, -1), null, "cannot move left past the first column");
const lastBoard = defaultKanbanProps();
const lastCol = lastBoard.columns[lastBoard.columns.length - 1];
assert.equal(shiftCardColumn(lastBoard, lastCol.cards[0].id, 1), null, "cannot move right past the last column");
assert.equal(shiftCardColumn(defaultKanbanProps(), "missing-card", 1), null, "an unknown card does not move");

// ----------------------------------------------------------------------- table
let table = defaultTableProps();
assert.equal(table.header, true);
assert.equal(table.columns.length, 3);
assert.equal(table.rows.length, 3);
const colIds = table.columns.map((column) => column.id);
const rowIds = table.rows.map((row) => row.id);
assert.ok(colIds.every(Boolean));
assert.ok(rowIds.every(Boolean));
let addedRow = tableAddRow(table, rowIds[0]);
assert.equal(addedRow.props.rows[1].id, addedRow.id);
assert.equal(addedRow.props.rows.length, 4);
table = addedRow.props;
table = setCell(table, addedRow.id, colIds[0], "Newton");
table = setColumnTitle(table, colIds[0], "Scientist");
assert.ok(tableText(table).includes("Scientist"));
assert.ok(tableText(table).includes("Newton"));
const addedTableCol = tableAddColumn(table, colIds[0], "Year");
assert.equal(addedTableCol.props.columns[1].id, addedTableCol.id);
table = addedTableCol.props;
assert.ok(table.rows.every((row) => row.cells[addedTableCol.id] === ""));
table = setCell(table, addedRow.id, addedTableCol.id, "1687");
table = tableResizeColumn(table, addedTableCol.id, 20);
assert.equal(table.columns.find((column) => column.id === addedTableCol.id).width, MIN_COLUMN_WIDTH);
table = tableResizeColumn(table, addedTableCol.id, 220);
assert.equal(table.columns.find((column) => column.id === addedTableCol.id).width, 220);
assert.equal(table.rows.find((row) => row.id === addedRow.id).cells[colIds[0]], "Newton", "other cells survive column changes");
const headerOff = toggleHeader(table);
assert.equal(headerOff.header, false);
table = toggleHeader(headerOff);
assert.equal(table.header, true);
table = tableRemoveRow(table, addedRow.id);
assert.equal(table.rows.some((row) => row.id === addedRow.id), false);
table = tableRemoveColumn(table, addedTableCol.id);
assert.ok(table.rows.every((row) => !(addedTableCol.id in row.cells)));
assert.deepEqual(normalizeTable(table).columns.map((column) => column.id), table.columns.map((column) => column.id));

assert.deepEqual(parseTableText("Name\tScore\nAda\t10\nGrace\t9"), [
  ["Name", "Score"],
  ["Ada", "10"],
  ["Grace", "9"],
]);
assert.deepEqual(parseTableText('Name,Note\nAda,"Likes math, code"'), [
  ["Name", "Note"],
  ["Ada", "Likes math, code"],
]);
assert.deepEqual(parseTableText("one cell"), [["one cell"]]);
let pasted = pasteCells(defaultTableProps(), parseTableText("A\tB\tC\n1\t2\t3\n4\t5\t6"), -1, 0);
assert.equal(pasted.rows[0].cells[pasted.columns[0].id], "1");
assert.equal(pasted.rows[1].cells[pasted.columns[2].id], "6");
assert.equal(pasted.columns[2].title, "C", "header titles update when pasting into the header row");
let pastedHeader = pasteCells(defaultTableProps(), parseTableText("Head one\tHead two\nAlpha\tBeta"), -1, 0);
assert.equal(pastedHeader.columns[0].title, "Head one");
assert.equal(pastedHeader.columns[1].title, "Head two");
assert.equal(pastedHeader.rows[0].cells[pastedHeader.columns[0].id], "Alpha");
let grown = pasteCells(defaultTableProps(), parseTableText("x\ty\tz\tw\n1\t2\t3\t4"), 2, 1);
assert.ok(grown.columns.length >= 5, "pasting grows columns as needed");
assert.ok(grown.rows.length >= 4, "pasting grows rows as needed");

// -------------------------------------------------------------------- stickers
assert.ok(EMOJI_STICKERS.length >= 8);
assert.ok(SVG_STICKERS.length >= 6);
assert.equal(STICKERS.length, EMOJI_STICKERS.length + SVG_STICKERS.length);
for (const sticker of SVG_STICKERS) {
  assert.match(sticker.markup, /^<svg /);
  assert.ok(!/https?:\/\//i.test(sticker.markup), "stickers use inline markup only");
  assert.ok(!/<img|href=/i.test(sticker.markup));
  assert.equal(stickerById(sticker.id), sticker);
}
for (const sticker of EMOJI_STICKERS) {
  assert.ok(sticker.value && sticker.label);
  assert.equal(stickerById(sticker.id), sticker);
}
const stickerDefault = defaultStickerProps();
assert.equal(normalizeSticker(stickerDefault).kind, "emoji");
assert.ok(stickerText(stickerDefault).includes(stickerDefault.label));
const svgProps = stickerPropsFor(SVG_STICKERS[0]);
assert.equal(svgProps.kind, "svg");
assert.equal(stickerText(svgProps), SVG_STICKERS[0].label);
assert.equal(normalizeSticker({ kind: "svg", id: "missing" }).id, SVG_STICKERS[0].id);

// ---------------------------------------------------------------- link cards
const info = linkInfo("https://www.example.com/docs/getting-started?ref=1");
assert.equal(info.host, "example.com");
assert.equal(info.letter, "E");
assert.equal(info.url, "https://www.example.com/docs/getting-started?ref=1");
assert.ok(info.title.includes("example.com"));
assert.ok(/getting started/i.test(info.title));
assert.ok(["blue", "green", "yellow", "pink", "purple"].includes(info.color));
assert.equal(parseLinkAddress("example.org/notes").hostname, "example.org");
assert.equal(parseLinkAddress("javascript:alert(1)"), null);
assert.equal(parseLinkAddress("mailto:someone@example.com"), null);
assert.equal(linkInfo("not a url"), null);
assert.equal(defaultLinkProps().url, "");
assert.ok(linkText(info).includes("example.com"));
assert.ok(linkText(defaultLinkProps()) === "Link");


// ------------------------------------------------------------ free placement
// A target in empty space is kept exactly as it is.
assert.deepEqual(findFreeSpot({ x: 40, y: 70, w: 100, h: 60 }, []), { x: 40, y: 70, w: 100, h: 60 });
const distant = [{ x: 1000, y: 1000, w: 100, h: 100 }];
assert.deepEqual(findFreeSpot({ x: 40, y: 70, w: 100, h: 60 }, distant, 64), { x: 40, y: 70, w: 100, h: 60 });

const clearsWithGap = (rect, obstacles, gap) =>
  obstacles.every((o) => !(rect.x < o.x + o.w + gap && rect.x + rect.w > o.x - gap && rect.y < o.y + o.h + gap && rect.y + rect.h > o.y - gap));

const single = [{ x: 0, y: 0, w: 200, h: 100 }];
const centred = findFreeSpot({ x: 50, y: 25, w: 100, h: 50 }, single, 64);
assert.deepEqual(centred, { x: 50, y: 164, w: 100, h: 50 }, "the nearest side below wins ties");
assert.equal(clearsWithGap(centred, single, 64), true);
// A narrow obstacle lets the search move right with an exact 64 px gap.
const narrow = [{ x: 0, y: -400, w: 80, h: 900 }];
const right = findFreeSpot({ x: 0, y: 0, w: 100, h: 100 }, narrow, 64);
assert.equal(right.x, 80 + 64);
assert.equal(right.y, 0);
assert.equal(clearsWithGap(right, narrow, 64), true);
// A cluster with sub-gap spacing is cleared as one occupied band.
const cluster = [
  { x: 0, y: -400, w: 100, h: 900 },
  { x: 140, y: -400, w: 100, h: 900 },
  { x: 280, y: -400, w: 100, h: 900 },
];
const clusterSpot = findFreeSpot({ x: 20, y: 0, w: 100, h: 100 }, cluster, 64);
assert.equal(clearsWithGap(clusterSpot, cluster, 64), true);
assert.ok(clusterSpot.x <= 20 || clusterSpot.x >= 280 + 100 + 64 || clusterSpot.y <= -400 - 100 - 64 || clusterSpot.y >= 500 + 64);

// Five thousand objects still answer quickly.
const many = [];
for (let row = 0; row < 50; row += 1) {
  for (let col = 0; col < 100; col += 1) many.push({ x: col * 180, y: row * 120, w: 160, h: 100 });
}
const manyStart = performance.now();
const manySpot = findFreeSpot({ x: 4500, y: 2400, w: 400, h: 300 }, many, 64);
const manyMs = performance.now() - manyStart;
assert.equal(clearsWithGap(manySpot, many, 64), true);
assert.ok(manyMs < 60, `free-space search is fast with 5000 objects (${manyMs.toFixed(1)} ms)`);

// ---------------------------------------------------------------- integration
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const html = read("packages/client/index.html");
assert.match(html, /styles\/library\.css/);
const ui = read("packages/client/src/ui.js");
assert.match(ui, /import \{ handleLibraryKeys \} from "\.\/library\.js"/);
const keysFn = ui.slice(ui.indexOf("function mountKeys()"), ui.indexOf("document.addEventListener(\"keyup\""));
assert.ok(keysFn.indexOf("handleLibraryKeys(event)") < keysFn.indexOf("dialog[open]"), "library keys run at the top, before shared shortcuts");
const toolKeys = ui.slice(ui.indexOf("const TOOL_KEYS"), ui.indexOf("let clipboard"));
assert.ok(!/^\s*i:/m.test(toolKeys), "shortcut I is free of tool bindings");
const objectsSource = read("packages/client/src/objects.js");
assert.match(objectsSource, /export function registerCardType/);
assert.ok(objectsSource.includes("cardTypes.get(obj.type)"));
const librarySource = read("packages/client/src/library.js");
assert.ok(!/template/i.test(librarySource), "the template gallery is gone");
assert.ok(librarySource.includes("export async function newBoard"), "New board makes a board in one click");
assert.ok(!librarySource.includes("fetch("), "library content never fetches remote pages");

// Ensure the guarded keyboard hook is called before the shared handler does anything.
{
  const source = ui.slice(ui.indexOf("function mountKeys()"), ui.indexOf("export { createObjectAt"));
  const calls = [];
  let keydown = null;
  const context = vm.createContext({
    document: {
      addEventListener(type, handler) { if (type === "keydown") keydown = handler; },
      querySelector() { throw new Error("shared handler should not run"); },
    },
    window: { addEventListener() {} },
    handleLibraryKeys(event) { calls.push(event.key); return true; },
  });
  vm.runInContext(source.replace(/^export /gm, ""), context);
  vm.runInContext("mountKeys()", context);
  keydown({ key: "i" });
  assert.deepEqual(calls, ["i"], "the guard short-circuits the shared key handler");
}

console.log("Library tests passed: tidy mind-map layout and keyboard building, kanban and table data operations, stickers, link parsing, one-click new boards and integration hooks.");
