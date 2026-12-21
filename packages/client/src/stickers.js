// Stickers: a set of emoji and a small set of original inline SVG drawings.
// SVG artwork is local markup (no remote images or fonts are ever fetched).
import { el } from "./core.js";

export const EMOJI_STICKERS = [
  { id: "star", label: "Star", value: "⭐" },
  { id: "check", label: "Check", value: "✅" },
  { id: "heart", label: "Heart", value: "❤️" },
  { id: "bulb", label: "Idea", value: "💡" },
  { id: "fire", label: "Fire", value: "🔥" },
  { id: "thumbs", label: "Thumbs up", value: "👍" },
  { id: "party", label: "Celebrate", value: "🎉" },
  { id: "warning", label: "Warning", value: "⚠️" },
  { id: "question", label: "Question", value: "❓" },
  { id: "pin", label: "Pin", value: "📌" },
  { id: "rocket", label: "Rocket", value: "🚀" },
  { id: "arrow", label: "Arrow", value: "➡️" },
].map((item) => ({ ...item, kind: "emoji" }));

export const SVG_STICKERS = [
  {
    id: "svg-badge",
    label: "Star badge",
    kind: "svg",
    markup:
      '<svg viewBox="0 0 64 64" aria-hidden="true"><path d="M32 5.5 40 21.9l17.9 2.5L45.4 36.7l3.1 17.8L32 46 15.5 54.5l3.1-17.8L6.1 24.4 24 21.9z" fill="#f3c53a" stroke="#9b720d" stroke-width="2.6" stroke-linejoin="round"/><path d="m32 17 3.4 7 7.7 1.1-5.6 5.4 1.4 7.6L32 34.5l-6.9 3.6 1.4-7.6-5.6-5.4 7.7-1.1z" fill="#fff4c7" opacity=".75"/></svg>',
  },
  {
    id: "svg-heart",
    label: "Heart",
    kind: "svg",
    markup:
      '<svg viewBox="0 0 64 64" aria-hidden="true"><path d="M32 55C15 44 7 35 7 24.5 7 16.5 13 11 20.5 11 26 11 30 14 32 18.5 34 14 38 11 43.5 11 51 11 57 16.5 57 24.5 57 35 49 44 32 55z" fill="#e35d5b" stroke="#9f2f2f" stroke-width="2.6" stroke-linejoin="round"/><path d="M20 20c3-3 8-3 11 0" fill="none" stroke="#ffd7d2" stroke-width="3" stroke-linecap="round"/></svg>',
  },
  {
    id: "svg-check",
    label: "Done tick",
    kind: "svg",
    markup:
      '<svg viewBox="0 0 64 64" aria-hidden="true"><circle cx="32" cy="32" r="25" fill="#3aa66f" stroke="#1f6c46" stroke-width="2.6"/><path d="m20 33 8.5 8.5L45 23" fill="none" stroke="#f3fff8" stroke-width="5.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  },
  {
    id: "svg-arrow",
    label: "Direction arrow",
    kind: "svg",
    markup:
      '<svg viewBox="0 0 64 64" aria-hidden="true"><path d="M8 32h35" fill="none" stroke="#4c5fd7" stroke-width="7" stroke-linecap="round"/><path d="m36 15 16 17-16 17z" fill="#4c5fd7" stroke="#3344a8" stroke-width="2.2" stroke-linejoin="round"/></svg>',
  },
  {
    id: "svg-bulb",
    label: "Light bulb",
    kind: "svg",
    markup:
      '<svg viewBox="0 0 64 64" aria-hidden="true"><path d="M32 6v5M12.5 15.5l3.8 3.8M51.5 15.5l-3.8 3.8M6 35h5M53 35h5" fill="none" stroke="#dca32a" stroke-width="3.2" stroke-linecap="round"/><path d="M32 17c-9 0-16 6.8-16 15.4 0 6 3.4 10.2 6.4 13 .9.9 1.6 2 1.8 3.1h15.6c.2-1.1.9-2.2 1.8-3.1 3-2.8 6.4-7 6.4-13C48 23.8 41 17 32 17z" fill="#f7c948" stroke="#a87511" stroke-width="2.6" stroke-linejoin="round"/><path d="M25 53h14M27 58h10" fill="none" stroke="#6d6f68" stroke-width="3.2" stroke-linecap="round"/></svg>',
  },
  {
    id: "svg-flag",
    label: "Flag",
    kind: "svg",
    markup:
      '<svg viewBox="0 0 64 64" aria-hidden="true"><path d="M16 57V7" fill="none" stroke="#6b5234" stroke-width="4.4" stroke-linecap="round"/><path d="M18 10h31l-8 11 8 11H18z" fill="#e26049" stroke="#a33a28" stroke-width="2.4" stroke-linejoin="round"/></svg>',
  },
  {
    id: "svg-crown",
    label: "Crown",
    kind: "svg",
    markup:
      '<svg viewBox="0 0 64 64" aria-hidden="true"><path d="M10 45 6 18l15 12 11-17 11 17 15-12-4 27z" fill="#e7ba45" stroke="#9b7414" stroke-width="2.6" stroke-linejoin="round"/><path d="M10 45h44v8H10z" fill="#f3d274" stroke="#9b7414" stroke-width="2.6" stroke-linejoin="round"/><circle cx="6" cy="18" r="3" fill="#f3d274"/><circle cx="32" cy="13" r="3" fill="#f3d274"/><circle cx="58" cy="18" r="3" fill="#f3d274"/></svg>',
  },
  {
    id: "svg-bubble",
    label: "Speech bubble",
    kind: "svg",
    markup:
      '<svg viewBox="0 0 64 64" aria-hidden="true"><path d="M32 8C18 8 7 17 7 29c0 6 3 11 8 14-1 4-4 8-4 8s7-1 12-4c3 .7 6 1 9 1 14 0 25-9 25-21S46 8 32 8z" fill="#8a7be6" stroke="#5647ac" stroke-width="2.6" stroke-linejoin="round"/><circle cx="21" cy="29" r="2.7" fill="#fff"/><circle cx="32" cy="29" r="2.7" fill="#fff"/><circle cx="43" cy="29" r="2.7" fill="#fff"/></svg>',
  },
  {
    id: "svg-bolt",
    label: "Lightning",
    kind: "svg",
    markup:
      '<svg viewBox="0 0 64 64" aria-hidden="true"><path d="M37 5 14 36h16l-4 23 24-33H34z" fill="#f5c73f" stroke="#a87d0d" stroke-width="2.6" stroke-linejoin="round"/></svg>',
  },
];

export const STICKERS = [...SVG_STICKERS, ...EMOJI_STICKERS];

export const stickerById = (id) => STICKERS.find((sticker) => sticker.id === id) ?? null;

const clone = (value) => structuredClone(value);

export function normalizeSticker(props = {}) {
  const next = clone(props ?? {});
  if (next.kind === "svg") {
    const found = stickerById(next.id) ?? SVG_STICKERS[0];
    next.id = found.id;
    next.label = found.label;
    next.kind = "svg";
    return next;
  }
  const value = typeof next.value === "string" && next.value.trim() ? next.value : EMOJI_STICKERS[0].value;
  const known = EMOJI_STICKERS.find((item) => item.value === value);
  next.kind = "emoji";
  next.value = value;
  next.label = next.label || known?.label || "Sticker";
  return next;
}

export function defaultStickerProps() {
  return normalizeSticker({ kind: "emoji", value: "⭐", label: "Star" });
}

export function stickerPropsFor(sticker) {
  if (!sticker) return defaultStickerProps();
  if (sticker.kind === "svg") return normalizeSticker({ kind: "svg", id: sticker.id });
  return normalizeSticker({ kind: "emoji", value: sticker.value, label: sticker.label });
}

export function stickerText(props) {
  const sticker = normalizeSticker(props);
  return sticker.kind === "emoji" ? `${sticker.label} ${sticker.value}`.trim() : sticker.label;
}

export function stickerCard() {
  const build = (node) => {
    node.append(el("div", { class: "stk-art" }));
  };
  const render = (node, obj) => {
    const sticker = normalizeSticker(obj.props);
    const art = node.querySelector(".stk-art");
    node.setAttribute("role", "img");
    node.setAttribute("aria-label", sticker.label);
    node.title = sticker.label;
    const key = `${sticker.kind}:${sticker.kind === "svg" ? sticker.id : sticker.value}`;
    if (node._stickerKey === key) return;
    node._stickerKey = key;
    node.classList.toggle("stk-emoji", sticker.kind === "emoji");
    node.classList.toggle("stk-svg", sticker.kind === "svg");
    if (sticker.kind === "svg") {
      const source = stickerById(sticker.id);
      art.innerHTML = source?.markup ?? "";
      art.style.fontSize = "";
    } else {
      art.textContent = sticker.value;
      art.style.fontSize = `${Math.round(Math.max(24, Math.min(obj.w, obj.h) * 0.66))}px`;
    }
  };
  return { build, render, edit: () => {} };
}
