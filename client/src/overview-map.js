// The overview paints content only while open. Panning moves a separate outline.
import { $, app, el, emit, on } from "./core.js";
import { objectList, strokeList } from "./doc.js";
import { centerOn, contentBounds, fitBoard, setZoom, view, viewportWorldRect, zoomBy } from "./view.js";

export function mapProjection(bounds, width, height) {
  const scale = Math.min((width - 20) / Math.max(1, bounds.r - bounds.x),
    (height - 20) / Math.max(1, bounds.b - bounds.y));
  const dx = (width - (bounds.r + bounds.x) * scale) / 2;
  const dy = (height - (bounds.b + bounds.y) * scale) / 2;
  return {
    scale, width, height,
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
  let projection, drag;
  const action = (label, text, run) => el("button", {
    type: "button", title: label, "aria-label": label, text,
    onclick: () => { takeControl(); run(); },
  });
  const zoom = action("Reset board zoom to 100%", "", () => setZoom(1));
  const status = el("span", { class: "map-position", id: "mapPosition" });
  map.setAttribute("aria-describedby", status.id);
  map.after(el("div", { class: "map-controls", role: "group", "aria-label": "Board map controls" }, [
    status, action("Zoom out on board", "−", () => zoomBy(1 / 1.2)), zoom,
    action("Zoom in on board", "+", () => zoomBy(1.2)), action("Fit board in view", "Fit", fitBoard),
  ]));

  function updateOutline() {
    if (panel.hidden || map.hidden || !projection) return;
    const rect = viewportWorldRect();
    const p = projection;
    const left = p.x(rect.x), right = p.x(rect.r), top = p.y(rect.y), bottom = p.y(rect.b);
    const { width, height } = p;
    const outside = right < 0 || left > width || bottom < 0 || top > height;
    const covers = left <= 0 && right >= width && top <= 0 && bottom >= height;
    const label = outside ? "Outside map" : covers ? "Full map" : "Current view";
    if (status.textContent !== label) status.textContent = label;
    const percent = Math.round(view.zoom * 100) + "%";
    if (zoom.textContent !== percent) {
      zoom.textContent = percent;
      zoom.setAttribute("aria-label", "Zoom " + percent + ", reset board zoom to 100%");
    }
    // Clip oversized outlines and keep tiny or distant viewports visible at the edge.
    function extent(start, end, limit) {
      const clipped = Math.min(limit, end) - Math.max(0, start);
      const size = outside ? 10 : Math.max(8, clipped);
      const origin = size > clipped ? (start + end - size) / 2 : start;
      return [Math.max(0, Math.min(limit - size, origin)), size];
    }
    const [x, w] = extent(left, right, width);
    const [y, h] = extent(top, bottom, height);
    outline.classList.toggle("off-map", outside);
    Object.assign(outline.style, {
      left: x + "px", top: y + "px",
      width: w + "px", height: h + "px",
    });
  }

  function paint() {
    if (panel.hidden || drag) return;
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
    const fill = colors.getPropertyValue("--line-strong");
    const palette = new Map(["yellow", "pink", "green", "purple", "blue"].map(name =>
      [name, colors.getPropertyValue("--note-" + name)]));
    for (const obj of objects) {
      const rect = [p.x(obj.x), p.y(obj.y), Math.max(2, obj.w * p.scale), Math.max(2, obj.h * p.scale)];
      if (obj.type === "arrow") {
        const [x, y, w, h] = rect;
        ctx.beginPath();
        ctx.moveTo(x + (obj.props?.flip?.x ? w : 0), y + (obj.props?.flip?.y ? h : 0));
        ctx.lineTo(x + (obj.props?.flip?.x ? 0 : w), y + (obj.props?.flip?.y ? 0 : h));
        ctx.stroke();
        continue;
      }
      if (obj.type !== "frame") {
        ctx.fillStyle = palette.get(obj.props?.color) || fill;
        ctx.fillRect(...rect);
      }
      if (obj.type === "frame" || (rect[2] > 6 && rect[3] > 6)) ctx.strokeRect(...rect);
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

  function takeControl() {
    if (!app.following) return;
    app.following = null;
    emit("follow", null);
  }

  function moveTo(event) {
    const rect = canvas.getBoundingClientRect();
    const x = Math.max(0, Math.min(rect.width, event.clientX - rect.left));
    const y = Math.max(0, Math.min(rect.height, event.clientY - rect.top));
    takeControl();
    centerOn(...projection.world(x, y));
  }

  map.onpointerdown = event => {
    if (!projection || event.button !== 0 || drag) return;
    map.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false };
  };
  map.onpointermove = event => {
    if (drag?.id !== event.pointerId) return;
    if (!drag.moved && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 4) return;
    drag.moved = true;
    moveTo(event);
  };
  map.onpointerup = event => {
    if (drag?.id !== event.pointerId) return;
    const moved = drag.moved;
    drag = null;
    moveTo(event);
    if (moved) paint();
    else {
      close();
      $("#canvasShell").focus({ preventScroll: true });
    }
  };
  map.onlostpointercapture = event => {
    if (drag?.id === event.pointerId) { drag = null; paint(); }
  };
  map.onclick = event => {
    if (event.detail !== 0) return;
    takeControl();
    fitBoard();
    close();
    $("#canvasShell").focus({ preventScroll: true });
  };
  map.onkeydown = event => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
    if (!step && !["+", "=", "-"].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    takeControl();
    if (!step) return zoomBy(event.key === "-" ? 1 / 1.2 : 1.2);
    const { x, y, r, b } = viewportWorldRect();
    centerOn((x + r) / 2 + step[0] * (r - x) / 4, (y + b) / 2 + step[1] * (b - y) / 4);
  };
  new ResizeObserver(paint).observe(map);
  on("view", updateOutline);
  on("theme", paint);
  return paint;
}
