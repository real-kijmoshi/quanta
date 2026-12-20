// Notebook features: A4 pages with paper (ruled, grid, dots, graph), PDF import
// for annotating lecture slides and papers, printing / saving pages as PDF,
// and starter templates for new boards.
import { $, el, toast, uid } from "./core.js";
import { addObject, objectList, state, strokeList, transact, uploadAsset } from "./doc.js";
import { nodeFor, select } from "./objects.js";
import { paintStroke, strokeBounds, boxesTouch } from "./stroke.js";
import { centerOn, contentBounds, fitRect, shellRect, view } from "./view.js";

export const PAGE = { w: 794, h: 1123 }; // A4 at 96 dpi
const GAP = 48;

export const pages = () =>
  objectList()
    .filter((o) => o.type === "frame")
    .sort((a, b) => (a.props?.page && b.props?.page ? a.y - b.y || a.x - b.x : a.y - b.y || a.x - b.x));

/** Where the next page goes: under the last page, or beside the content. */
function nextPageSlot() {
  const existing = objectList().filter((o) => o.type === "frame" && o.props?.page);
  if (existing.length) {
    const last = existing.reduce((a, b) => (b.y + b.h > a.y + a.h ? b : a));
    return { x: last.x, y: last.y + last.h + GAP };
  }
  const bounds = contentBounds();
  if (!bounds) return { x: 0, y: 0 };
  return { x: Math.round(bounds.r + 120), y: Math.round(bounds.y) };
}

export function addPage(paper = "ruled", { focus = true } = {}) {
  const slot = nextPageSlot();
  const count = objectList().filter((o) => o.type === "frame" && o.props?.page).length;
  const page = addObject({ type: "frame", x: slot.x, y: slot.y, w: PAGE.w, h: PAGE.h, text: `Page ${count + 1}`, props: { page: true, paper } });
  if (focus) fitRect({ x: page.x, y: page.y, r: page.x + page.w, b: page.y + Math.min(page.h, 700) }, 40, 1.2);
  return page;
}

export function goToPage(frame) {
  const box = shellRect();
  // Fit the page width, top-aligned, like a notebook app.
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

const importingBoards = new Set();

async function renderPdfPage(page) {
  // Some PDFs have broken text streams but still render correctly.
  let pdfText = "", extractionFailed = false;
  try {
    pdfText = (await page.getTextContent()).items.map(item => item.str || "").join(" ").slice(0, 100000);
  } catch {
    extractionFailed = true;
  }
  const base = page.getViewport({ scale: 1 });
  if (!(base.width > 0 && base.height > 0)) throw new Error("Invalid page dimensions.");
  const height = Math.max(1, Math.round(base.height * PAGE.w / base.width));
  // Cap both axes so unusually tall pages cannot exhaust the canvas.
  const viewport = page.getViewport({ scale: Math.min(2.5, 1800 / base.width, 4096 / base.height) });
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(viewport.width));
  canvas.height = Math.max(1, Math.round(viewport.height));
  const context = canvas.getContext("2d");
  if (!context) throw new Error("The browser could not allocate a page preview.");
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: context, viewport }).promise;
  const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", 0.86));
  if (!blob) throw new Error("The browser could not save the page image.");
  return { blob, height, pdfText, extractionFailed };
}

export async function importPdf(file) {
  const boardId = state.board?.id;
  if (!boardId) return toast("Open a board before importing a PDF.", "warn");
  if (importingBoards.has(boardId)) return toast("A PDF is already being imported into this board. Wait for it to finish.", "warn");
  importingBoards.add(boardId);
  let task, doc, first;
  let imported = 0, missingText = 0;
  const name = file.name.replace(/\.pdf$/i, "");
  const changed = () => {
    if (state.board?.id === boardId) return false;
    toast("PDF import stopped because the board changed." + (imported ? " Imported pages remain on the original board." : ""), "warn");
    return true;
  };
  try {
    toast(`Opening ${file.name}…`);
    const lib = await loadPdfJs();
    const data = new Uint8Array(await file.arrayBuffer());
    if (changed()) return;
    task = lib.getDocument({ data });
    doc = await task.promise;
    if (changed()) return;
    const total = Math.min(doc.numPages, 200);
    const slot = nextPageSlot();
    let y = slot.y;
    for (let n = 1; n <= total; n += 1) {
      toast(`Importing ${name}: page ${n} of ${total}…`);
      const page = await doc.getPage(n);
      try {
        if (changed()) return;
        const { blob, height, pdfText, extractionFailed } = await renderPdfPage(page);
        if (changed()) return;
        const src = await uploadAsset(blob);
        if (changed()) return;
        const bounds = { x: slot.x, y, w: PAGE.w, h: height };
        transact(() => {
          const frame = addObject({ type: "frame", ...bounds, text: total > 1 ? `${name} · ${n}` : name, props: { page: true, paper: "none", pdfText } });
          addObject({ type: "image", ...bounds, z: -500 + n / 1000, text: `${name} page ${n}`, props: { src, locked: true, pdfPage: n } });
          first ??= frame;
        });
        imported++;
        if (extractionFailed) missingText++;
        y += height + GAP;
      } finally {
        page.cleanup();
      }
    }
    if (first) goToPage(first);
    const summary = total < doc.numPages
      ? `Imported the first ${total} of ${doc.numPages} pages. Split the PDF to import the rest.`
      : `Imported ${total} page${total === 1 ? "" : "s"}.`;
    const detail = missingText ? ` Text extraction failed on ${missingText} page${missingText === 1 ? "" : "s"}.` : " Press P to annotate.";
    toast(summary + detail, missingText || total < doc.numPages ? "warn" : "");
  } catch (error) {
    if (changed()) return;
    if (first) goToPage(first);
    const reason = error?.name === "PasswordException" ? "Choose an unlocked copy of the PDF." : error?.message || "Please try another PDF.";
    const progress = doc ? `Stopped at page ${imported + 1}. ${imported} imported.` : "Could not open that PDF.";
    toast(`${progress} ${reason}`, "bad");
  } finally {
    importingBoards.delete(boardId);
    try { await (doc ?? task)?.destroy(); } catch { /* The worker may already be gone. */ }
  }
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
 * Print pages (or, without pages, every frame) one per sheet. The browser's
 * print dialog can save this as a PDF.
 */
export async function printPages() {
  const frames = pages();
  const targets = frames.some((f) => f.props?.page) ? frames.filter((f) => f.props?.page) : frames;
  if (!targets.length) {
    const bounds = contentBounds();
    if (!bounds) { toast("Add something to the board before exporting it", "warn"); return; }
    targets.push({ id: "print-board", x: bounds.x - 24, y: bounds.y - 24, w: Math.max(1, bounds.r - bounds.x + 48), h: Math.max(1, bounds.b - bounds.y + 48), props: { paper: "none" } });
  }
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
      copy.classList.remove("selected", "editing", "peer-selected");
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

// ----------------------------------------------------------------- templates

function obj(type, x, y, w, h, text = "", props = {}) {
  const now = Date.now();
  return { id: uid(type.slice(0, 2)), type, x, y, w, h, z: type === "frame" ? -1000 : 1, text, props, author: "", createdAt: now, updatedAt: now };
}

// Paper templates stay empty. Example activities are separate, labelled choices.
const notebookPages = (paper, count = 3) =>
  Array.from({ length: count }, (_, i) => obj("frame", 0, i * (PAGE.h + GAP), PAGE.w, PAGE.h, `Page ${i + 1}`, { page: true, paper }));

function activityExample(study) {
  const entries = study ? [
    ["A coffee, please", "Un café, por favor"], ["With milk", "Con leche"], ["Without sugar", "Sin azúcar"],
    ["A glass of water", "Un vaso de agua"], ["How much is it?", "¿Cuánto cuesta?"], ["The bill, please", "La cuenta, por favor"],
  ] : [
    ["Outdoor cinema"], ["Potluck picnic"], ["Board game night"],
    ["Photo walk"], ["Cooking class"], ["Book swap"],
  ];
  const title = study ? "Spanish at the café" : "Choose our next team activity";
  const objects = [obj("frame", 0, 0, 990, 550, title)];
  entries.forEach(([question, answer], i) => {
    const props = { color: ["yellow", "green", "blue", "pink", "plain", "yellow"][i] };
    if (study) props.studyCard = { question, answer };
    objects.push(obj("note", 45 + (i % 3) * 310, 60 + Math.floor(i / 3) * 235,
      280, 200, study ? `**${question}**\n\n${answer}` : question, props));
  });
  return { background: "dots", objects };
}

export const TEMPLATES = [
  { id: "blank", name: "Blank board", hint: "Infinite canvas", build: () => ({ objects: [], background: "dots" }) },
  { id: "notebook", name: "Notebook", hint: "Ruled pages", build: () => ({ background: "blank", objects: notebookPages("ruled") }) },
  { id: "math", name: "Math notebook", hint: "Graph-paper pages", build: () => ({ background: "blank", objects: notebookPages("graph") }) },
  { id: "physics", name: "Physics notebook", hint: "Grid pages", build: () => ({ background: "blank", objects: notebookPages("grid") }) },
  { id: "dots", name: "Dotted notebook", hint: "Dot-grid pages", build: () => ({ background: "blank", objects: notebookPages("dots") }) },
  { id: "cornell", name: "Lecture notes", hint: "Cornell pages", build: () => ({ background: "blank", objects: notebookPages("cornell") }) },
  { id: "cafe", name: "Spanish at the café", hint: "Example · 6 flashcards", build: () => activityExample(true) },
  { id: "team", name: "Team activity vote", hint: "Example · 6 ideas", build: () => activityExample(false) },
  { id: "code", name: "Code scratchpad", hint: "One empty Python card", build: () => ({ background: "dots", objects: [obj("code", 0, 0, 560, 320, "", { lang: "python" })] }) },
];

export function templateDoc(id) {
  const template = TEMPLATES.find((t) => t.id === id) ?? TEMPLATES[0];
  const built = template.build();
  const objects = {};
  built.objects.forEach((o, i) => {
    o.z = o.type === "frame" ? -1000 + i : i + 1;
    objects[o.id] = o;
  });
  return { objects, strokes: {}, settings: { background: built.background } };
}

export { view };
