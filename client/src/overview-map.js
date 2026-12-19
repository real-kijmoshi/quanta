// The overview paints content only while open. Panning moves a separate outline.
import { $, on } from "./core.js";
import { objectList, strokeList } from "./doc.js";
import { centerOn, contentBounds, fitBoard, viewportWorldRect } from "./view.js";

export function mapProjection(bounds, width, height) {
  const scale = Math.min((width - 20) / Math.max(1, bounds.r - bounds.x),
    (height - 20) / Math.max(1, bounds.b - bounds.y));
  const dx = (width - (bounds.r + bounds.x) * scale) / 2;
  const dy = (height - (bounds.b + bounds.y) * scale) / 2;
  return {
    scale,
    x: value => dx + value * scale,
    y: value => dy + value * scale,
    world: (x, y) => [(x - dx) / scale, (y - dy) / scale],
  };
}

export function mountOverviewMap(close) {
  const panel = $("#overviewPanel");
  const map = $("#overviewMap");
  const canvas = map.querySelector("canvas");
  const outline = map.querySelector("span");
  let projection;

  function updateOutline() {
    if (panel.hidden || map.hidden || !projection) return;
    const rect = viewportWorldRect();
    const p = projection;
    Object.assign(outline.style, {
      left: p.x(rect.x) + "px", top: p.y(rect.y) + "px",
      width: (rect.r - rect.x) * p.scale + "px", height: (rect.b - rect.y) * p.scale + "px",
    });
  }

  function paint() {
    if (panel.hidden) return;
    const objects = objectList(), strokes = strokeList();
    const bounds = contentBounds(objects, strokes);
    map.hidden = !bounds;
    if (!bounds || !map.clientWidth || !map.clientHeight) return;
    const width = map.clientWidth, height = map.clientHeight;
    const p = projection = mapProjection(bounds, width, height);
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = width * ratio;
    canvas.height = height * ratio;
    const ctx = canvas.getContext("2d");
    ctx.scale(ratio, ratio);
    const colors = getComputedStyle(map);
    ctx.strokeStyle = colors.getPropertyValue("--muted");
    ctx.fillStyle = colors.getPropertyValue("--blue");
    for (const obj of objects) {
      const rect = [p.x(obj.x), p.y(obj.y), Math.max(2, obj.w * p.scale), Math.max(2, obj.h * p.scale)];
      if (obj.type === "frame") ctx.strokeRect(...rect);
      else if (obj.type !== "arrow") ctx.fillRect(...rect);
    }
    ctx.strokeStyle = colors.getPropertyValue("--ink");
    ctx.lineCap = "round";
    ctx.beginPath();
    let batch = 0;
    for (const stroke of strokes) {
      const points = stroke.points;
      if (!points?.length) continue;
      ctx.moveTo(p.x(points[0][0]), p.y(points[0][1]));
      const step = Math.max(1, Math.ceil(points.length / 300));
      for (let i = 1; i < points.length; i += step) ctx.lineTo(p.x(points[i][0]), p.y(points[i][1]));
      const last = points.at(-1);
      ctx.lineTo(p.x(last[0]), p.y(last[1]));
      if (++batch % 256 === 0) { ctx.stroke(); ctx.beginPath(); }
    }
    ctx.stroke();
    updateOutline();
  }

  map.onclick = event => {
    if (!projection) return;
    const rect = canvas.getBoundingClientRect();
    if (event.detail === 0) fitBoard();
    else centerOn(...projection.world(event.clientX - rect.left, event.clientY - rect.top));
    close();
    $("#canvasShell").focus({ preventScroll: true });
  };
  new ResizeObserver(paint).observe(map);
  on("view", updateOutline);
  on("theme", paint);
  return paint;
}
