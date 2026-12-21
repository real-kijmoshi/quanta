// Pure geometry for direct manipulation: rectangles, a spatial index, snapping,
// equal-spacing hints and where a new neighbour card goes. Nothing here touches
// the DOM or the document, so it can be tested on its own and runs fast enough
// to be called on every pointer frame.

/** Distances closer than this (in world pixels) count as "lined up". */
export const EPS = 0.5;

export const rectR = (r) => r.x + r.w;
export const rectB = (r) => r.y + r.h;
export const center = (r) => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });

/** Smallest rectangle around the items, or null for none. */
export function bounds(items) {
  let x = Infinity;
  let y = Infinity;
  let r = -Infinity;
  let b = -Infinity;
  let any = false;
  for (const o of items) {
    any = true;
    if (o.x < x) x = o.x;
    if (o.y < y) y = o.y;
    if (o.x + o.w > r) r = o.x + o.w;
    if (o.y + o.h > b) b = o.y + o.h;
  }
  return any ? { x, y, w: r - x, h: b - y } : null;
}

export const grow = (r, m) => ({ x: r.x - m, y: r.y - m, w: r.w + m * 2, h: r.h + m * 2 });

export const intersects = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

// ------------------------------------------------------------ spatial index

/** A uniform grid of buckets. Query cost depends on the area asked for, not on
 *  how many cards the board holds. */
export class SpatialIndex {
  constructor(cell = 400) {
    this.cell = cell;
    this.buckets = new Map();
    this.rects = new Map();
    this.large = new Set(); // huge rectangles are scanned directly
  }

  key(cx, cy) {
    return (cx + 32768) * 65536 + (cy + 32768);
  }

  add(id, rect) {
    this.rects.set(id, rect);
    const c = this.cell;
    const x0 = Math.floor(rect.x / c);
    const x1 = Math.floor((rect.x + rect.w) / c);
    const y0 = Math.floor(rect.y / c);
    const y1 = Math.floor((rect.y + rect.h) / c);
    if ((x1 - x0 + 1) * (y1 - y0 + 1) > 64) {
      this.large.add(id);
      return;
    }
    for (let cx = x0; cx <= x1; cx++) {
      for (let cy = y0; cy <= y1; cy++) {
        const k = this.key(cx, cy);
        let list = this.buckets.get(k);
        if (!list) this.buckets.set(k, (list = []));
        list.push(id);
      }
    }
  }

  /** Ids of rectangles that overlap `area`. */
  query(area) {
    const c = this.cell;
    const found = new Set();
    const x0 = Math.floor(area.x / c);
    const x1 = Math.floor((area.x + area.w) / c);
    const y0 = Math.floor(area.y / c);
    const y1 = Math.floor((area.y + area.h) / c);
    if ((x1 - x0 + 1) * (y1 - y0 + 1) > 4096) {
      // Zoomed far out: scanning everything is cheaper than visiting every bucket.
      for (const [id, rect] of this.rects) if (intersects(rect, area)) found.add(id);
      return [...found];
    }
    for (let cx = x0; cx <= x1; cx++) {
      for (let cy = y0; cy <= y1; cy++) {
        const list = this.buckets.get(this.key(cx, cy));
        if (!list) continue;
        for (const id of list) if (!found.has(id) && intersects(this.rects.get(id), area)) found.add(id);
      }
    }
    for (const id of this.large) if (intersects(this.rects.get(id), area)) found.add(id);
    return [...found];
  }
}

// ----------------------------------------------------------------- snapping

const lo = (axis) => (axis === "x" ? "x" : "y");
const size = (axis) => (axis === "x" ? "w" : "h");
const edges = (r, axis) => [r[lo(axis)], r[lo(axis)] + r[size(axis)] / 2, r[lo(axis)] + r[size(axis)]];
// Which edge of the moving box may meet which edge of a neighbour: sides with
// sides, centres with centres. Centre-to-side snaps are mostly accidents.
const PAIRS = [[0, 0], [0, 2], [2, 0], [2, 2], [1, 1]];

function bestEdge(box, candidates, axis, threshold, only = null) {
  const mine = edges(box, axis);
  let best = null;
  for (const c of candidates) {
    const theirs = edges(c, axis);
    for (const [i, j] of PAIRS) {
      if (only && !only.includes(i)) continue;
      const d = theirs[j] - mine[i];
      const a = Math.abs(d);
      if (a <= threshold && (!best || a < Math.abs(best.d) - 1e-9)) best = { d };
    }
  }
  return best;
}

/** Lines to draw where the box lines up with a neighbour on `axis`. A guide on
 *  axis "x" is a vertical line at x = `at` from `from` to `to`. */
export function alignedGuides(box, candidates, axis, only = null) {
  const mine = edges(box, axis);
  const other = axis === "x" ? "y" : "x";
  const otherSize = size(other);
  const found = new Map();
  for (const c of candidates) {
    const theirs = edges(c, axis);
    for (const [i, j] of PAIRS) {
      if (only && !only.includes(i)) continue;
      if (Math.abs(theirs[j] - mine[i]) >= EPS) continue;
      const at = Math.round(theirs[j] * 2) / 2;
      const from = Math.min(box[other], c[other]);
      const to = Math.max(box[other] + box[otherSize], c[other] + c[otherSize]);
      const g = found.get(at);
      if (g) {
        g.from = Math.min(g.from, from);
        g.to = Math.max(g.to, to);
      } else found.set(at, { axis, at, from, to });
    }
  }
  return [...found.values()];
}

const overlapOn = (a0, a1, b0, b1) => Math.min(a1, b1) - Math.max(a0, b0) > 0;

/** Ways the box could sit so two gaps are equal, with how far it must move. */
export function spacingOptions(box, candidates, axis) {
  const a = lo(axis);
  const s = size(axis);
  const o = axis === "x" ? "y" : "x";
  const os = size(o);
  const row = candidates.filter((c) => overlapOn(c[o], c[o] + c[os], box[o], box[o] + box[os]));
  const before = row.filter((c) => c[a] + c[s] <= box[a]).sort((p, q) => q[a] + q[s] - (p[a] + p[s]));
  const after = row.filter((c) => c[a] >= box[a] + box[s]).sort((p, q) => p[a] - q[a]);
  const out = [];
  const L1 = before[0];
  const R1 = after[0];
  if (L1 && R1) {
    const gapL = box[a] - (L1[a] + L1[s]);
    const gapR = R1[a] - (box[a] + box[s]);
    const d = (gapR - gapL) / 2;
    if (gapL + d >= 1) out.push({ kind: "between", d, L1, R1 });
  }
  if (L1) {
    const L2 = before.find((c) => c !== L1 && c[a] + c[s] <= L1[a]);
    if (L2) {
      const g = L1[a] - (L2[a] + L2[s]);
      if (g >= 1) out.push({ kind: "left", d: L1[a] + L1[s] + g - box[a], L1, L2 });
    }
  }
  if (R1) {
    const R2 = after.find((c) => c !== R1 && c[a] >= R1[a] + R1[s]);
    if (R2) {
      const g = R2[a] - (R1[a] + R1[s]);
      if (g >= 1) out.push({ kind: "right", d: R1[a] - g - (box[a] + box[s]), R1, R2 });
    }
  }
  return out;
}

/** Gap segments [from, to] along the axis for an option, given the final box. */
function optionSpans(option, box, axis) {
  const a = lo(axis);
  const s = size(axis);
  const { L1, L2, R1, R2 } = option;
  if (option.kind === "between") return [[L1[a] + L1[s], box[a]], [box[a] + box[s], R1[a]]];
  if (option.kind === "left") return [[L2[a] + L2[s], L1[a]], [L1[a] + L1[s], box[a]]];
  return [[box[a] + box[s], R1[a]], [R1[a] + R1[s], R2[a]]];
}

/** Equal-gap hints for a box that is already in place on `axis`. */
export function spacingHints(box, candidates, axis) {
  const hints = [];
  const o = axis === "x" ? "y" : "x";
  for (const option of spacingOptions(box, candidates, axis)) {
    if (Math.abs(option.d) > EPS) continue;
    const involved = [option.L1, option.L2, option.R1, option.R2].filter(Boolean);
    const lowEdge = Math.max(box[o], ...involved.map((c) => c[o]));
    const highEdge = Math.min(box[o] + box[size(o)], ...involved.map((c) => c[o] + c[size(o)]));
    const at = lowEdge < highEdge ? (lowEdge + highEdge) / 2 : box[o] + box[size(o)] / 2;
    const spans = optionSpans(option, box, axis);
    hints.push({ axis, at, spans, gap: Math.round(spans[0][1] - spans[0][0]) });
  }
  return hints;
}

function bestSpacing(box, candidates, axis, threshold) {
  let best = null;
  for (const option of spacingOptions(box, candidates, axis)) {
    const a = Math.abs(option.d);
    if (a <= threshold && (!best || a < Math.abs(best.d))) best = option;
  }
  return best;
}

/**
 * Snap a box being moved. `box` is where it would be unsnapped; `threshold` is in
 * world pixels (screen distance divided by zoom).
 * Returns the correction (dx, dy), the snapped box, guide lines, and equal-gap hints.
 */
export function snapMove(box, candidates, threshold) {
  const ex = bestEdge(box, candidates, "x", threshold);
  const ey = bestEdge(box, candidates, "y", threshold);
  const sx = bestSpacing({ ...box, y: box.y + (ey?.d ?? 0) }, candidates, "x", threshold);
  const sy = bestSpacing({ ...box, x: box.x + (ex?.d ?? 0) }, candidates, "y", threshold);
  // Lined-up edges win a tie; equal spacing fills in where nothing lines up.
  const dx = ex && (!sx || Math.abs(ex.d) <= Math.abs(sx.d)) ? ex.d : sx ? sx.d : 0;
  const dy = ey && (!sy || Math.abs(ey.d) <= Math.abs(sy.d)) ? ey.d : sy ? sy.d : 0;
  const snapped = { ...box, x: box.x + dx, y: box.y + dy };
  return {
    dx,
    dy,
    box: snapped,
    guides: [...alignedGuides(snapped, candidates, "x"), ...alignedGuides(snapped, candidates, "y")],
    gaps: [...spacingHints(snapped, candidates, "x"), ...spacingHints(snapped, candidates, "y")],
  };
}

/** Snap the edges a resize handle is dragging. Returns the new box and guides. */
export function snapResize(box, handle, candidates, threshold) {
  let { x, y, w, h } = box;
  const guides = [];
  const horizontal = (side) => handle.includes(side);
  if (horizontal("e") || horizontal("w")) {
    const index = horizontal("e") ? 2 : 0;
    const hit = bestEdge(box, candidates, "x", threshold, [index]);
    if (hit) {
      if (index === 2) w += hit.d;
      else {
        x += hit.d;
        w -= hit.d;
      }
    }
  }
  if (horizontal("s") || horizontal("n")) {
    const index = horizontal("s") ? 2 : 0;
    const hit = bestEdge(box, candidates, "y", threshold, [index]);
    if (hit) {
      if (index === 2) h += hit.d;
      else {
        y += hit.d;
        h -= hit.d;
      }
    }
  }
  const result = { x, y, w, h };
  if (horizontal("e") || horizontal("w")) guides.push(...alignedGuides(result, candidates, "x", [horizontal("e") ? 2 : 0]));
  if (horizontal("s") || horizontal("n")) guides.push(...alignedGuides(result, candidates, "y", [horizontal("s") ? 2 : 0]));
  return { box: result, guides };
}

/** Snap a single point (a corner being drawn, or a connector end). */
export function snapPoint(point, candidates, threshold) {
  const box = { x: point.x, y: point.y, w: 0, h: 0 };
  const hx = bestEdge(box, candidates, "x", threshold);
  const hy = bestEdge(box, candidates, "y", threshold);
  const snapped = { x: point.x + (hx?.d ?? 0), y: point.y + (hy?.d ?? 0), w: 0, h: 0 };
  return {
    x: snapped.x,
    y: snapped.y,
    guides: [...alignedGuides(snapped, candidates, "x", [0]), ...alignedGuides(snapped, candidates, "y", [0])],
  };
}

export const snapToGrid = (value, step) => Math.round(value / step) * step;

/** The spacing of the dots, squares or lines behind the board. */
export function gridStep(background) {
  return { dots: 28, grid: 24, graph: 20, lines: 32 }[background] ?? 24;
}

// ---------------------------------------------------------------- placement

const DIRECTIONS = {
  right: [1, 0],
  left: [-1, 0],
  down: [0, 1],
  up: [0, -1],
};
export const isDirection = (value) => value in DIRECTIONS;

/**
 * Where to put a new card of the same size beside `source`. If that spot is
 * taken, fans out sideways to the nearest free one.
 */
export function placeNeighbor(source, direction, obstacles, { gap = 56, size: want = null } = {}) {
  const [dx, dy] = DIRECTIONS[direction];
  const w = want?.w ?? source.w;
  const h = want?.h ?? source.h;
  const base =
    dx > 0 ? { x: source.x + source.w + gap, y: source.y + (source.h - h) / 2 }
    : dx < 0 ? { x: source.x - gap - w, y: source.y + (source.h - h) / 2 }
    : dy > 0 ? { x: source.x + (source.w - w) / 2, y: source.y + source.h + gap }
    : { x: source.x + (source.w - w) / 2, y: source.y - gap - h };
  const step = (dx ? h : w) + gap / 2;
  const free = (p) => !obstacles.some((o) => intersects({ x: p.x, y: p.y, w, h }, grow(o, 8)));
  for (let i = 0; i < 16; i++) {
    const k = i === 0 ? 0 : (i % 2 ? 1 : -1) * Math.ceil(i / 2);
    const p = dx ? { x: base.x, y: base.y + k * step } : { x: base.x + k * step, y: base.y };
    if (free(p)) return { x: Math.round(p.x), y: Math.round(p.y) };
  }
  return { x: Math.round(base.x), y: Math.round(base.y) };
}
