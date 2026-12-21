// A picture of part of the board for the assistant: handwriting and images as they are,
// cards as boxes with their text so that it is clear what was written next to what.
import { objectList, strokeList } from "./doc.js";
import { boxesTouch, paintStroke, strokeBounds } from "./stroke.js";

const SIDE = 1500; // longest side in pixels; models scale larger pictures down
const cardBox = (o) => ({ x: o.x, y: o.y, r: o.x + o.w, b: o.y + o.h });

// A picture from another site would make the whole canvas unreadable.
const ownSource = (src) => /^(data|blob):/.test(src) || new URL(src, location.href).origin === location.origin;

const load = (src) => new Promise((resolve) => {
  const image = new Image();
  image.onload = () => resolve(image);
  image.onerror = () => resolve(null);
  image.src = src;
  setTimeout(() => resolve(null), 4000);
});

function writeText(c, text, card) {
  const size = 15;
  c.font = `${size}px sans-serif`;
  c.textBaseline = "top";
  const limit = card.y + card.h - size;
  let y = card.y + 10;
  for (const raw of text.slice(0, 2000).split("\n")) {
    let line = "";
    for (const word of `${raw} `.split(/(?<= )/)) {
      if (line && c.measureText(line + word).width > card.w - 24) {
        if (y > limit) return;
        c.fillText(line, card.x + 12, y);
        y += size * 1.4;
        line = "";
      }
      line += word;
    }
    if (y > limit) return;
    c.fillText(line, card.x + 12, y);
    y += size * 1.4;
  }
}

/**
 * A data URL of `area` ({x, y, r, b} in board pixels), or null when it holds nothing that
 * the text of the cards does not already say. Empty space around the content is left out.
 */
export async function boardPicture(area) {
  const strokes = strokeList().map((stroke) => ({ stroke, box: strokeBounds(stroke) })).filter(({ box }) => boxesTouch(box, area));
  const cards = objectList().filter((o) => boxesTouch(cardBox(o), area));
  const images = cards.filter((o) => o.type === "image" && o.props?.src && ownSource(o.props.src));
  if (!strokes.length && !images.length) return null;
  const boxes = [...strokes.map((s) => s.box), ...cards.filter((o) => o.type !== "frame").map(cardBox)];
  let box = {
    x: Math.max(area.x, Math.min(...boxes.map((b) => b.x))), y: Math.max(area.y, Math.min(...boxes.map((b) => b.y))),
    r: Math.min(area.r, Math.max(...boxes.map((b) => b.r))), b: Math.min(area.b, Math.max(...boxes.map((b) => b.b))),
  };
  box = { x: box.x - 24, y: box.y - 24, r: box.r + 24, b: box.b + 24 };
  const [w, h] = [box.r - box.x, box.b - box.y];
  const scale = Math.min(2, SIDE / Math.max(w, h));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  const c = canvas.getContext("2d");
  c.fillStyle = "#fff";
  c.fillRect(0, 0, canvas.width, canvas.height);
  c.setTransform(scale, 0, 0, scale, -box.x * scale, -box.y * scale);
  const loaded = new Map(await Promise.all(images.slice(0, 30).map(async (o) => [o.id, await load(o.props.src)])));
  for (const card of cards) {
    if (card.type === "comment" || card.type === "arrow") continue;
    const image = loaded.get(card.id);
    if (image) { c.drawImage(image, card.x, card.y, card.w, card.h); continue; }
    c.strokeStyle = "#b9bec6";
    c.lineWidth = 1.5;
    c.strokeRect(card.x, card.y, card.w, card.h);
    if (card.type === "frame") continue;
    c.fillStyle = "#1f2328";
    writeText(c, String(card.text ?? ""), card);
  }
  for (const highlighter of [true, false]) {
    for (const { stroke } of strokes) if ((stroke.tool === "highlighter") === highlighter) paintStroke(c, stroke, { minWidth: 1.2 / scale });
  }
  const url = canvas.toDataURL("image/png");
  return url.length < 3_000_000 ? url : canvas.toDataURL("image/jpeg", 0.85);
}
