// Screens for the joining side: the short name prompt over a board, and clear
// full-page notices when a link is gone, the server is off, or a connection
// dropped. Also the small "View only" label for read-only guests.

import { $, el, on, relativeTime, setIdentity, setPrefs, uid } from "./core.js";
import { api, loadWorkspace, openBoard, state } from "./doc.js";
import { closeModal, createDialog, openModal } from "./dialog.js";
import { restoreView } from "./view.js";

/** Open the most recent board (or make one) after the current one went away. */
export async function openDefaultBoard() {
  let board = await openBoard(state.workspace.boards[0]?.id);
  if (!board) {
    await loadWorkspace();
    board = await openBoard(state.workspace.boards[0]?.id);
  }
  if (board) restoreView(state.board.id);
  return board;
}

/**
 * The link named a board that is not there. Say so and let the person choose;
 * resolves with a board id, or null for "the latest one".
 */
export function showMissingBoard(boards) {
  return new Promise((resolve) => {
    let choice = null;
    const box = createDialog({ title: "Board not found", className: "narrow missing-board" });
    const pick = (id) => {
      choice = id;
      closeModal(box);
    };
    const recent = boards.slice(0, 5);
    const primary = el("button", { class: "solid-btn", type: "button", text: recent.length ? "Open latest board" : "Create a board", onclick: () => pick(null) });
    box.append(
      el("p", { text: "This link points to a board that was deleted, or that isn't shared with you. No other board was opened in its place." }),
      ...(recent.length
        ? [el("h3", { text: "Your boards" }), ...recent.map((board) => el("button", { class: "folder-action", type: "button", onclick: () => pick(board.id) }, [
            el("span", { text: board.name }),
            board.updatedAt ? el("small", { class: "hint", text: ` · edited ${relativeTime(board.updatedAt)}` }) : null,
          ]))]
        : []),
      el("div", { class: "sheet-actions" }, [primary]),
    );
    openModal(box, { focus: primary, onClose: () => resolve(choice) });
  });
}

function screen(children, attrs = {}) {
  document.body.classList.remove("booting");
  const app = $("#app");
  if (app) app.hidden = true;
  for (const old of document.querySelectorAll?.(".access-screen") ?? []) old.remove?.();
  const node = el("main", { class: "access-screen", ...attrs }, [el("span", { class: "brand", text: "Quanta" }), ...children]);
  document.body.append(node);
  return node;
}

const retry = () => {
  if (typeof location.reload === "function") location.reload();
  else location.href = location.href;
};

const openHome = () => {
  location.href = location.pathname;
};

const JOIN_ERRORS = {
  revoked: {
    title: "This link is no longer active",
    body: "It may have been revoked or expired. Ask the person who shared it for a new one.",
    action: "Open Quanta",
    run: openHome,
  },
  expired: {
    title: "This link is no longer active",
    body: "It may have been revoked or expired. Ask the person who shared it for a new one.",
    action: "Open Quanta",
    run: openHome,
  },
  "server-off": {
    title: "Quanta isn't answering",
    body: "The computer sharing this board is off, or Quanta isn't running. Check that it's on and try again.",
    action: "Try again",
    run: retry,
  },
  offline: {
    title: "Quanta isn't answering",
    body: "The computer sharing this board is off, or Quanta isn't running. Check that it's on and try again.",
    action: "Try again",
    run: retry,
  },
  disconnected: {
    title: "The connection was lost",
    body: "We couldn't reach the server sharing this board. Check your connection, then try again.",
    action: "Try again",
    run: retry,
  },
  lost: {
    title: "The connection was lost",
    body: "We couldn't reach the server sharing this board. Check your connection, then try again.",
    action: "Try again",
    run: retry,
  },
};

/** A friendly dead end with exactly one action. */
export function showJoinError(kind = "revoked", { onAction } = {}) {
  const info = JOIN_ERRORS[kind] ?? JOIN_ERRORS.revoked;
  const action = el("button", {
    class: "primary-btn screen-action",
    type: "button",
    text: info.action,
    onclick: () => {
      if (onAction) onAction();
      else info.run();
    },
  });
  const node = screen([
    el("h1", { text: info.title }),
    el("p", { text: info.body }),
    el("div", { class: "sheet-actions" }, [action]),
  ], { role: "alert", "data-kind": kind });
  action.focus?.();
  return node;
}

export function showStartupError(error) {
  const retryBtn = el("button", { class: "primary-btn screen-action", type: "button", text: "Retry", onclick: () => retry() });
  screen([
    el("h1", { text: "Quanta couldn't start" }),
    el("p", { text: "Check that the Quanta server is still running and that you're connected, then try again. Your boards are not affected." }),
    el("div", { class: "sheet-actions" }, [retryBtn]),
    el("details", {}, [el("summary", { text: "Technical details" }), el("pre", { text: String(error?.message ?? error) })]),
  ], { role: "alert" });
  retryBtn.focus?.();
}

export function showAccessScreen() {
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
  const action = local
    ? el("button", {
        class: "primary-btn screen-action",
        type: "button",
        text: "Return to my workspace",
        onclick: async () => {
          await api("/api/access", { method: "DELETE" });
          location.reload();
        },
      })
    : el("button", { class: "primary-btn screen-action", type: "button", text: "Try again", onclick: () => retry() });
  screen([
    el("h1", { text: "This space is by invitation" }),
    el("p", { text: "Ask the person who sent you this address for an invite link. In Quanta they open the board and choose Share, then Copy link. If you used an invite link, it may have been revoked or expired." }),
    el("div", { class: "sheet-actions" }, [action]),
  ], { role: "alert" });
  action.focus?.();
}

/**
 * Opening an invite link asks only for a name, over the board that is already
 * visible. It is prefilled with what the invitation (or this browser) knows,
 * and Skip keeps that name.
 */
export function promptJoinName({ prefill = "", onDone } = {}) {
  const box = createDialog({ title: "What should we call you?", className: "narrow join-dialog" });
  const id = uid("join-name");
  const input = el("input", {
    class: "text-input",
    id,
    type: "text",
    maxlength: "32",
    autocomplete: "nickname",
    placeholder: "Your name",
  });
  input.value = prefill ?? "";
  const error = el("p", { class: "form-error", role: "alert" });
  let finished = false;
  const finish = (name) => {
    if (finished) return;
    finished = true;
    if (name) setIdentity({ name: name.slice(0, 32) });
    setPrefs("identity:named", true);
    closeModal(box);
    onDone?.(name ?? null);
  };
  const skip = el("button", { class: "ghost-btn", type: "button", text: "Skip", onclick: () => finish(null) });
  const submit = el("button", { class: "primary-btn", type: "submit", text: "Continue" });
  const form = el("form", { class: "join-name-form", novalidate: true }, [
    el("p", { class: "join-name-intro", text: "Your name shows beside your cursor and the things you add." }),
    el("label", { class: "field-label", for: id, text: "Your name" }),
    input,
    error,
    el("div", { class: "sheet-actions" }, [skip, submit]),
  ]);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const name = input.value.trim();
    if (!name) {
      error.textContent = "Enter a name, or choose Skip.";
      input.setAttribute("aria-invalid", "true");
      input.focus?.();
      return;
    }
    input.removeAttribute("aria-invalid");
    finish(name);
  });
  box.append(form);
  openModal(box, {
    focus: input,
    onClose: () => {
      if (finished) return;
      finished = true;
      setPrefs("identity:named", true);
      onDone?.(null);
    },
  });
  input.select?.();
  return box;
}

/** A quiet top-bar label for guests who may look but not change the board. */
export function mountViewOnlyLabel() {
  const host = $(".title-group");
  if (!host) return null;
  let label = host.querySelector?.(".view-only-label");
  if (!label) {
    label = el("span", {
      class: "view-only-label",
      text: "View only",
      title: "You can view this board but not change it",
    });
    host.append(label);
  }
  const paint = () => {
    label.hidden = !state.workspace?.access?.readOnly;
  };
  paint();
  on("workspace", paint);
  on("board:opened", paint);
  return label;
}
