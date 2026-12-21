// Pure arrangement and grouping logic. Arrange functions take plain rectangles
// ({id, x, y, w, h}) and return a Map of id -> the fields that change, so the
// caller can apply the whole thing as one undoable edit.
import { bounds } from "./geometry.js";

export const ALIGNMENTS = ["left", "center", "right", "top", "middle", "bottom"];

export function align(items, mode) {
  const out = new Map();
  const box = bounds(items);
  if (!box || items.length < 2) return out;
  for (const o of items) {
    let x = o.x;
    let y = o.y;
    if (mode === "left") x = box.x;
    else if (mode === "center") x = box.x + (box.w - o.w) / 2;
    else if (mode === "right") x = box.x + box.w - o.w;
    else if (mode === "top") y = box.y;
    else if (mode === "middle") y = box.y + (box.h - o.h) / 2;
    else if (mode === "bottom") y = box.y + box.h - o.h;
    x = Math.round(x);
    y = Math.round(y);
    if (x !== o.x || y !== o.y) out.set(o.id, { x, y });
  }
  return out;
}

/** Equal gaps between three or more items; the two outermost stay put. */
export function distribute(items, axis) {
  const out = new Map();
  if (items.length < 3) return out;
  const a = axis === "x" ? "x" : "y";
  const s = axis === "x" ? "w" : "h";
  const sorted = [...items].sort((p, q) => p[a] + p[s] / 2 - (q[a] + q[s] / 2));
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  const span = last[a] + last[s] - first[a];
  const total = sorted.reduce((sum, o) => sum + o[s], 0);
  const gap = (span - total) / (sorted.length - 1);
  let cursor = first[a];
  for (const o of sorted) {
    const next = Math.round(cursor);
    if (next !== o[a]) out.set(o.id, { [a]: next });
    cursor += o[s] + gap;
  }
  return out;
}

const median = (values) => {
  const sorted = [...values].sort((p, q) => p - q);
  return sorted[Math.floor(sorted.length / 2)];
};

/** The reading order of scattered items: top to bottom in rows, left to right within a row. */
export function readingOrder(items) {
  if (!items.length) return [];
  const tolerance = median(items.map((o) => o.h)) * 0.6;
  const sorted = [...items].sort((p, q) => p.y + p.h / 2 - (q.y + q.h / 2));
  const rows = [];
  let row = [sorted[0]];
  let anchor = sorted[0].y + sorted[0].h / 2;
  for (const o of sorted.slice(1)) {
    if (o.y + o.h / 2 - anchor > tolerance) {
      rows.push(row);
      row = [o];
      anchor = o.y + o.h / 2;
    } else row.push(o);
  }
  rows.push(row);
  return rows.map((r) => r.sort((p, q) => p.x - q.x));
}

/** Lay the items out in a neat grid in their reading order, from the top-left of their bounds. */
export function tidy(items, { gap = null } = {}) {
  const out = new Map();
  const n = items.length;
  const box = bounds(items);
  if (n < 2) return out;
  const rows = readingOrder(items);
  const order = rows.flat();
  const aspect = box.w / Math.max(1, box.h);
  const widest = Math.max(...rows.map((r) => r.length));
  const columns = Math.min(n, Math.max(1, Math.max(widest, Math.round(Math.sqrt(n * aspect)))));
  const space = gap ?? Math.min(40, Math.max(12, Math.round(median(items.map((o) => o.w)) * 0.1)));
  const widths = Array(columns).fill(0);
  const heights = Array(Math.ceil(n / columns)).fill(0);
  order.forEach((o, i) => {
    widths[i % columns] = Math.max(widths[i % columns], o.w);
    heights[Math.floor(i / columns)] = Math.max(heights[Math.floor(i / columns)], o.h);
  });
  const xs = [];
  let cursor = box.x;
  for (const w of widths) {
    xs.push(cursor);
    cursor += w + space;
  }
  const ys = [];
  cursor = box.y;
  for (const h of heights) {
    ys.push(cursor);
    cursor += h + space;
  }
  order.forEach((o, i) => {
    const x = Math.round(xs[i % columns]);
    const y = Math.round(ys[Math.floor(i / columns)]);
    if (x !== o.x || y !== o.y) out.set(o.id, { x, y });
  });
  return out;
}

/** Make every item as wide and/or tall as the largest one. */
export function matchSize(items, mode = "both") {
  const out = new Map();
  if (items.length < 2) return out;
  const w = Math.max(...items.map((o) => o.w));
  const h = Math.max(...items.map((o) => o.h));
  for (const o of items) {
    const patch = {};
    if (mode !== "height" && o.w !== w) patch.w = w;
    if (mode !== "width" && o.h !== h) patch.h = h;
    if (Object.keys(patch).length) out.set(o.id, patch);
  }
  return out;
}

// ------------------------------------------------------------------- groups

export const groupOf = (item) => item?.props?.group ?? item?.group ?? null;

/** group id -> { objectIds, strokeIds } for every group that still has two or more members. */
export function groupIndex(objects, strokes = []) {
  const index = new Map();
  const entry = (gid) => {
    let e = index.get(gid);
    if (!e) index.set(gid, (e = { objectIds: [], strokeIds: [] }));
    return e;
  };
  for (const o of objects) {
    const gid = o?.props?.group;
    if (gid) entry(gid).objectIds.push(o.id);
  }
  for (const s of strokes) if (s?.group) entry(s.group).strokeIds.push(s.id);
  // A group of one is just a card: forget it, so deleting members dissolves it.
  for (const [gid, e] of index) if (e.objectIds.length + e.strokeIds.length < 2) index.delete(gid);
  return index;
}

/**
 * Add every member of every group that one of the picked ids belongs to.
 * `entered` is the group the person has opened with a double-click: its
 * members can be picked one at a time.
 */
export function closeOverGroups(picked, objectsById, strokesById, entered = null) {
  const index = groupIndex(Object.values(objectsById), Object.values(strokesById));
  const objectIds = new Set(picked.objectIds ?? []);
  const strokeIds = new Set(picked.strokeIds ?? []);
  if (!index.size) return { objectIds, strokeIds, groups: new Set() };
  const groups = new Set();
  for (const id of objectIds) {
    const gid = objectsById[id]?.props?.group;
    if (gid && gid !== entered && index.has(gid)) groups.add(gid);
  }
  for (const id of strokeIds) {
    const gid = strokesById[id]?.group;
    if (gid && gid !== entered && index.has(gid)) groups.add(gid);
  }
  for (const gid of groups) {
    for (const id of index.get(gid).objectIds) objectIds.add(id);
    for (const id of index.get(gid).strokeIds) strokeIds.add(id);
  }
  return { objectIds, strokeIds, groups };
}

/**
 * New group ids for copies: members copied together stay grouped with each
 * other, and are never grouped with the originals. A group with only one
 * member in the copy is dropped.
 */
export function regroupCopies(copies, makeId) {
  const count = new Map();
  for (const c of copies) {
    const gid = c.props?.group;
    if (gid) count.set(gid, (count.get(gid) ?? 0) + 1);
  }
  const renamed = new Map();
  for (const [gid, n] of count) if (n > 1) renamed.set(gid, makeId());
  for (const c of copies) {
    const gid = c.props?.group;
    if (!gid) continue;
    const props = { ...c.props };
    if (renamed.has(gid)) props.group = renamed.get(gid);
    else delete props.group;
    c.props = props;
  }
  return copies;
}
