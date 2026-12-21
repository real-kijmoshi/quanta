// Smart guides: while a card is moved, resized or drawn, its edges and centre
// snap to nearby cards and frames, thin lines show what lined up, and numbers
// show equal gaps. The geometry is in geometry.js; this file collects the
// candidates once per gesture, asks for a snap on every frame, and paints the
// lines. Nothing here reads layout during a pointer move.
import { $, prefs, setPrefs } from "./core.js";
import { boardSettings, objectList } from "./doc.js";
import { gridStep, grow, intersects, snapMove, snapPoint, snapResize, snapToGrid } from "./geometry.js";
import { view, viewportWorldRect } from "./view.js";

/** Snap distance, in screen pixels. */
const SNAP_PX = 6;
const MAX_CANDIDATES = 500;
const NS = "http://www.w3.org/2000/svg";

export const snapPrefs = {
  get guides() {
    return prefs("snap:guides", true) !== false;
  },
  set guides(value) {
    setPrefs("snap:guides", Boolean(value));
  },
  get grid() {
    return prefs("snap:grid", false) === true;
  },
  set grid(value) {
    setPrefs("snap:grid", Boolean(value));
  },
};

let layer = null;

export function mountGuides() {
  const shell = $("#canvasShell");
  layer = document.createElementNS(NS, "svg");
  layer.setAttribute("class", "snap-guides");
  layer.setAttribute("aria-hidden", "true");
  shell.append(layer);
}

function paint(guides, gaps) {
  if (!layer) return;
  if (!guides.length && !gaps.length) {
    if (layer.firstChild) layer.replaceChildren();
    return;
  }
  const z = view.zoom;
  const sx = (x) => Math.round(x * z + view.x) + 0.5;
  const sy = (y) => Math.round(y * z + view.y) + 0.5;
  const parts = [];
  for (const g of guides) {
    parts.push(
      g.axis === "x"
        ? `<line x1="${sx(g.at)}" x2="${sx(g.at)}" y1="${sy(g.from) - 6}" y2="${sy(g.to) + 6}"/>`
        : `<line y1="${sy(g.at)}" y2="${sy(g.at)}" x1="${sx(g.from) - 6}" x2="${sx(g.to) + 6}"/>`,
    );
  }
  for (const gap of gaps) {
    for (const [from, to] of gap.spans) {
      if (gap.axis === "x") {
        const y = sy(gap.at);
        parts.push(`<path class="gap" d="M${sx(from)} ${y}H${sx(to)}M${sx(from)} ${y - 4}v8M${sx(to)} ${y - 4}v8"/>`);
        parts.push(`<text x="${(sx(from) + sx(to)) / 2}" y="${y - 6}">${gap.gap}</text>`);
      } else {
        const x = sx(gap.at);
        parts.push(`<path class="gap" d="M${x} ${sy(from)}V${sy(to)}M${x - 4} ${sy(from)}h8M${x - 4} ${sy(to)}h8"/>`);
        parts.push(`<text x="${x + 6}" y="${(sy(from) + sy(to)) / 2 + 4}">${gap.gap}</text>`);
      }
    }
  }
  layer.innerHTML = parts.join("");
}

export function clearGuides() {
  paint([], []);
}

/** Holding Ctrl or Cmd turns snapping off for the moment. */
export const snapSuspended = (event) => Boolean(event?.ctrlKey || event?.metaKey);

/**
 * Start snapping for one gesture. `exclude` is every id that moves with the
 * gesture. Only cards and frames near the visible part of the board count.
 */
export function beginSnap(exclude = new Set()) {
  const area = grow(viewportWorldRect2(), 200);
  const candidates = [];
  for (const o of objectList()) {
    if (exclude.has(o.id) || o.type === "arrow" || o.type === "comment") continue;
    const rect = { x: o.x, y: o.y, w: o.w, h: o.h };
    if (intersects(rect, area)) candidates.push(rect);
  }
  const step = gridStep(boardSettings().background);
  const useGuides = snapPrefs.guides;
  const useGrid = snapPrefs.grid;
  // Too many candidates would cost more than they help; keep the ones nearest the middle of the screen.
  if (candidates.length > MAX_CANDIDATES) {
    const mid = { x: area.x + area.w / 2, y: area.y + area.h / 2 };
    const far = (r) => Math.abs(r.x + r.w / 2 - mid.x) + Math.abs(r.y + r.h / 2 - mid.y);
    candidates.sort((a, b) => far(a) - far(b));
    candidates.length = MAX_CANDIDATES;
  }
  const threshold = () => SNAP_PX / view.zoom;

  return {
    /** Snap a moving box; returns the shift to apply. */
    move(box, event) {
      if (snapSuspended(event) || (!useGuides && !useGrid)) {
        clearGuides();
        return { dx: 0, dy: 0 };
      }
      const hit = useGuides ? snapMove(box, candidates, threshold()) : { dx: 0, dy: 0, guides: [], gaps: [] };
      let { dx, dy } = hit;
      if (useGrid) {
        if (!hit.guides.some((g) => g.axis === "x") && !hit.gaps.some((g) => g.axis === "x")) dx = snapToGrid(box.x, step) - box.x;
        if (!hit.guides.some((g) => g.axis === "y") && !hit.gaps.some((g) => g.axis === "y")) dy = snapToGrid(box.y, step) - box.y;
      }
      paint(hit.guides, hit.gaps);
      return { dx, dy };
    },
    /** Snap the edges a handle is dragging; returns the adjusted box. */
    resize(box, handle, event) {
      if (snapSuspended(event) || (!useGuides && !useGrid)) {
        clearGuides();
        return box;
      }
      const hit = useGuides ? snapResize(box, handle, candidates, threshold()) : { box, guides: [] };
      let next = hit.box;
      if (useGrid) {
        const edge = (side, axis) => handle.includes(side) && !hit.guides.some((g) => g.axis === axis);
        let { x, y, w, h } = next;
        if (edge("e", "x")) w = snapToGrid(x + w, step) - x;
        if (edge("w", "x")) {
          const nx = snapToGrid(x, step);
          w += x - nx;
          x = nx;
        }
        if (edge("s", "y")) h = snapToGrid(y + h, step) - y;
        if (edge("n", "y")) {
          const ny = snapToGrid(y, step);
          h += y - ny;
          y = ny;
        }
        next = { x, y, w, h };
      }
      paint(hit.guides, []);
      return next;
    },
    /** Snap a single point, such as the corner of a shape being drawn. */
    point(p, event) {
      if (snapSuspended(event) || (!useGuides && !useGrid)) {
        clearGuides();
        return p;
      }
      const hit = useGuides ? snapPoint(p, candidates, threshold()) : { x: p.x, y: p.y, guides: [] };
      let { x, y } = hit;
      if (useGrid) {
        if (!hit.guides.some((g) => g.axis === "x")) x = snapToGrid(x, step);
        if (!hit.guides.some((g) => g.axis === "y")) y = snapToGrid(y, step);
      }
      paint(hit.guides, []);
      return { x, y };
    },
    end: clearGuides,
  };
}

const viewportWorldRect2 = () => {
  const r = viewportWorldRect();
  return { x: r.x, y: r.y, w: r.r - r.x, h: r.b - r.y };
};
