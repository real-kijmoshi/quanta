import { $, app, el, emit, prefs, setPrefs, uid } from "./core.js";
import { state } from "./doc.js";
import { centerOn, view, viewportWorldRect } from "./view.js";
import { closeModal, createDialog, openModal } from "./dialog.js";
import { icon } from "./icons.js";

const key = boardId => `savedViews:${boardId}`;

export function savedViews(boardId) {
  const values = prefs(key(boardId), []);
  return Array.isArray(values) ? values.filter(v => v && typeof v.id === "string" &&
    typeof v.name === "string" && [v.x, v.y, v.zoom].every(Number.isFinite) && v.zoom > 0) : [];
}

export function visitView(boardId, saved) {
  if (state.board?.id !== boardId) return;
  if (app.following) {
    app.following = null;
    emit("follow", null);
  }
  centerOn(saved.x, saved.y, saved.zoom);
  $("#canvasShell").focus({ preventScroll: true });
}

export function openSavedViews(confirmRemove) {
  if (!state.board) return;
  const boardId = state.board.id;
  const box = createDialog({ title: "Saved views", className: "narrow saved-views" });
  const list = el("div", { class: "view-list" });
  const name = el("input", { class: "text-input", "aria-label": "View name", maxlength: "64", placeholder: "Name this view", required: true });
  const save = el("button", { class: "solid-btn", type: "submit", text: "Save view" });
  const message = el("p", { class: "hint", role: "status" });
  let editing = null;

  function reset() {
    editing = null;
    name.value = "";
    save.textContent = "Save view";
    cancel.hidden = true;
  }
  const cancel = el("button", { class: "ghost-btn", type: "button", text: "Cancel rename", hidden: true, onclick: () => { reset(); name.focus(); } });
  function write(entries) {
    setPrefs(key(boardId), entries);
    if (JSON.stringify(savedViews(boardId)) !== JSON.stringify(entries)) {
      message.textContent = "Could not save changes. Check browser storage.";
      return false;
    }
    reset();
    render();
    name.focus();
    return true;
  }

  function render() {
    const entries = savedViews(boardId);
    message.textContent = entries.length ? "Saved in this browser for this board." : "Save the current position and zoom in this browser.";
    list.replaceChildren(...entries.map(entry => el("div", { class: "view-row" }, [
      el("button", { class: "open-view", type: "button", onclick: () => {
        closeModal(box);
        visitView(boardId, entry);
      } }, [icon("fit"), el("span", { text: entry.name }), el("small", { text: Math.round(entry.zoom * 100) + "%" })]),
      el("button", { class: "icon-btn", type: "button", "aria-label": `Rename ${entry.name}`, title: "Rename", onclick: () => {
        editing = entry.id;
        name.value = entry.name;
        save.textContent = "Rename";
        cancel.hidden = false;
        name.focus();
        name.select();
      } }, [icon("edit")]),
      el("button", { class: "icon-btn danger", type: "button", "aria-label": `Remove ${entry.name}`, title: "Remove", onclick: () =>
        confirmRemove("Remove saved view?", `Remove “${entry.name}” from this browser? The board content stays in place.`,
          () => write(savedViews(boardId).filter(v => v.id !== entry.id)), "Remove") }, [icon("trash")]),
    ])));
  }

  const form = el("form", { class: "view-form" }, [name, save, cancel]);
  form.onsubmit = event => {
    event.preventDefault();
    const label = name.value.trim();
    if (!label || state.board?.id !== boardId) return;
    const entries = savedViews(boardId);
    if (entries.some(v => v.id !== editing && v.name.toLowerCase() === label.toLowerCase())) {
      message.textContent = "Choose a different name for this view.";
      name.select();
      return;
    }
    if (editing) write(entries.map(v => v.id === editing ? { ...v, name: label } : v));
    else {
      const rect = viewportWorldRect();
      write([{ id: uid("view"), name: label, x: (rect.x + rect.r) / 2, y: (rect.y + rect.b) / 2, zoom: view.zoom }, ...entries]);
    }
  };
  box.append(form, message, list);
  render();
  openModal(box, { focus: name });
}
