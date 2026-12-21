// Picks the largest font size at which a note's text fits inside the note.
// It wraps text with an injected width function, so the browser can measure
// with a canvas (no layout reads) and tests can use the built-in estimate.

const NARROW = new Set("il.,'|!:;()[]/\\ tfjI`");
const WIDE = new Set("mwMW@%");

/** A rough width in pixels for a string at a font size, without a browser. */
export function estimateWidth(text, size) {
  let em = 0;
  for (const ch of text) {
    if (ch === " ") em += 0.28;
    else if (NARROW.has(ch)) em += 0.3;
    else if (WIDE.has(ch)) em += 0.86;
    else if (ch >= "A" && ch <= "Z") em += 0.64;
    else if (ch >= "0" && ch <= "9") em += 0.56;
    else if (ch.charCodeAt(0) > 0x2e80) em += 1;
    else em += 0.52;
  }
  return em * size;
}

/** How many lines `text` takes in a column `width` pixels wide. */
export function countLines(text, width, size, measure = estimateWidth) {
  if (width <= 0) return Infinity;
  let lines = 0;
  for (const paragraph of text.split("\n")) {
    if (!paragraph.trim()) {
      lines += 1;
      continue;
    }
    let line = 0;
    let used = 0;
    const space = measure(" ", size);
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      const length = measure(word, size);
      if (length > width) {
        // A word longer than the column breaks wherever it must.
        if (used) lines += 1;
        const extra = Math.ceil(length / width);
        lines += extra - 1;
        line = 1;
        used = length - (extra - 1) * width;
        continue;
      }
      if (!line) {
        line = 1;
        used = length;
      } else if (used + space + length <= width) used += space + length;
      else {
        lines += 1;
        used = length;
      }
    }
    lines += line || 1;
  }
  return lines;
}

/** Markdown marks take no room once rendered; drop them before measuring. */
const plain = (text) => text.replace(/^\s*(#{1,6}|[-*+]|\d+\.|>)\s+/gm, "").replace(/[*_`]/g, "");

/**
 * The font size (px) that fits `text` in a box. Never above `max`, never below
 * `min`: if even `min` does not fit, the text scrolls rather than becoming unreadable.
 */
export function fitFontSize(text, { width, height, max, min = 9, lineHeight = 1.5, measure = estimateWidth }) {
  const body = plain(String(text ?? ""));
  if (!body.trim()) return max;
  // Short text in a roomy card needs no measuring: even at the widest guess it fits.
  const longest = Math.max(...body.split(/\s+/).map((word) => word.length));
  if (longest * 0.86 * max <= width && body.length * 0.65 * max * max * lineHeight * 1.25 <= width * height * 0.7) return max;
  // Paragraphs and list items are spaced apart (about .35em each) and list
  // items are indented, so leave room for both.
  const blocks = String(text ?? "").split("\n").filter((line) => line.trim()).length;
  const gaps = Math.max(0, blocks - 1) * 0.35;
  const indented = /^\s*([-*+]|\d+\.)\s/m.test(String(text ?? ""));
  const fits = (size) => (countLines(body, indented ? width - 1.25 * size : width, size, measure) * lineHeight + gaps) * size <= height;
  if (fits(max)) return max;
  if (!fits(min)) return min;
  let low = min;
  let high = max;
  for (let i = 0; i < 7; i++) {
    const mid = (low + high) / 2;
    if (fits(mid)) low = mid;
    else high = mid;
  }
  return Math.floor(low * 4) / 4;
}

/** A note's base font grows a little with the note, so a big note is not full of tiny text. */
export function noteBaseSize(w, h, normal = { w: 220, h: 170 }, base = 15) {
  const scale = Math.sqrt((w * h) / (normal.w * normal.h));
  return Math.round(base * Math.min(1.8, Math.max(1, scale)) * 4) / 4;
}
