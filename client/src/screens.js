// Screens for when there is no board to show: a link that leads nowhere, a
// failed start, and a server this person has no invitation to.

import { $, el, relativeTime } from "./core.js";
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
  const node = el("main", { class: "access-screen", ...attrs }, [el("span", { class: "brand", text: "Quanta" }), ...children]);
  document.body.append(node);
  return node;
}

export function showStartupError(error) {
  const retry = el("button", { class: "solid-btn", type: "button", text: "Retry", onclick: () => location.reload() });
  screen([
    el("h1", { text: "Quanta couldn't start" }),
    el("p", { text: "Check that the Quanta server is still running and that you're connected, then try again. Your boards are not affected." }),
    el("div", { class: "sheet-actions" }, [retry]),
    el("details", {}, [el("summary", { text: "Technical details" }), el("pre", { text: String(error?.message ?? error) })]),
  ], { role: "alert" });
  retry.focus();
}

export function showAccessScreen() {
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
  screen([
    el("h1", { text: "This space is by invitation" }),
    el("p", { text: "Ask the person who sent you this address for an invite link. In Quanta they open the board and choose Share, then Create invite link. If you used an invite link, it may have been revoked." }),
    local
      ? el("div", { class: "sheet-actions" }, [el("button", { class: "solid-btn", type: "button", text: "Return to my workspace", onclick: async () => { await api("/api/access", { method: "DELETE" }); location.reload(); } })])
      : null,
  ]);
}
