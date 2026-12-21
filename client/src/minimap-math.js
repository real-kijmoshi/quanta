// How the board maps onto the minimap picture. Pure, so it can be tested.

/**
 * Fit the content, plus everything that must stay visible (your own view and
 * other people's), into a picture `width` x `height`. Returns the board point
 * at the picture's top-left (x, y), the scale, and the offset that centres it.
 */
export function minimapLayout(content, keep, width, height, margin = 6) {
  const rects = [...(content ? [content] : []), ...keep].filter((r) => r && Number.isFinite(r.x) && r.w >= 0 && r.h >= 0);
  if (!rects.length) return { x: 0, y: 0, scale: 1, ox: 0, oy: 0, key: "empty" };
  let x = Infinity;
  let y = Infinity;
  let r = -Infinity;
  let b = -Infinity;
  for (const o of rects) {
    x = Math.min(x, o.x);
    y = Math.min(y, o.y);
    r = Math.max(r, o.x + o.w);
    b = Math.max(b, o.y + o.h);
  }
  const bw = Math.max(1, r - x);
  const bh = Math.max(1, b - y);
  const scale = Math.min((width - margin * 2) / bw, (height - margin * 2) / bh);
  const ox = (width - bw * scale) / 2;
  const oy = (height - bh * scale) / 2;
  return { x, y, scale, ox, oy, key: `${Math.round(x)}|${Math.round(y)}|${scale.toPrecision(4)}` };
}

/** The board point under a spot in the picture. */
export function pictureToBoard(layout, px, py) {
  return { x: layout.x + (px - layout.ox) / layout.scale, y: layout.y + (py - layout.oy) / layout.scale };
}

/** Where a board point lands in the picture. */
export function boardToPicture(layout, x, y) {
  return { x: layout.ox + (x - layout.x) * layout.scale, y: layout.oy + (y - layout.y) * layout.scale };
}
