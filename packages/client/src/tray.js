// What stands in the tool tray: the pen, marker and eraser drawn as things you
// pick up, and the pad of notes. Colours come from tokens.css; the nibs wear
// the ink they hold (--pen-ink and --marker-ink, set by dressTray).
import { el, on } from "./core.js";
import { inkSettings } from "./ink.js";
import { displayInk } from "./theme.js";

const FIGURES = {
  pen: '<path d="M15 2 21.6 21H8.4z" fill="var(--metal)"/><path d="M15 2 18.3 11.5h-6.6z" fill="var(--pen-ink)"/><path d="M15 12.5v7" stroke="var(--barrel)" stroke-width="1" opacity=".55"/><rect x="7.4" y="21" width="15.2" height="5" rx="1.4" fill="var(--brand-citron)"/><path d="M6 28a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v62H6z" fill="var(--barrel)"/><path d="M10 31v60" stroke="var(--barrel-shine)" stroke-width="2.2"/>',
  highlighter: '<path d="M10 9.6 20 4v14H10z" fill="var(--marker-ink)"/><path d="M9 17h12l3 8.5H6z" fill="var(--metal)"/><path d="M4.5 27.5a2 2 0 0 1 2-2h17a2 2 0 0 1 2 2V90h-21z" fill="var(--sleeve)"/><path d="M4.5 32h21v6.5h-21z" fill="var(--marker-ink)"/><path d="M9 42v50" stroke="var(--float)" stroke-width="2.2" opacity=".7"/>',
  eraser: '<path d="M5.5 11a6 6 0 0 1 6-6h7a6 6 0 0 1 6 6v14h-19z" fill="var(--rubber)"/><path d="M4 25.5a1.5 1.5 0 0 1 1.5-1.5h19a1.5 1.5 0 0 1 1.5 1.5V90H4z" fill="var(--barrel)"/><path d="M4 30.5h22M4 35.5h22" stroke="var(--brand-citron)" stroke-width="2.2"/>',
};

/** Adds the drawn figure next to the plain icon, which menus and settings still use. */
export function dressTool(button, id) {
  if (FIGURES[id]) button.append(el("i", { class: "instrument", "aria-hidden": "true", html: `<svg viewBox="0 0 30 84">${FIGURES[id]}</svg>` }));
  if (id === "note") button.append(el("i", { class: "pad", "aria-hidden": "true" }, [el("i"), el("i")]));
}

export function mountTray() {
  const paint = () => {
    document.body.style.setProperty("--pen-ink", displayInk(inkSettings.color));
    document.body.style.setProperty("--marker-ink", inkSettings.highlightColor);
  };
  on("ink:settings", paint);
  on("theme", paint);
  paint();
  // The chrome steps back while a stroke lasts. A tap or a short word should
  // not make it blink.
  let timer = 0;
  on("ink:drawing", (active) => {
    clearTimeout(timer);
    timer = setTimeout(() => document.body.classList.toggle("drawing", active), active ? 220 : 420);
  });
}
