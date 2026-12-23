// Phone layout: panels, the board menu and the More tools open as bottom
// sheets over a scrim. Tapping the scrim or swiping a sheet down closes it.
import { $, $$, el, emit, on } from "./core.js";

// Between a phone and this width there is room for one panel beside the board, not two.
const narrow = globalThis.matchMedia?.("(max-width: 1100px)");
const phone = globalThis.matchMedia?.("(max-width: 760px)");
// iPhones enlarge the page when a small text field gets the focus, also inside a card, and leave
// it that way. This stops that; people can still pinch, which iOS always allows.
if (/iPhone|iPad|iPod/.test(navigator.userAgent)) document.querySelector('meta[name="viewport"]')?.setAttribute("content", "width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover");

const SHEETS = ".panel:not([hidden]), #moreMenu:not([hidden]), #toolsMore:not([hidden])";
let scrim;
let panelShown = "";

function closeSheet(node) {
  node.hidden = true;
  node.classList.remove("open");
  if (node.id === "toolsMore") $("#moreToolsBtn")?.setAttribute("aria-expanded", "false");
}

function sync() {
  // Bars beside the selection keep to the space the panels leave.
  const panel = document.querySelector(".panel:not([hidden])")?.id ?? "";
  if (panel !== panelShown) {
    panelShown = panel;
    emit("view");
  }
  const open = phone.matches && Boolean(document.querySelector(SHEETS));
  // Rewriting the same value would wake the observer that calls this again.
  if (scrim.hidden === open) scrim.hidden = !open;
  document.body.classList.toggle("sheet-open", open);
}

// The board menu lives in the header, which is its own stacking context;
// on phones it moves to the body so it can sit above the scrim.
function placeMenu() {
  const menu = $("#moreMenu");
  if (phone.matches) document.body.append(menu);
  else $(".menu-wrap").append(menu);
  sync();
}

// Drag a sheet down by its top edge to dismiss it.
function swipeToClose(event) {
  if (!phone.matches || event.button > 0) return;
  const sheet = event.target.closest(".panel, #moreMenu, #toolsMore");
  if (!sheet || event.target.closest("input, textarea, select")) return;
  const grip = event.clientY - sheet.getBoundingClientRect().top < 56;
  if (!grip) return;
  const startY = event.clientY;
  let dy = 0;
  const move = (e) => {
    dy = Math.max(0, e.clientY - startY);
    sheet.style.transform = `translateY(${dy}px)`;
    sheet.style.transition = "none";
  };
  const up = () => {
    removeEventListener("pointermove", move);
    removeEventListener("pointerup", up);
    removeEventListener("pointercancel", up);
    sheet.style.transition = "";
    sheet.style.transform = "";
    if (dy > 70) closeSheet(sheet);
  };
  addEventListener("pointermove", move);
  addEventListener("pointerup", up);
  addEventListener("pointercancel", up);
}

// Right after a stroke, browsers drop the click of a quick tap: they take it for
// the end of the movement. A tap on a tool that brought no click is clicked here.
function rescueTaps() {
  const bars = ".toolbar button, .ink-bar button, .history-bar button, .obj-toolbar button";
  let tap = null;
  let rescued = null;
  document.addEventListener("pointerdown", (event) => {
    const button = event.pointerType === "mouse" ? null : event.target.closest?.(bars);
    tap = button ? { button, id: event.pointerId, x: event.clientX, y: event.clientY, at: performance.now() } : null;
  }, true);
  document.addEventListener("pointerup", (event) => {
    if (!tap || tap.id !== event.pointerId || Math.hypot(event.clientX - tap.x, event.clientY - tap.y) > 10 || performance.now() - tap.at > 450) return;
    const { button } = tap;
    tap = { button };
    setTimeout(() => {
      if (tap?.button !== button || !button.isConnected) return;
      tap = null;
      rescued = { button, at: performance.now() };
      button.click();
    }, 30);
  }, true);
  document.addEventListener("click", (event) => {
    if (!event.isTrusted) return;
    tap = null;
    // The real click came after all.
    if (rescued && rescued.button.contains(event.target) && performance.now() - rescued.at < 400) {
      event.preventDefault();
      event.stopPropagation();
    }
    rescued = null;
  }, true);
}

export function mountMobile() {
  rescueTaps();
  if (!phone) return;
  scrim = el("div", { class: "sheet-scrim", id: "sheetScrim", hidden: true, "aria-hidden": "true" });
  document.body.append(scrim);
  scrim.addEventListener("click", () => $$(SHEETS).forEach(closeSheet));
  new MutationObserver(sync).observe(document.body, { subtree: true, attributes: true, attributeFilter: ["hidden"] });
  document.addEventListener("pointerdown", swipeToClose, true);
  phone.addEventListener("change", placeMenu);
  const boardsOpen = () => narrow.matches && document.body.classList.contains("boards-open");
  on("boards:panel", () => {
    if (boardsOpen()) $$(".panel:not([hidden])").forEach(closeSheet);
    emit("view");
  });
  on("panel:open", () => { if (boardsOpen()) $("#sidebarToggle")?.click(); });
  placeMenu();
  sync();
}
