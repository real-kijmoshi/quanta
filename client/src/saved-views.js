import { $, app, el, emit, on, prefs, setPrefs, uid } from "./core.js";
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

// Keep deliberate jumps separate from document undo and continuous pan gestures.
const past = [], future = [];
on("board:opened", () => { past.length = future.length = 0; });

export function rememberView() {
  const pos = currentPosition();
  const last = past.at(-1);
  if (!last || last.x !== pos.x || last.y !== pos.y || last.zoom !== pos.zoom) {
    past.push(pos);
    if (past.length > 50) past.shift();
  }
  future.length = 0;
  emit("view:jump");
}

export function canNavigateView(forward = false) {
  return (forward ? future : past).length > 0;
}

export function navigateView(forward = false) {
  if (!state.board || !canNavigateView(forward)) return;
  const target = (forward ? future : past).pop();
  (forward ? past : future).push(currentPosition());
  emit("view:jump");
  moveTo(target);
}

export function visitView(boardId, saved) {
  if (state.board?.id !== boardId) return;
  rememberView();
  moveTo(saved);
}

function moveTo(saved) {
  if (app.following) {
    app.following = null;
    emit("follow", null);
  }
  centerOn(saved.x, saved.y, saved.zoom);
  $("#canvasShell").focus({ preventScroll: true });
}

function currentPosition() {
  const rect = viewportWorldRect();
  return { x: (rect.x + rect.r) / 2, y: (rect.y + rect.b) / 2, zoom: view.zoom };
}

export function openSavedViews(confirmAction) {
  if (!state.board) return;
  const boardId = state.board.id;
  const box = createDialog({ title: "Saved views", className: "narrow saved-views" });
  const list = el("div", { class: "view-list" });
  const name = el("input", { class: "text-input", "aria-label": "View name", maxlength: "64", placeholder: "Name this view", required: true });
  const save = el("button", { class: "solid-btn", type: "submit", text: "Save view" });
  const message = el("p", { class: "hint", role: "status" });
  const tip = el("p", { class: "hint", text: "Views are stored in this browser for this board. Update replaces a saved position and zoom with your current view." });
  let editing = null;
  function feedback(text, error = false) {
    message.textContent = text;
    message.classList.toggle("error", error);
  }
  function sameBoard() {
    if (state.board?.id === boardId) return true;
    feedback("The board changed. Close this dialog and reopen Saved views.", true);
    return false;
  }

  function reset() {
    editing = null;
    name.removeAttribute("aria-invalid");
    name.value = "";
    save.textContent = "Save view";
    cancel.hidden = true;
  }
  const cancel = el("button", { class: "ghost-btn", type: "button", text: "Cancel rename", hidden: true, onclick: () => { reset(); feedback("Rename cancelled."); name.focus(); } });
  function write(entries, notice) {
    if (!sameBoard()) return false;
    setPrefs(key(boardId), entries);
    if (JSON.stringify(savedViews(boardId)) !== JSON.stringify(entries)) {
      feedback("Could not save changes. Check browser storage.", true);
      return false;
    }
    reset();
    render();
    feedback(notice);
    name.focus();
    return true;
  }

  function modify(entry, patch) {
    const entries = savedViews(boardId);
    const latest = entries.find(v => v.id === entry.id);
    // Another tab may have edited or removed this view during confirmation.
    if (!latest || JSON.stringify(latest) !== JSON.stringify(entry)) {
      reset();
      render();
      feedback("This view changed in another tab. Check the refreshed list.", true);
      name.focus();
      return;
    }
    if (!patch) return write(entries.filter(v => v.id !== entry.id), `Removed “${entry.name}”.`);
    const notice = patch.name
      ? `Renamed to “${patch.name}”.`
      : `Updated “${entry.name}” to ${Math.round(patch.zoom * 100)}%.`;
    write(entries.map(v => v.id === entry.id ? { ...v, ...patch } : v), notice);
  }

  function render() {
    const entries = savedViews(boardId);
    feedback(entries.length ? "Select a view to open it." : "Name the current view to save it.");
    list.replaceChildren(...entries.map(entry => el("div", { class: "view-row" }, [
      el("button", { class: "open-view", type: "button", title: entry.name, onclick: () => {
        if (!sameBoard()) return;
        closeModal(box);
        visitView(boardId, entry);
      } }, [icon("fit"), el("span", { text: entry.name }), el("small", { text: Math.round(entry.zoom * 100) + "%" })]),
      el("button", { class: "update-view", type: "button", text: "Update", "aria-label": `Update ${entry.name} to current view`, onclick: () => {
        if (!sameBoard()) return;
        const position = currentPosition();
        confirmAction("Update saved view?", `Replace the position and zoom of “${entry.name}” with your current view at ${Math.round(position.zoom * 100)}%?`,
          () => modify(entry, position), "Update");
      } }),
      el("button", { class: "icon-btn", type: "button", "aria-label": `Rename ${entry.name}`, title: "Rename", onclick: () => {
        editing = entry;
        feedback(`Renaming “${entry.name}”.`);
        name.value = entry.name;
        save.textContent = "Rename";
        cancel.hidden = false;
        name.focus();
        name.select();
      } }, [icon("edit")]),
      el("button", { class: "icon-btn danger", type: "button", "aria-label": `Remove ${entry.name}`, title: "Remove", onclick: () =>
        confirmAction("Remove saved view?", `Remove “${entry.name}” from this browser? The board content stays in place.`,
          () => modify(entry, null), "Remove") }, [icon("trash")]),
    ])));
  }

  const form = el("form", { class: "view-form" }, [name, save, cancel]);
  form.onsubmit = event => {
    event.preventDefault();
    const label = name.value.trim();
    if (!sameBoard()) return;
    if (!label) {
      feedback("Enter a name for this view.", true);
      name.setAttribute("aria-invalid", "true");
      name.focus();
      return;
    }
    const entries = savedViews(boardId);
    if (entries.some(v => v.id !== editing?.id && v.name.toLowerCase() === label.toLowerCase())) {
      feedback("Choose a different name for this view.", true);
      name.setAttribute("aria-invalid", "true");
      name.select();
      return;
    }
    if (editing) modify(editing, { name: label });
    else write([{ id: uid("view"), name: label, ...currentPosition() }, ...entries], `Saved “${label}”.`);
  };
  name.addEventListener("input", () => name.removeAttribute("aria-invalid"));
  box.append(form, message, list, tip);
  render();
  openModal(box, { focus: name });
}
