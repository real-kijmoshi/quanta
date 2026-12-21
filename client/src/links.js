// Placement and link-card helpers: find a free spot for new cards, and turn a
// pasted web address into a link card (no page is ever fetched).


// --------------------------------------------------------------- placement

/**
 * Nearest position for a rectangle near `rect` that clears every obstacle by
 * `gap` pixels. The target is used as is when free; otherwise the rectangle
 * moves just past the occupied band to the right, below, left or above.
 */
export function findFreeSpot(rect, obstacles = [], gap = 64) {
  const desired = { x: rect.x, y: rect.y, w: rect.w, h: rect.h };
  const vertical = [];
  const horizontal = [];
  let blocked = false;
  for (const item of obstacles ?? []) {
    if (!item || !(item.w > 0) || !(item.h > 0)) continue;
    const x1 = item.x - gap;
    const x2 = item.x + item.w + gap;
    const y1 = item.y - gap;
    const y2 = item.y + item.h + gap;
    const yOverlap = y1 < desired.y + desired.h && y2 > desired.y;
    const xOverlap = x1 < desired.x + desired.w && x2 > desired.x;
    if (yOverlap && xOverlap) blocked = true;
    if (yOverlap) vertical.push([x1, x2]);
    if (xOverlap) horizontal.push([y1, y2]);
  }
  if (!blocked) return desired;

  const rightPush = () => {
    let x = desired.x;
    vertical.sort((a, b) => a[0] - b[0]);
    for (const [x1, x2] of vertical) {
      if (x2 <= x) continue;
      if (x1 >= x + desired.w) break;
      x = x2;
    }
    return x;
  };
  const leftPush = () => {
    let x = desired.x;
    vertical.sort((a, b) => b[1] - a[1]);
    for (const [x1, x2] of vertical) {
      if (x1 >= x + desired.w) continue;
      if (x2 <= x) break;
      x = x1 - desired.w;
    }
    return x;
  };
  const belowPush = () => {
    let y = desired.y;
    horizontal.sort((a, b) => a[0] - b[0]);
    for (const [y1, y2] of horizontal) {
      if (y2 <= y) continue;
      if (y1 >= y + desired.h) break;
      y = y2;
    }
    return y;
  };
  const abovePush = () => {
    let y = desired.y;
    horizontal.sort((a, b) => b[1] - a[1]);
    for (const [y1, y2] of horizontal) {
      if (y1 >= y + desired.h) continue;
      if (y2 <= y) break;
      y = y1 - desired.h;
    }
    return y;
  };

  let best = null;
  const consider = (x, y) => {
    const cost = Math.abs(x - desired.x) + Math.abs(y - desired.y);
    if (!best || cost < best.cost) best = { x, y, w: desired.w, h: desired.h, cost };
  };
  consider(rightPush(), desired.y);
  consider(desired.x, belowPush());
  consider(leftPush(), desired.y);
  consider(desired.x, abovePush());
  return { x: best.x, y: best.y, w: desired.w, h: desired.h };
}

// ------------------------------------------------------------- link helpers

export function parseLinkAddress(input) {
  let text = String(input ?? "").trim();
  if (!text) return null;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(text)) text = `https://${text}`;
  try {
    const url = new URL(text);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (!url.hostname || !/^[a-z0-9.-]+$/i.test(url.hostname)) return null;
    return url;
  } catch {
    return null;
  }
}

const LINK_COLORS = ["blue", "green", "yellow", "pink", "purple"];

/** Title and favicon letter come only from the address text; nothing is fetched. */
export function linkInfo(input) {
  const url = parseLinkAddress(input);
  if (!url) return null;
  const host = url.hostname.replace(/^www\./i, "");
  const segments = url.pathname
    .split("/")
    .filter(Boolean)
    .map((segment) => {
      let text = segment;
      try { text = decodeURIComponent(segment); } catch { /* keep raw */ }
      return text.replace(/\.(html?|php|aspx?)$/i, "").replace(/[-_]+/g, " ").trim();
    })
    .filter(Boolean);
  let title = host;
  if (segments.length) {
    const shown = segments.slice(0, 3).join(" / ");
    title = `${host} — ${shown}`;
  }
  if (title.length > 84) title = `${title.slice(0, 81)}…`;
  let hash = 0;
  for (const ch of host) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return {
    url: url.href,
    host,
    title,
    letter: (host.match(/[a-z0-9]/i)?.[0] ?? "?").toUpperCase(),
    color: LINK_COLORS[hash % LINK_COLORS.length],
  };
}

export function defaultLinkProps(url = "") {
  const info = linkInfo(url);
  if (!info) return { url: "", title: "", host: "", letter: "", color: "blue" };
  return info;
}

export function linkText(props = {}) {
  const info = props.url ? linkInfo(props.url) : null;
  if (!info) return "Link";
  return `${props.title || info.title} ${info.url}`;
}

