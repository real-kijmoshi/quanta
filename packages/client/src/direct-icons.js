// Small line icons for the arrange, group and connector buttons. Each is the
// inner markup of a 16 x 16 icon drawn in the current text colour.
import { shapeMarkup } from "./shapes.js";

const PATHS = {
  "align-left": '<path d="M2.5 2v12M5.5 4h8v3h-8zM5.5 9h5v3h-5z"/>',
  "align-center": '<path d="M8 2v12M3.5 4h9v3h-9zM5 9h6v3H5z"/>',
  "align-right": '<path d="M13.5 2v12M2.5 4h8v3h-8zM5.5 9h5v3h-5z"/>',
  "align-top": '<path d="M2 2.5h12M4 5.5v8h3v-8zM9 5.5v5h3v-5z"/>',
  "align-middle": '<path d="M2 8h12M4 3.5h3v9H4zM9 5h3v6H9z"/>',
  "align-bottom": '<path d="M2 13.5h12M4 5.5h3v8H4zM9 8.5h3v5H9z"/>',
  "distribute-x": '<path d="M2.5 2v12M13.5 2v12M6.5 4h3v8h-3z"/>',
  "distribute-y": '<path d="M2 2.5h12M2 13.5h12M4 6.5h8v3H4z"/>',
  tidy: '<path d="M2.5 2.5h4.5v4.5H2.5zM9 2.5h4.5v4.5H9zM2.5 9h4.5v4.5H2.5zM9 9h4.5v4.5H9z"/>',
  "match-size": '<path d="M2.5 2.5h7v7h-7zM6.5 6.5h7v7h-7z"/>',
  "plus-small": '<path d="M8 3v10M3 8h10"/>',
  arrange: '<path d="M2 3h8M2 8h12M2 13h6"/><circle cx="12" cy="3" r="1.4"/><circle cx="6" cy="13" r="1.4"/>',
  group: '<path stroke-dasharray="2 1.6" d="M1.5 1.5h13v13h-13z"/><path d="M4 4h4v4H4zM8.5 8.5h3.5v3.5H8.5z"/>',
  ungroup: '<path d="M2 2h5v5H2zM9 9h5v5H9z"/>',
  "route-straight": '<path d="M3 13 13 3"/>',
  "route-curve": '<path d="M3 13C3 4 13 12 13 3"/>',
  "route-elbow": '<path d="M3 13V8h10V3"/>',
  "head-none": '<path d="M3 8h10"/>',
  "head-arrow": '<path d="M2 8h11M9.5 4.5 13 8l-3.5 3.5"/>',
  "head-dot": '<path d="M2 8h8"/><circle cx="12.5" cy="8" r="2" fill="currentColor"/>',
  dash: '<path d="M2 8h2.5M6.5 8H9M11 8h3"/>',
  label: '<path d="M2.5 4h11v6h-5l-3 2.5V10h-3z"/>',
  width: '<path d="M2 4h12M2 8h12" stroke-width="1"/><path d="M2 12h12" stroke-width="3"/>',
};

export function glyph(name, extra = "") {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("class", `glyph ${extra}`.trim());
  svg.setAttribute("aria-hidden", "true");
  svg.innerHTML = PATHS[name] ?? "";
  return svg;
}

/** A tiny picture of a shape for the shape picker. */
export function shapeGlyph(kind) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 40 28");
  svg.setAttribute("class", "shape-glyph");
  svg.setAttribute("aria-hidden", "true");
  svg.innerHTML = shapeMarkup(kind, 40, 28, 'fill="none" stroke="currentColor" stroke-width="1.6" vector-effect="non-scaling-stroke"');
  return svg;
}
