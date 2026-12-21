// Pure connector geometry: where a connector leaves a card, and the straight,
// curved or elbow path between two points. Works in board coordinates and knows
// nothing about the document, so it is cheap to test.
import { center } from "./geometry.js";
import { safeColor, safeNumber } from "./safe.js";

export const ROUTES = ["straight", "curve", "elbow"];
export const HEADS = ["none", "arrow", "dot"];

const VECTORS = { r: [1, 0], l: [-1, 0], b: [0, 1], t: [0, -1] };
export const opposite = (side) => ({ r: "l", l: "r", t: "b", b: "t" })[side];
const horizontal = (side) => side === "l" || side === "r";
const unit = (dx, dy) => {
  const length = Math.hypot(dx, dy);
  return length ? [dx / length, dy / length] : [0, 0];
};

/** Start and end heads, reading both the new fields and the old `head`. */
export function headsOf(props = {}) {
  if (props.startHead || props.endHead) return { start: props.startHead ?? "none", end: props.endHead ?? "none" };
  const legacy = props.head ?? "end";
  return { start: legacy === "both" ? "arrow" : "none", end: legacy === "none" ? "none" : "arrow" };
}

// ------------------------------------------------------------------ anchors

/** The middle of one side of a card, a little outside it. */
export function sidePoint(rect, side, gap = 6) {
  if (side === "r") return { x: rect.x + rect.w + gap, y: rect.y + rect.h / 2 };
  if (side === "l") return { x: rect.x - gap, y: rect.y + rect.h / 2 };
  if (side === "b") return { x: rect.x + rect.w / 2, y: rect.y + rect.h + gap };
  return { x: rect.x + rect.w / 2, y: rect.y - gap };
}

/** Which side of a card faces a point. */
export function sideToward(rect, point) {
  const c = center(rect);
  const dx = point.x - c.x;
  const dy = point.y - c.y;
  if (Math.abs(dx) / (rect.w / 2 || 1) >= Math.abs(dy) / (rect.h / 2 || 1)) return dx >= 0 ? "r" : "l";
  return dy >= 0 ? "b" : "t";
}

/** The two facing sides for a connector between two cards. */
export function pickSides(from, to) {
  const a = center(from);
  const b = center(to);
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const nx = Math.abs(dx) / ((from.w + to.w) / 2 || 1);
  const ny = Math.abs(dy) / ((from.h + to.h) / 2 || 1);
  if (nx >= ny) return dx >= 0 ? ["r", "l"] : ["l", "r"];
  return dy >= 0 ? ["b", "t"] : ["t", "b"];
}

/** Mind-map branches always leave sideways, also to a node far above or below its parent. */
export function branchSides(from, to) {
  return center(to).x >= center(from).x ? ["r", "l"] : ["l", "r"];
}

/** Where the line from a card's centre towards `toward` leaves the card (or its ellipse/diamond outline). */
export function rayEdgePoint(rect, toward, gap = 6, kind = "rect") {
  const c = center(rect);
  const dx = toward.x - c.x;
  const dy = toward.y - c.y;
  if (!dx && !dy) return c;
  const a = rect.w / 2 + gap;
  const b = rect.h / 2 + gap;
  let s;
  if (kind === "ellipse") s = 1 / Math.sqrt((dx / a) ** 2 + (dy / b) ** 2);
  else if (kind === "diamond") s = 1 / (Math.abs(dx) / a + Math.abs(dy) / b);
  else s = Math.min(dx ? a / Math.abs(dx) : Infinity, dy ? b / Math.abs(dy) : Infinity);
  return { x: c.x + dx * s, y: c.y + dy * s };
}

// ------------------------------------------------------------------ paths

const fmt = (n) => Number(n.toFixed(1));
const point = (x, y) => ({ x, y });

function simplify(points) {
  const out = [];
  for (const p of points) {
    const last = out[out.length - 1];
    if (last && Math.abs(last.x - p.x) < 0.01 && Math.abs(last.y - p.y) < 0.01) continue;
    out.push(p);
  }
  // Drop points that sit on a straight run.
  return out.filter((p, i) => {
    if (i === 0 || i === out.length - 1) return true;
    const a = out[i - 1];
    const b = out[i + 1];
    return Math.abs((p.x - a.x) * (b.y - p.y) - (p.y - a.y) * (b.x - p.x)) > 0.01;
  });
}

function roundedPath(points, radius) {
  let d = `M${fmt(points[0].x)} ${fmt(points[0].y)}`;
  for (let i = 1; i < points.length - 1; i++) {
    const p0 = points[i - 1];
    const p1 = points[i];
    const p2 = points[i + 1];
    const l1 = Math.hypot(p1.x - p0.x, p1.y - p0.y);
    const l2 = Math.hypot(p2.x - p1.x, p2.y - p1.y);
    const r = Math.min(radius, l1 / 2, l2 / 2);
    const start = point(p1.x + ((p0.x - p1.x) / l1) * r, p1.y + ((p0.y - p1.y) / l1) * r);
    const end = point(p1.x + ((p2.x - p1.x) / l2) * r, p1.y + ((p2.y - p1.y) / l2) * r);
    d += `L${fmt(start.x)} ${fmt(start.y)}Q${fmt(p1.x)} ${fmt(p1.y)} ${fmt(end.x)} ${fmt(end.y)}`;
  }
  const last = points[points.length - 1];
  return `${d}L${fmt(last.x)} ${fmt(last.y)}`;
}

function pointAlong(points, t) {
  let total = 0;
  for (let i = 1; i < points.length; i++) total += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
  let left = total * t;
  for (let i = 1; i < points.length; i++) {
    const length = Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
    if (left <= length || i === points.length - 1) {
      const f = length ? Math.min(1, left / length) : 0;
      return point(points[i - 1].x + (points[i].x - points[i - 1].x) * f, points[i - 1].y + (points[i].y - points[i - 1].y) * f);
    }
    left -= length;
  }
  return points[0];
}

function elbow(a, b, sa, sb, bend) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  sa ??= Math.abs(dx) >= Math.abs(dy) ? (dx >= 0 ? "r" : "l") : dy >= 0 ? "b" : "t";
  sb ??= opposite(sa);
  const stub = Math.min(18, Math.max(6, Math.hypot(dx, dy) / 3));
  const va = VECTORS[sa];
  const vb = VECTORS[sb];
  const a1 = point(a.x + va[0] * stub, a.y + va[1] * stub);
  const b1 = point(b.x + vb[0] * stub, b.y + vb[1] * stub);
  const points = [a, a1];
  let info = null;
  let handle = null;
  if (horizontal(sa) && horizontal(sb)) {
    const base = (a1.x + b1.x) / 2;
    const x = base + bend;
    points.push(point(x, a1.y), point(x, b1.y));
    handle = point(x, (a1.y + b1.y) / 2);
    info = { type: "elbow", axis: "x", base };
  } else if (!horizontal(sa) && !horizontal(sb)) {
    const base = (a1.y + b1.y) / 2;
    const y = base + bend;
    points.push(point(a1.x, y), point(b1.x, y));
    handle = point((a1.x + b1.x) / 2, y);
    info = { type: "elbow", axis: "y", base };
  } else if (horizontal(sa)) points.push(point(b1.x, a1.y));
  else points.push(point(a1.x, b1.y));
  points.push(b1, b);
  const clean = simplify(points);
  const mid = pointAlong(clean, 0.5);
  const first = clean[1] ?? b;
  const last = clean[clean.length - 2] ?? a;
  return {
    d: roundedPath(clean, 10),
    points: clean,
    mid,
    startAngle: Math.atan2(first.y - a.y, first.x - a.x),
    endAngle: Math.atan2(b.y - last.y, b.x - last.x),
    handle: handle ?? null,
    bend: info,
  };
}

function curve(a, b, sa, sb, bend) {
  const chord = Math.hypot(b.x - a.x, b.y - a.y);
  const towards = unit(b.x - a.x, b.y - a.y);
  const va = sa ? VECTORS[sa] : towards;
  const vb = sb ? VECTORS[sb] : [-towards[0], -towards[1]];
  // Facing sides close together would make a long curve bulge backwards, so the gap limits the pull.
  const ahead = sa && sb === opposite(sa) ? (b.x - a.x) * va[0] + (b.y - a.y) * va[1] : 0;
  const k = Math.min(220, Math.max(28, chord * 0.45), ahead > 0 ? Math.max(28, ahead * 0.9) : Infinity);
  const normal = [-towards[1], towards[0]];
  const c1 = point(a.x + va[0] * k + normal[0] * bend, a.y + va[1] * k + normal[1] * bend);
  const c2 = point(b.x + vb[0] * k + normal[0] * bend, b.y + vb[1] * k + normal[1] * bend);
  const at = (t, p0, p1, p2, p3) => (1 - t) ** 3 * p0 + 3 * (1 - t) ** 2 * t * p1 + 3 * (1 - t) * t * t * p2 + t ** 3 * p3;
  const mid = point(at(0.5, a.x, c1.x, c2.x, b.x), at(0.5, a.y, c1.y, c2.y, b.y));
  // The same curve with no bend, to measure how far the handle was dragged.
  const base = point(mid.x - normal[0] * bend * 0.75, mid.y - normal[1] * bend * 0.75);
  const start = chord ? Math.atan2(c1.y - a.y, c1.x - a.x) : 0;
  const end = chord ? Math.atan2(b.y - c2.y, b.x - c2.x) : 0;
  return {
    d: `M${fmt(a.x)} ${fmt(a.y)}C${fmt(c1.x)} ${fmt(c1.y)} ${fmt(c2.x)} ${fmt(c2.y)} ${fmt(b.x)} ${fmt(b.y)}`,
    points: [a, c1, c2, b],
    mid,
    startAngle: start,
    endAngle: end,
    handle: mid,
    bend: { type: "curve", base, normal: point(normal[0], normal[1]) },
  };
}

/**
 * The path of a connector from `a` to `b`. `sa`/`sb` are the sides of the cards
 * it leaves and enters (null for a free end); `bend` is how far the middle has
 * been dragged, in board pixels.
 */
export function connectorGeometry(a, b, { route = "straight", sa = null, sb = null, bend = 0 } = {}) {
  if (route === "elbow") return elbow(a, b, sa, sb, bend);
  if (route === "curve") return curve(a, b, sa, sb, bend);
  const angle = Math.atan2(b.y - a.y, b.x - a.x);
  return {
    d: `M${fmt(a.x)} ${fmt(a.y)}L${fmt(b.x)} ${fmt(b.y)}`,
    points: [a, b],
    mid: point((a.x + b.x) / 2, (a.y + b.y) / 2),
    startAngle: angle,
    endAngle: angle,
    handle: null,
    bend: null,
  };
}

/** The bend a connector needs so its middle follows the pointer. */
export function bendFromPointer(geometry, pointer) {
  const info = geometry.bend;
  if (!info) return 0;
  if (info.type === "elbow") return Math.round((info.axis === "x" ? pointer.x : pointer.y) - info.base);
  // A bend of n moves the middle of the curve by 0.75 n along the normal.
  return Math.round(((pointer.x - info.base.x) * info.normal.x + (pointer.y - info.base.y) * info.normal.y) / 0.75);
}

// --------------------------------------------------------------------- svg

function headMarkup(kind, x, y, angle, color, width) {
  const size = 10 + width * 2;
  if (kind === "dot") return `<circle cx="${fmt(x)}" cy="${fmt(y)}" r="${fmt(3 + width * 1.1)}" fill="${color}"/>`;
  if (kind !== "arrow") return "";
  const l = [x - size * Math.cos(angle - 0.42), y - size * Math.sin(angle - 0.42)];
  const r = [x - size * Math.cos(angle + 0.42), y - size * Math.sin(angle + 0.42)];
  return `<path d="M${fmt(l[0])} ${fmt(l[1])}L${fmt(x)} ${fmt(y)}L${fmt(r[0])} ${fmt(r[1])}Z" fill="${color}" stroke="${color}" stroke-width="${width}" stroke-linejoin="round"/>`;
}

/**
 * SVG for a connector, drawn in board coordinates and shifted into the card's
 * own box by `pad`. `selected` adds the bend handle.
 */
export function connectorSvg(obj, geometry, a, b, pad, paint = (color) => color) {
  const color = paint(safeColor(obj.props?.color, "#3a3f45"));
  const width = safeNumber(obj.props?.width, 2);
  const dash = obj.props?.dash ? `stroke-dasharray="${width * 4} ${width * 3}"` : "";
  const heads = headsOf(obj.props);
  const shift = `translate(${fmt(pad - obj.x)} ${fmt(pad - obj.y)})`;
  const bendHandle = geometry.handle ? `<circle class="arrow-bend" data-bend="1" cx="${fmt(geometry.handle.x)}" cy="${fmt(geometry.handle.y)}" r="5"/>` : "";
  return [
    `<g transform="${shift}">`,
    `<path class="arrow-hit" d="${geometry.d}"/>`,
    `<path d="${geometry.d}" stroke="${color}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round" fill="none" ${dash}/>`,
    headMarkup(heads.end, b.x, b.y, geometry.endAngle, color, width),
    headMarkup(heads.start, a.x, a.y, geometry.startAngle + Math.PI, color, width),
    `<circle class="arrow-end" data-end="a" cx="${fmt(a.x)}" cy="${fmt(a.y)}" r="6"/>`,
    `<circle class="arrow-end" data-end="b" cx="${fmt(b.x)}" cy="${fmt(b.y)}" r="6"/>`,
    bendHandle,
    "</g>",
  ].join("");
}
