// Frames with paper: A4 "page" frames (ruled, grid, dots, graph), PDF import
// for annotating slides and papers, image insert, and print / save as PDF.
import { $, el, toast } from "./core.js";
import { addObject, objectList, state, strokeList, transact, uploadAsset } from "./doc.js";
import { drawAll, nodeFor, select } from "./objects.js";
import { paintStroke, strokeBounds, boxesTouch } from "./stroke.js";
import { centerOn, contentBounds, fitRect, shellRect } from "./view.js";

export const PAGE = { w: 794, h: 1123 }; // A4 at 96 dpi
const GAP = 48;

export const frames = () =>
  objectList()
    .filter((o) => o.type === "frame")
    .sort((a, b) => a.y - b.y || a.x - b.x);

/** Where the next paper frame goes: under the last one, or beside the content. */
function nextFrameSlot() {
  const existing = objectList().filter((o) => o.type === "frame" && o.props?.page);
  if (existing.length) {
    const last = existing.reduce((a, b) => (b.y + b.h > a.y + a.h ? b : a));
    return { x: last.x, y: last.y + last.h + GAP };
  }
  const bounds = contentBounds();
  if (!bounds) return { x: 0, y: 0 };
  return { x: Math.round(bounds.r + 120), y: Math.round(bounds.y) };
}

export function addFrame(paper = "ruled", { focus = true } = {}) {
  const slot = nextFrameSlot();
  const count = objectList().filter((o) => o.type === "frame" && o.props?.page).length;
  const page = addObject({ type: "frame", x: slot.x, y: slot.y, w: PAGE.w, h: PAGE.h, text: `Frame ${count + 1}`, props: { page: true, paper } });
  if (focus) fitRect({ x: page.x, y: page.y, r: page.x + page.w, b: page.y + Math.min(page.h, 700) }, 40, 1.2);
  return page;
}

export function goToFrame(frame) {
  const box = shellRect();
  // Paper frames fit by width and sit top-aligned, like a document.
  const zoom = Math.min(1.6, (box.width - 80) / frame.w, frame.props?.page ? Infinity : (box.height - 80) / frame.h);
  centerOn(frame.x + frame.w / 2, frame.y + Math.min(frame.h / 2, box.height / 2 / zoom - 20), zoom);
}

// ------------------------------------------------------------------ PDF import

let pdfjs = null;
async function loadPdfJs() {
  if (!pdfjs) {
    pdfjs = await import("../vendor/pdfjs/pdf.min.mjs?v=4.10.38");
    pdfjs.GlobalWorkerOptions.workerSrc = "vendor/pdfjs/pdf.worker.min.mjs?v=4.10.38";
  }
  return pdfjs;
}

export async function importPdf(file) {
  const boardId = state.board?.id;
  let lib;
  try {
    lib = await loadPdfJs();
  } catch (error) {
    toast(`PDF support unavailable: ${error.message}`, "bad");
    return;
  }
  const data = new Uint8Array(await file.arrayBuffer());
  let doc;
  try {
    doc = await lib.getDocument({ data }).promise;
  } catch (error) {
    toast(`Could not open that PDF: ${error.message}`, "bad");
    return;
  }
  const total = Math.min(doc.numPages, 200);
  const slot = nextFrameSlot();
  let y = slot.y;
  let first = null;
  const name = file.name.replace(/\.pdf$/i, "");
  for (let n = 1; n <= total; n += 1) {
    toast(`Importing ${name}: page ${n} of ${total}…`);
    const page = await doc.getPage(n);
    const pdfText = (await page.getTextContent()).items.map((item) => item.str || "").join(" ").slice(0, 100000);
    const base = page.getViewport({ scale: 1 });
    const scale = PAGE.w / base.width;
    const size = { w: Math.round(base.width * scale), h: Math.round(base.height * scale) };
    // Render at ~2× so text stays sharp when you zoom in to write.
    const renderScale = Math.min(2.5, 1800 / base.width);
    const viewport = page.getViewport({ scale: renderScale });
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    const context = canvas.getContext("2d");
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: context, viewport }).promise;
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.86));
    const src = await uploadAsset(blob);
    if (state.board?.id !== boardId) {
      await doc.destroy();
      toast("PDF import stopped because you switched boards. Frames already imported stay on the original board.", "warn");
      return;
    }
    transact(() => {
      const frame = addObject({ type: "frame", x: slot.x, y, w: size.w, h: size.h, text: total > 1 ? `${name} · ${n}` : name, props: { page: true, paper: "none", pdfText } });
      addObject({ type: "image", x: slot.x, y, w: size.w, h: size.h, z: -500 + n / 1000, text: `${name} page ${n}`, props: { src, locked: true, pdfPage: n } });
      first ??= frame;
    }, { join: slot }); // the whole file is one undo step
    y += size.h + GAP;
    page.cleanup();
  }
  if (first) goToFrame(first);
  await doc.destroy();
  toast(`Imported ${total} page${total === 1 ? "" : "s"} as frames. Pick the pen (P) to annotate`);
}

// ------------------------------------------------------------------ images

export async function insertImage(file, at) {
  if (!file.type.startsWith("image/")) return null;
  if (file.size > 25 * 1024 * 1024) {
    toast("That image is larger than 25 MB", "bad");
    return null;
  }
  const bitmap = await createImageBitmap(file).catch(() => null);
  const src = await uploadAsset(file);
  const w = Math.min(560, bitmap?.width ?? 320);
  const h = bitmap ? Math.round((w / bitmap.width) * bitmap.height) : 240;
  const obj = addObject({ type: "image", x: Math.round(at.x - w / 2), y: Math.round(at.y - h / 2), w, h, text: file.name, props: { src } });
  select([obj.id]);
  return obj;
}

// ------------------------------------------------------------------ printing

/**
 * Print paper frames (or, without any, every frame) one per sheet. The
 * browser's print dialog can save this as a PDF.
 */
export async function printFrames() {
  const all = frames();
  const targets = all.some((f) => f.props?.page) ? all.filter((f) => f.props?.page) : all;
  if (!targets.length) {
    const bounds = contentBounds();
    if (!bounds) { toast("Add something to the board before exporting it", "warn"); return; }
    targets.push({ id: "print-board", x: bounds.x - 24, y: bounds.y - 24, w: Math.max(1, bounds.r - bounds.x + 48), h: Math.max(1, bounds.b - bounds.y + 48), props: { paper: "none" } });
  }
  drawAll();
  const root = $("#printRoot");
  root.replaceChildren();
  const landscape = targets.every((f) => f.w > f.h);
  const style = el("style", { text: `@page { size: ${landscape ? "A4 landscape" : "A4"}; margin: 0; }` });
  root.append(style);
  for (const frame of targets) {
    const sheet = el("section", { class: "print-page", dataset: { paper: frame.props?.paper ?? "none" } });
    const scale = Math.min((landscape ? 1123 : 794) / frame.w, (landscape ? 794 : 1123) / frame.h);
    const inner = el("div", { class: "print-inner", style: `width:${frame.w}px;height:${frame.h}px;transform:scale(${scale})` });
    // Include the actual stationery, which is otherwise omitted with frames.
    inner.append(el("div", { class: "obj-frame page print-paper", dataset: { paper: frame.props?.paper ?? "none" } }, [el("div", { class: "frame-fill" })]));
    const area = { x: frame.x, y: frame.y, r: frame.x + frame.w, b: frame.y + frame.h };
    for (const obj of objectList()) {
      if (obj.id === frame.id || obj.type === "frame" || obj.type === "comment") continue;
      if (!(obj.x < area.r && obj.x + obj.w > area.x && obj.y < area.b && obj.y + obj.h > area.y)) continue;
      const node = nodeFor(obj.id);
      if (!node) continue;
      const copy = node.cloneNode(true);
      copy.classList.remove("away", "selected", "editing", "peer-selected");
      const dx = obj.x - frame.x;
      const dy = obj.y - frame.y;
      copy.style.transform = obj.type === "arrow" ? `translate(${dx - 24}px, ${dy - 24}px)` : `translate(${dx}px, ${dy}px)`;
      inner.append(copy);
    }
    // Ink is rasterised at print resolution for this page.
    const canvas = document.createElement("canvas");
    const dpi = 2.5;
    canvas.width = Math.round(frame.w * dpi);
    canvas.height = Math.round(frame.h * dpi);
    const context = canvas.getContext("2d");
    context.setTransform(dpi, 0, 0, dpi, -frame.x * dpi, -frame.y * dpi);
    const strokes = strokeList().filter((s) => boxesTouch(strokeBounds(s), area));
    for (const stroke of strokes.filter((s) => s.tool === "highlighter")) paintStroke(context, stroke);
    for (const stroke of strokes.filter((s) => s.tool !== "highlighter")) paintStroke(context, stroke);
    inner.append(el("img", { class: "print-ink", src: canvas.toDataURL("image/png"), alt: "" }));
    sheet.append(inner);
    root.append(sheet);
  }
  document.body.classList.add("printing");
  await Promise.all([...root.querySelectorAll("img")].map((img) => (img.complete ? null : new Promise((r) => (img.onload = img.onerror = r)))));
  const done = () => {
    document.body.classList.remove("printing");
    root.replaceChildren();
    window.removeEventListener("afterprint", done);
  };
  window.addEventListener("afterprint", done);
  window.print();
  setTimeout(() => {
    if (document.body.classList.contains("printing") && !matchMedia("print").matches) done();
  }, 1500);
}

