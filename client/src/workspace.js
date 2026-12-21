// Workspace chrome stays off the pointer hot path. Document summaries are
// coalesced; overview DOM is built only when its panel is visible.
import { isNotebook } from "../../shared/document-kind.js";
import { $, $$, app, el, emit, identity, initials, on, peerStyle, prefs, toast } from "./core.js";
import { account } from "./account.js";
import { objectList, state } from "./doc.js";
import { createObjectAt } from "./objects.js";
import { setMode } from "./canvas.js";
import { fitBoard, followView, screenToWorld, shellRect } from "./view.js";
import { jumpToCard, openTemplates, runCommand, toggleFollow, togglePanel } from "./ui.js";
import { rememberView } from "./saved-views.js";
import { toggleStar } from "./sidebar.js";
import { mountOverviewMap } from "./overview-map.js";
import { searchableObjectText } from "../../shared/content-search.js";

let paintOverviewMap;

export function mountWorkspace() {
  paintOverviewMap = mountOverviewMap(() => togglePanel("overviewPanel"));
  const shortcuts = el("div", { class: "palette-shortcuts" });
  for (const [key, action] of [["↑ ↓", "Navigate"], ["Enter", "Open"], ["Esc", "Close"]]) {
    shortcuts.append(el("span", {}, [el("kbd", { text: key }), el("span", { text: action })]));
  }
  $("#paletteList").after(shortcuts);
  $("#commandBtn").onclick = () => emit("palette:open");
  $("#mobileSidebarClose").onclick = $("#sidebarBackdrop").onclick = () => $("#sidebarToggle").click();
  $("#quickPdf").onclick = () => runCommand("import-pdf");
  $("#emptyTemplates").onclick = openTemplates;
  $("#teamBtn").onclick = () => togglePanel("teamPanel");
  $("#overviewBtn").onclick = () => togglePanel("overviewPanel");
  $("#overviewFit").onclick = () => { togglePanel("overviewPanel"); fitBoard(); $("#canvasShell").focus(); };
  $("#savedViewsBtn").onclick = () => {
    togglePanel("overviewPanel");
    $("#canvasShell").focus();
    runCommand("saved-views");
  };
  $("#teamInvite").onclick = () => runCommand("share");
  $("#overviewSearch").oninput = resetOverview;
  $("#overviewPanel").addEventListener("keydown", navigateOverview);
  $("#favoriteBoardBtn").onclick = () => {
    if (state.board) toggleStar(state.board.id);
  };
  on("boards:starred", renderStar);
  $$("[data-board-filter]").forEach((button) => {
    button.onclick = () => {
      $$("[data-board-filter]").forEach((item) => {
        const active = item === button;
        item.classList.toggle("active", active);
        item.setAttribute("aria-pressed", String(active));
      });
      $("#searchInput").value = "";
      emit("boards:filter", button.dataset.boardFilter);
    };
  });
  $$("[data-quick-add]").forEach((button) => {
    const tool = button.dataset.quickAdd;
    const icon = document.querySelector(`#toolbar [data-tool="${tool}"] svg`).cloneNode(true);
    icon.setAttribute("aria-hidden", "true");
    button.prepend(icon);
    button.onclick = () => {
      if (!state.board) return;
      if (tool === "pen") return setMode("pen");
      const box = shellRect();
      const point = screenToWorld(box.left + box.width / 2, box.top + box.height / 2);
      createObjectAt(tool, point);
    };
  });
  on("mode", () => { $("#emptyBoard").hidden = !emptyCanvas || app.mode !== "select"; });
  // Keep canvas gestures from starting through the empty-state buttons.
  $("#emptyBoard").addEventListener("pointerdown", (event) => {
    if (event.target.closest("button")) event.stopPropagation();
  });

  let timer = null;
  on("doc:changed", () => {
    if (timer) return;
    timer = setTimeout(() => { timer = null; renderSummary(); }, 180);
  });
  on("board:opened", () => {
    $("#overviewSearch").value = "";
    overviewLimit = OVERVIEW_BATCH;
    $("#overviewList").scrollTop = 0;
    renderStar();
    renderSummary();
  });
  on("workspace", () => { $("#workspaceBoardCount").textContent = state.workspace.boards.length; });
  on("peers", renderTeam);
  on("status", renderTeam);
  on("identity", renderTeam);
  on("follow", renderTeam);
  on("panel:open", (id) => {
    if (id === "teamPanel") renderTeam();
    if (id === "overviewPanel") {
      paintOverviewMap();
      renderOverview();
      // Leave space for the map when a touch user opens the sheet.
      if (!matchMedia("(pointer: coarse)").matches) $("#overviewSearch").focus();
    }
  });
  for (const [buttonId, panelId] of [["boardLinksBtn", "linksPanel"], ["teamBtn", "teamPanel"], ["overviewBtn", "overviewPanel"], ["commentsBtn", "commentsPanel"], ["pagesBtn", "pagesPanel"], ["aiBtn", "aiPanel"]]) {
    const panel = $(`#${panelId}`);
    const button = $(`#${buttonId}`);
    button.setAttribute("aria-controls", panelId);
    button.setAttribute("aria-expanded", String(!panel.hidden));
    new MutationObserver(() => button.setAttribute("aria-expanded", String(!panel.hidden)))
      .observe(panel, { attributes: true, attributeFilter: ["hidden"] });
  }
  renderTeam();
}

function renderStar() {
  const active = prefs("starredBoards", []).includes(state.board?.id);
  const button = $("#favoriteBoardBtn");
  button.classList.toggle("starred", active);
  button.setAttribute("aria-pressed", String(active));
  button.setAttribute("aria-label", active ? "Unstar this board" : "Star this board");
  button.title = active ? "Unstar this board" : "Star this board";
}

let emptyCanvas = false;

function renderSummary() {
  const cards = Object.keys(state.board?.objects ?? {}).length;
  const strokes = Object.keys(state.board?.strokes ?? {}).length;
  const pages = isNotebook(state.board) ? objectList().filter((o) => o.type === "frame" && o.props?.page).length : 0;
  $("#boardStats").textContent = isNotebook(state.board)
    ? `${pages} ${pages === 1 ? "page" : "pages"} · ${strokes.toLocaleString()} ${strokes === 1 ? "stroke" : "strokes"} · Notebook`
    : `${cards.toLocaleString()} ${cards === 1 ? "card" : "cards"} · ${strokes.toLocaleString()} ${strokes === 1 ? "stroke" : "strokes"} · Infinite canvas`;
  emptyCanvas = Boolean(state.board) && !isNotebook(state.board) && !cards && !strokes;
  $("#emptyBoard").hidden = !emptyCanvas || app.mode !== "select";
  if (!$("#overviewPanel").hidden) { paintOverviewMap(); renderOverview(); }
}

function renderTeam() {
  const peers = [...app.peers.values()];
  const paused = !state.serverless && state.status === "offline";
  $("#teamBtn").hidden = !peers.length;
  $("#teamCount").textContent = peers.length ? `${peers.length + 1} online` : "Just you";
  $("#teamBtn").setAttribute("aria-label", `People on this board (${peers.length + 1})`);
  if ($("#teamPanel").hidden) return;
  const person = (peer, self = false) => el("div", { class: "team-person" }, [
    el("span", { class: "team-avatar", style: peerStyle(peer.color), "aria-hidden": "true", text: initials(peer.name) }),
    el("div", { class: "team-person-name" }, [el("strong", { text: peer.name }), el("small", { text: self ? "You" : "Online" })]),
    self ? null : el("button", {
      type: "button", class: "ghost-btn small", text: "Join",
      title: "Jump to this view once", "aria-label": `Join ${peer.name} at their current view`,
      onclick: () => {
        const remote = app.peers.get(peer.id)?.view;
        if (!remote || ![remote.cx, remote.cy, remote.w, remote.h].every(Number.isFinite) || remote.w <= 0 || remote.h <= 0)
          return toast("Waiting for their view. Try again in a moment.");
        if (app.following) toggleFollow(app.following);
        rememberView();
        togglePanel("teamPanel");
        followView(remote);
        $("#canvasShell").focus({ preventScroll: true });
      },
    }),
    // A hosted account's name comes from the account, so there is nothing to change.
    self ? (account.enabled ? null : el("button", { class: "ghost-btn small", type: "button", text: "Change name", onclick: () => runCommand("rename-me") })) : el("button", { class: `ghost-btn small${app.following === peer.id ? " is-following" : ""}`, text: app.following === peer.id ? "Following" : "Follow", "aria-label": `${app.following === peer.id ? "Stop following" : "Follow"} ${peer.name}`, onclick: () => toggleFollow(peer.id) }),
  ]);
  $("#teamList").replaceChildren(person(identity(), true), ...peers.map((peer) => person(peer)));
  if (!peers.length) $("#teamList").append(el("p", { class: "panel-empty", text: paused ? "Reconnecting. Who else is here is unknown right now." : "No one else is on this board." }));
}

const OVERVIEW_BATCH = 150;
let overviewLimit = OVERVIEW_BATCH;

function resetOverview() {
  overviewLimit = OVERVIEW_BATCH;
  $("#overviewList").scrollTop = 0;
  renderOverview();
}

function navigateOverview(event) {
  if (event.isComposing || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
  const search = $("#overviewSearch");
  const row = event.target.closest("#overviewList button");
  if (event.target !== search && !row) return;
  const first = $("#overviewList button");
  if (event.key === "Enter" && !row) {
    event.preventDefault();
    first?.click();
    return;
  }
  if (!["ArrowDown", "ArrowUp"].includes(event.key)) return;
  event.preventDefault();
  event.stopPropagation();
  if (event.key === "ArrowDown") (row ? row.nextElementSibling : first)?.focus();
  else (row?.previousElementSibling ?? search).focus();
}

function overviewRow(obj, query) {
  const title = obj.text?.replace(/[#*$`]/g, "").split("\n").find(line => line.trim())?.slice(0, 90);
  const label = el("span", {}, [el("strong", { text: title || `Untitled ${obj.type}` })]);
  if (query) {
    const text = searchableObjectText(obj).replace(/\s+/g, " ");
    const start = text.toLowerCase().indexOf(query);
    if (start >= 0) {
      const end = start + query.length;
      const snippet = el("span", { class: "overview-snippet" });
      snippet.append(start > 24 ? "…" : "", text.slice(Math.max(0, start - 24), start),
        el("mark", { text: text.slice(start, end) }), text.slice(end, end + 48), end + 48 < text.length ? "…" : "");
      label.append(snippet);
    }
  }
  label.append(el("small", { text: obj.type }));
  const symbol = { frame: "▧", code: "</>", math: "Σ", note: "◩", plot: "∿", text: "T", shape: "◇", portal: "◎" }[obj.type] ?? "▤";
  return el("button", { class: "overview-item", type: "button", dataset: { card: obj.id }, onclick: () => {
    togglePanel("overviewPanel");
    jumpToCard(obj.id);
  } }, [el("span", { class: `overview-kind kind-${obj.type}`, text: symbol, "aria-hidden": "true" }), label]);
}

function renderOverview() {
  const list = $("#overviewList");
  const focused = list.contains(document.activeElement) ? document.activeElement : null;
  const query = $("#overviewSearch").value.trim().toLowerCase().replace(/\s+/g, " ");
  const matches = objectList().filter(obj => obj.type !== "arrow" &&
    (!query || `${obj.type} ${searchableObjectText(obj)}`.toLowerCase().replace(/\s+/g, " ").includes(query)));
  const rows = matches.slice(0, overviewLimit).map(obj => overviewRow(obj, query));
  $("#overviewCount").textContent = `${matches.length} ${matches.length === 1 ? "result" : "results"}`;
  list.replaceChildren(...rows);
  if (!rows.length) list.append(el("p", { class: "panel-empty", text: query ? "No matching cards. Try a different search." : "Your cards and frames will appear here. Add something to your canvas to get started." }));
  if (matches.length > rows.length) list.append(el("button", {
    type: "button", class: "ghost-btn", text: `Show more (${matches.length - rows.length} left)`,
    onclick: () => {
      overviewLimit += OVERVIEW_BATCH;
      renderOverview();
      list.children[rows.length]?.focus();
    },
  }));
  if (focused) (rows.find(row => row.dataset.card === focused.dataset.card) ?? $("#overviewSearch")).focus({ preventScroll: true });
}
