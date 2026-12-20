import { $, app, el, emit } from "./core.js";
import { addObject, state, transact } from "./doc.js";
import { routeArrow } from "./arrows.js";
import { clearInkSelection } from "./ink.js";
import { select } from "./objects.js";
import { setMode } from "./canvas.js";
import { contentBounds, fitRect } from "./view.js";
import { rememberView } from "./saved-views.js";
import { closeModal, createDialog, openModal } from "./dialog.js";
import { outlineLayout } from "./outline-layout.js";
import { renderOutlinePreview } from "./outline-preview.js";

const example = "Field trip\n  Before\n    Pick a route\n    Check the weather\n  On the day\n    Meet at the station\n    Take photos\n  After\n    Share notes";

function insertMap(nodes) {
  const bounds = contentBounds();
  const x = (bounds?.r ?? -120) + 120;
  const y = bounds?.y ?? 0;
  const cards = [];
  const colours = ["blue", "green", "pink", "plain"];
  let branch = 0;
  transact(() => {
    for (const node of nodes) {
      const parent = cards[node.parent];
      const color = !parent ? "yellow" : parent.props.color === "yellow"
        ? colours[branch++ % colours.length] : parent.props.color;
      const card = addObject({ type: "note", text: node.text, x: x + node.x, y: y + node.y,
        w: node.w, h: node.h, props: { color } });
      cards.push(card);
      if (parent) {
        const props = { from: parent.id, to: card.id, head: "end" };
        const geometry = routeArrow({ x: 0, y: 0, w: 0, h: 0, props });
        addObject({ type: "arrow", ...geometry });
      }
    }
  });
  if (app.following) {
    app.following = null;
    emit("follow", null);
  }
  rememberView();
  clearInkSelection();
  setMode("select");
  select(cards.map(card => card.id));
  fitRect(contentBounds(cards, []), 96, 1.1);
  $("#canvasShell").focus({ preventScroll: true });
}

export function openOutline() {
  const boardId = state.board?.id;
  if (!boardId) return;
  const dialog = createDialog({ title: "Mind map from outline", className: "outline-dialog" });
  const input = el("textarea", { class: "folder-input", rows: 7, placeholder: example,
    "aria-label": "Outline", maxlength: 30000, spellcheck: "true" });
  const preview = el("div", { class: "outline-preview" });
  const status = el("p", { class: "outline-status", role: "status" });
  const sample = el("button", { class: "ghost-btn", type: "button", text: "Try example", onclick: () => {
    input.value = example;
    update();
    input.focus();
    input.select();
  } });
  let nodes = [];
  const submit = el("button", { class: "solid-btn", type: "button", text: "Create mind map", onclick: () => {
    if (boardId !== state.board?.id) return closeModal(dialog);
    if (!nodes.length) return;
    closeModal(dialog);
    insertMap(nodes);
  } });
  function update() {
    sample.hidden = Boolean(input.value.trim());
    try {
      status.setAttribute("role", "status");
      nodes = sample.hidden ? outlineLayout(input.value) : [];
      status.textContent = nodes.length ? nodes.length + " cards · " + nodes.filter(n => n.parent != null).length + " connectors" : "Paste a list or try the example.";
    } catch (error) {
      nodes = [];
      status.setAttribute("role", "alert");
      status.textContent = error.message;
    }
    submit.disabled = !nodes.length;
    preview.hidden = !nodes.length;
    if (nodes.length) renderOutlinePreview(preview, nodes);
  }
  input.oninput = update;
  input.onkeydown = event => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing) {
      event.preventDefault();
      submit.click();
    }
  };
  dialog.append(el("p", { class: "hint", text: "One idea per line. Indent branches with spaces or tabs. Create up to 100 editable cards in one undo step." }),
    input, preview, status, el("div", { class: "outline-actions" }, [sample, submit]));
  openModal(dialog, { focus: input });
  update();
}
