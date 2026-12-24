// Outlines for the shape card. Each kind turns a width and height into SVG
// markup and says where text may sit inside it. Pure functions, no DOM.

export const SHAPES = [
  ["rect", "Rectangle"],
  ["round", "Rounded rectangle"],
  ["ellipse", "Ellipse"],
  ["diamond", "Diamond"],
  ["triangle", "Triangle"],
  ["hexagon", "Hexagon"],
  ["parallelogram", "Parallelogram"],
  ["cylinder", "Cylinder"],
  ["cloud", "Cloud"],
  ["star", "Star"],
  ["bubble", "Speech bubble"],
];

export const shapeLabel = (kind) => SHAPES.find(([id]) => id === kind)?.[1] ?? "Rectangle";

const n = (value) => Number(value.toFixed(1));
const poly = (points) => `<polygon points="${points.map(([x, y]) => `${n(x)},${n(y)}`).join(" ")}" ${"{common}"}/>`;

// A cloud drawn once on a 100 x 60 sheet and stretched to fit.
const CLOUD = "M25 55C10 55 2 45 8 35C0 25 12 12 25 17C30 4 52 2 60 14C72 6 92 12 90 28C102 36 96 52 80 52C75 58 60 60 55 54C48 60 32 60 25 55Z";

/** Markup for the outline. `common` carries the fill and stroke attributes. */
export function shapeMarkup(kind, w, h, common) {
  const t = 2;
  // A shape being dragged out starts as a dot.
  w = Math.max(w, 5);
  h = Math.max(h, 5);
  const inner = (markup) => markup.replace("{common}", common);
  switch (kind) {
    case "ellipse":
      return `<ellipse cx="${w / 2}" cy="${h / 2}" rx="${w / 2 - 2}" ry="${h / 2 - 2}" ${common}/>`;
    case "diamond":
      return `<polygon points="${w / 2},2 ${w - 2},${h / 2} ${w / 2},${h - 2} 2,${h / 2}" ${common}/>`;
    case "triangle":
      return `<polygon points="${w / 2},2 ${w - 2},${h - 2} 2,${h - 2}" ${common}/>`;
    case "round":
      return `<rect x="1" y="1" width="${w - 2}" height="${h - 2}" rx="${n(Math.min(w, h) * 0.3)}" ${common}/>`;
    case "hexagon":
      return inner(poly([[w * 0.25, t], [w * 0.75, t], [w - t, h / 2], [w * 0.75, h - t], [w * 0.25, h - t], [t, h / 2]]));
    case "parallelogram": {
      const s = Math.min(w * 0.25, h * 0.5);
      return inner(poly([[t + s, t], [w - t, t], [w - t - s, h - t], [t, h - t]]));
    }
    case "cylinder": {
      const e = n(cylinderCap(w, h));
      const rx = n((w - 4) / 2);
      return `<path d="M2 ${e}A${rx} ${e} 0 0 1 ${w - 2} ${e}L${w - 2} ${n(h - e)}A${rx} ${e} 0 0 1 2 ${n(h - e)}Z" ${common}/><path d="M2 ${e}A${rx} ${e} 0 0 0 ${w - 2} ${e}" ${common} fill="none"/>`;
    }
    case "cloud":
      return `<path d="${CLOUD}" transform="scale(${n(w / 100)} ${n(h / 60)})" vector-effect="non-scaling-stroke" ${common}/>`;
    case "star": {
      const points = [];
      for (let i = 0; i < 10; i++) {
        const angle = -Math.PI / 2 + (i * Math.PI) / 5;
        const r = i % 2 ? 0.42 : 1;
        points.push([w / 2 + Math.cos(angle) * (w / 2 - t) * r, h * 0.54 + Math.sin(angle) * (h * 0.54 - t) * r]);
      }
      return inner(poly(points));
    }
    case "bubble": {
      const r = Math.min(14, w / 6, h / 6);
      const body = h * 0.8;
      return `<path d="M${n(r + t)} ${t}H${n(w - r - t)}Q${w - t} ${t} ${w - t} ${n(r + t)}V${n(body - r)}Q${w - t} ${n(body)} ${n(w - r - t)} ${n(body)}H${n(w * 0.38)}L${n(w * 0.2)} ${h - t}L${n(w * 0.24)} ${n(body)}H${n(r + t)}Q${t} ${n(body)} ${t} ${n(body - r)}V${n(r + t)}Q${t} ${t} ${n(r + t)} ${t}Z" ${common}/>`;
    }
    default:
      return `<rect x="1" y="1" width="${w - 2}" height="${h - 2}" rx="10" ${common}/>`;
  }
}

const cylinderCap = (w, h) => Math.max(4, Math.min(h * 0.16, w * 0.25));

/**
 * Space to keep clear around the text, in pixels, so it stays inside the
 * outline. Shapes that existed before (rectangle, ellipse, diamond, triangle)
 * return null and keep their old layout.
 */
export function textInsets(kind, w, h) {
  const box = (top, right, bottom, left) => ({ top: Math.round(top), right: Math.round(right), bottom: Math.round(bottom), left: Math.round(left) });
  switch (kind) {
    case "round": {
      const m = Math.min(w, h) * 0.1;
      return box(m, m, m, m);
    }
    case "hexagon":
      return box(h * 0.08, w * 0.15, h * 0.08, w * 0.15);
    case "parallelogram": {
      const s = Math.min(w * 0.25, h * 0.5);
      return box(4, s + 4, 4, s + 4);
    }
    case "cylinder": {
      const e = cylinderCap(w, h);
      return box(e * 2 + 2, 8, e + 4, 8);
    }
    case "cloud":
      return box(h * 0.22, w * 0.16, h * 0.18, w * 0.16);
    case "star":
      return box(h * 0.38, w * 0.28, h * 0.18, w * 0.28);
    case "bubble":
      return box(8, w * 0.08, h * 0.2 + 6, w * 0.08);
    default:
      return null;
  }
}
