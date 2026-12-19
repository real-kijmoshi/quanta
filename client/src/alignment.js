// Build sorted edge and centre coordinates once per drag. Pointer moves only
// need the nearest neighbours of the moving group's six anchors.
export function alignmentTargets(moving, objects, viewport) {
  const ids = new Set(moving.map(o => o.id));
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const o of moving) {
    if (o.type === "arrow") continue;
    left = Math.min(left, o.x);
    top = Math.min(top, o.y);
    right = Math.max(right, o.x + o.w);
    bottom = Math.max(bottom, o.y + o.h);
  }
  if (left === Infinity) return null;
  const x = [], y = [];
  for (const o of objects) {
    if (ids.has(o.id) || o.type === "arrow" || o.props?.page) continue;
    if (o.x > viewport.r || o.x + o.w < viewport.x || o.y > viewport.b || o.y + o.h < viewport.y) continue;
    x.push(o.x, o.x + o.w / 2, o.x + o.w);
    y.push(o.y, o.y + o.h / 2, o.y + o.h);
  }
  if (!x.length) return null;
  const ascending = (a, b) => a - b;
  return {
    x: { anchors: [left, (left + right) / 2, right], targets: x.sort(ascending) },
    y: { anchors: [top, (top + bottom) / 2, bottom], targets: y.sort(ascending) },
  };
}

export function snapAxis({ anchors, targets }, delta, zoom) {
  let nearest = null, distance = Math.min(16, 5 / zoom);
  for (const anchor of anchors) {
    const value = anchor + delta;
    let lo = 0, hi = targets.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (targets[mid] < value) lo = mid + 1;
      else hi = mid;
    }
    for (let i = Math.max(0, lo - 1); i < Math.min(targets.length, lo + 1); i++) {
      const gap = Math.abs(targets[i] - value);
      if (gap > distance) continue;
      distance = gap;
      nearest = { delta: targets[i] - anchor, line: targets[i] };
    }
  }
  return nearest;
}

export function movableCards(items) {
  return items.filter(o => !o.props?.locked && o.type !== "frame" && o.type !== "arrow");
}

// Preserve dimensions and reading order. Pack rows and columns with a visible
// gutter even when the cards started out on top of one another.
export function arrangeCards(items, action) {
  const cards = movableCards(items);
  const patches = new Map();
  if (cards.length < 2) return patches;
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const o of cards) {
    left = Math.min(left, o.x);
    top = Math.min(top, o.y);
    right = Math.max(right, o.x + o.w);
    bottom = Math.max(bottom, o.y + o.h);
  }
  if (["row", "column", "grid"].includes(action)) {
    const columns = action === "row" ? cards.length : action === "column" ? 1 : Math.ceil(Math.sqrt(cards.length));
    const ordered = cards.sort(action === "row" ? (a, b) => a.x - b.x : (a, b) => a.y - b.y || a.x - b.x);
    const rows = [];
    const widths = Array(columns).fill(0);
    for (let i = 0; i < ordered.length; i += columns) {
      const row = ordered.slice(i, i + columns);
      if (action === "grid") row.sort((a, b) => a.x - b.x);
      for (const [j, card] of row.entries()) widths[j] = Math.max(widths[j], card.w);
      rows.push(row);
    }
    let y = top;
    for (const row of rows) {
      let x = left, height = 0;
      for (const [j, o] of row.entries()) {
        patches.set(o.id, { x, y });
        x += widths[j] + 24;
        height = Math.max(height, o.h);
      }
      y += height + 24;
    }
  } else {
    for (const o of cards) {
      if (action === "left") patches.set(o.id, { x: left });
      if (action === "center") patches.set(o.id, { x: (left + right - o.w) / 2 });
      if (action === "right") patches.set(o.id, { x: right - o.w });
      if (action === "top") patches.set(o.id, { y: top });
      if (action === "middle") patches.set(o.id, { y: (top + bottom - o.h) / 2 });
      if (action === "bottom") patches.set(o.id, { y: bottom - o.h });
    }
  }
  return patches;
}
