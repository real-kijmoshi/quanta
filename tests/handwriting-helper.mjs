// A test helper that writes with the real pen and circles the writing with the real lasso (mouse events,
// not code that edits the board), so handwriting tests go through the same path a person's hand does.
// Writes with the real pen: mouse events through the page, a simple single-stroke hand with wobble.
const G = {
  "0": [[[.35,0],[.1,.2],[.05,.5],[.1,.8],[.35,1],[.6,.8],[.65,.5],[.6,.2],[.35,0]]],
  "1": [[[.2,.25],[.45,0],[.45,1]]],
  "2": [[[.08,.25],[.25,.03],[.5,.03],[.65,.25],[.55,.5],[.08,1],[.7,1]]],
  "3": [[[.1,.1],[.5,0],[.65,.2],[.35,.48],[.65,.7],[.55,.95],[.1,.95]]],
  "4": [[[.55,1],[.55,0],[.05,.65],[.7,.65]]],
  "5": [[[.65,0],[.15,0],[.1,.45],[.45,.4],[.65,.6],[.55,.95],[.1,.95]]],
  "6": [[[.6,.05],[.3,.2],[.12,.6],[.2,.95],[.5,.98],[.65,.75],[.5,.5],[.2,.6]]],
  "7": [[[.05,.02],[.7,.02],[.3,1]]],
  "8": [[[.35,.5],[.12,.3],[.3,.02],[.55,.3],[.35,.5],[.12,.75],[.35,.98],[.6,.75],[.35,.5]]],
  "9": [[[.6,.4],[.4,.5],[.15,.3],[.3,.03],[.55,.15],[.62,.4],[.5,1]]],
  x: [[[.05,.4],[.65,1]], [[.65,.4],[.05,1]]],
  y: [[[.05,.4],[.35,1]], [[.65,.4],[.2,1.35]]],
  "+": [[[.05,.65],[.65,.65]], [[.35,.35],[.35,.95]]],
  "-": [[[.05,.65],[.65,.65]]],
  "=": [[[.05,.5],[.65,.5]], [[.05,.8],[.65,.8]]],
  "(": [[[.45,0],[.2,.5],[.45,1]]],
  ")": [[[.2,0],[.45,.5],[.2,1]]],
  "/": [[[.55,0],[.1,1]]],
  ".": [[[.3,.95],[.34,.98],[.3,1]]],
};
let seed = 7;
const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 - 0.5; };
function smooth(points) {
  const out = [];
  for (let i = 0; i < points.length - 1; i += 1) {
    const [p0, p1, p2, p3] = [points[Math.max(0, i - 1)], points[i], points[i + 1], points[Math.min(points.length - 1, i + 2)]];
    const n = Math.max(3, Math.ceil(Math.hypot(p2[0] - p1[0], p2[1] - p1[1]) / 5));
    for (let k = 0; k < n; k += 1) {
      const t = k / n, t2 = t * t, t3 = t2 * t;
      out.push([0, 1].map((d) => 0.5 * ((2 * p1[d]) + (-p0[d] + p2[d]) * t + (2 * p0[d] - 5 * p1[d] + 4 * p2[d] - p3[d]) * t2 + (-p0[d] + 3 * p1[d] - 3 * p2[d] + p3[d]) * t3)));
    }
  }
  out.push(points.at(-1));
  return out;
}
/** Draw `text` with the pen, left edge x, top y, digit height `size`. "^" lifts and shrinks the next character. */
export async function write(page, text, x, y, size = 60) {
  await page.keyboard.press("p");
  let cursor = x, sup = false;
  for (const ch of text) {
    if (ch === " ") { cursor += size * 0.3; continue; }
    if (ch === "^") { sup = true; continue; }
    const glyph = G[ch];
    if (!glyph) throw new Error(`no glyph for ${ch}`);
    const s = sup ? size * 0.5 : size;
    const top = sup ? y - size * 0.25 : y;
    const tilt = rnd() * 0.08;
    for (const stroke of glyph) {
      const pts = smooth(stroke).map(([gx, gy]) => [cursor + gx * s * 0.8 + rnd() * s * 0.03 + gy * s * tilt, top + gy * s + rnd() * s * 0.03]);
      await page.mouse.move(...pts[0]);
      await page.mouse.down();
      for (const p of pts.slice(1)) await page.mouse.move(...p);
      await page.mouse.up();
    }
    cursor += s * (ch === "." ? 0.4 : 0.85);
    sup = false;
  }
  return { x, y: y - size * 0.3, r: cursor, b: y + size * 1.4 };
}
/** Lasso a rectangle round the writing with the real lasso tool. */
export async function lassoAround(page, box, pad = 25) {
  await page.keyboard.press("l");
  const { x, y, r, b } = { x: box.x - pad, y: box.y - pad, r: box.r + pad, b: box.b + pad };
  const path = [[x, y], [(x + r) / 2, y - 6], [r, y], [r + 6, (y + b) / 2], [r, b], [(x + r) / 2, b + 6], [x, b], [x - 6, (y + b) / 2], [x, y + 4]];
  await page.mouse.move(...path[0]);
  await page.mouse.down();
  for (const [a, c] of path.slice(1)) await page.mouse.move(a, c, { steps: 6 });
  await page.mouse.up();
}

/** Wait until a check in the page holds. page.waitForFunction takes the promise of an async check for a yes. */
export async function until(page, check, arg, { timeout = 20000 } = {}) {
  const end = Date.now() + timeout;
  while (!(await page.evaluate(check, arg))) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${check}`);
    await page.waitForTimeout(40);
  }
}
