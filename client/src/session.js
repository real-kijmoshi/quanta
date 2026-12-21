import * as doc from "./doc.js";
import { app, el, identity, on, toast } from "./core.js";
import { applyView, screenToWorld, shellRect, view, worldToScreen } from "./view.js";
import { openPanel } from "./ui.js";
import { mountTimer } from "./timer.js";
import { mountVoting } from "./voting.js";
import { mountReactions } from "./reactions.js";
import { mountLaser } from "./laser.js";

export function sessionSend(api, kind, data) {
  try {
    if (typeof api?.sendSignal !== "function") return false;
    return api.sendSignal(kind, data) !== false;
  } catch {
    return false;
  }
}

export function spotlightPayload(box, camera) {
  const zoom = Number(camera?.zoom) || 1;
  return {
    cx: Math.round((box.width / 2 - camera.x) / zoom),
    cy: Math.round((box.height / 2 - camera.y) / zoom),
    w: Math.round(box.width / zoom),
    h: Math.round(box.height / zoom),
  };
}

export function validSpotlight(data) {
  if (!data || typeof data !== "object") return null;
  const cx = Number(data.cx);
  const cy = Number(data.cy);
  const w = Number(data.w);
  const h = Number(data.h);
  if (![cx, cy, w, h].every((value) => Number.isFinite(value) && Math.abs(value) <= 1e8)) return null;
  if (w <= 0 || h <= 0) return null;
  return { cx, cy, w, h };
}

export function spotlightTarget(box, remote, minZoom = 0.05, maxZoom = 8) {
  const zoom = Math.min(maxZoom, Math.max(minZoom, Math.min(box.width / remote.w, box.height / remote.h)));
  return {
    zoom,
    x: box.width / 2 - remote.cx * zoom,
    y: box.height / 2 - remote.cy * zoom,
  };
}

export function mountSession() {
  const shell = document.getElementById("canvasShell");
  const world = document.getElementById("world");
  if (!shell || !world) return;

  const top = el("div", { class: "session-top" });
  shell.append(top);

  const panel = el("aside", {
    class: "panel session-panel",
    id: "sessionPanel",
    hidden: true,
    "aria-label": "Session tools",
  }, [
    el("header", {}, [
      el("h2", { text: "Session" }),
      el("button", { class: "panel-close", type: "button", dataset: { close: "sessionPanel" }, "aria-label": "Close", text: "×" }),
    ]),
    el("div", { class: "panel-body session-body" }, [
      el("p", { class: "hint", text: "Run a live workshop: timebox, vote, react, point." }),
      el("section", { class: "session-section" }, [
        el("h3", { text: "Timer" }),
        el("div", { class: "session-slot", id: "sessionTimer" }),
      ]),
      el("section", { class: "session-section" }, [
        el("h3", { text: "Vote" }),
        el("div", { class: "session-slot", id: "sessionVote" }),
      ]),
      el("section", { class: "session-section" }, [
        el("h3", { text: "Reactions" }),
        el("div", { class: "session-slot", id: "sessionReactions" }),
      ]),
      el("section", { class: "session-section" }, [
        el("h3", { text: "Spotlight" }),
        el("button", { class: "solid-btn full-width", id: "bringEveryoneBtn", type: "button", text: "Bring everyone to me" }),
        el("p", { class: "hint", text: "Use the Pointer tool (Z) to point at the board without marking it." }),
      ]),
    ]),
  ]);
  document.body.append(panel);

  const sessionBtn = document.getElementById("sessionBtn");
  const closeButton = panel.querySelector("[data-close]");

  const syncExpanded = () => {
    if (sessionBtn) sessionBtn.setAttribute("aria-expanded", String(!panel.hidden));
  };
  new MutationObserver(syncExpanded).observe(panel, { attributes: true, attributeFilter: ["hidden"] });

  const close = () => {
    panel.hidden = true;
    panel.classList.remove("open");
    const target = sessionBtn && sessionBtn.checkVisibility?.() !== false ? sessionBtn : document.getElementById("moreBtn");
    target?.focus?.();
  };
  const open = () => {
    if (panel.hidden) openPanel("sessionPanel");
    else panel.hidden = false;
  };

  sessionBtn?.addEventListener("click", () => {
    if (panel.hidden) openPanel("sessionPanel");
    else close();
  });
  closeButton?.addEventListener("click", close);

  const handlers = new Map();
  on("signal", (signal) => {
    if (!signal || signal.from === identity().id) return;
    const handler = handlers.get(signal.kind);
    if (!handler) return;
    try {
      handler(signal);
    } catch {}
  });

  const readOnly = () => Boolean(doc.state.board) && !doc.canEdit();
  const refuse = () => toast("View only — this board can't be changed");
  const settings = () => doc.boardSettings();

  const ctx = {
    top,
    shell,
    world,
    get me() { return identity(); },
    open,
    settings,
    patch(patch) {
      if (readOnly()) {
        refuse();
        return false;
      }
      if (!doc.state.board) return false;
      doc.setBoardSettings(patch);
      return true;
    },
    refuse,
    warn(message) {
      toast(message);
    },
    live: () => Boolean(app.online),
    readOnly,
    send: (kind, data) => sessionSend(doc, kind, data),
    onSignal(kind, handler) {
      handlers.set(kind, handler);
    },
    mode: () => app.mode,
    object: (id) => doc.object(id),
    updateObject: (id, patch) => doc.updateObject(id, patch),
    transact: (fn) => doc.transact(fn),
    peerColor: (id) => app.peers.get(id)?.color ?? "#5261d6",
    screenToWorld,
    worldToScreen,
  };

  mountTimer(ctx, document.getElementById("sessionTimer"));
  mountVoting(ctx, document.getElementById("sessionVote"));
  mountReactions(ctx, document.getElementById("sessionReactions"));
  mountLaser(ctx);

  const banner = el("div", { class: "session-spotlight", role: "status", hidden: true }, [
    el("div", { class: "spotlight-copy" }, [
      el("strong", { class: "spotlight-title" }),
      el("span", { class: "spotlight-sub", text: "Moving everyone to their view in 5 seconds" }),
    ]),
    el("div", { class: "spotlight-actions" }, [
      el("button", { class: "ghost-btn small", type: "button", text: "Stay here" }),
      el("button", { class: "solid-btn small", type: "button", text: "Go now" }),
    ]),
    el("i", { class: "spotlight-countdown", "aria-hidden": "true" }),
  ]);
  top.append(banner);
  const stay = banner.querySelector(".ghost-btn");
  const go = banner.querySelector(".solid-btn");
  let pending = null;
  let countdown = 0;

  function animateView(target) {
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
    if (reduce) {
      Object.assign(view, target);
      applyView();
      return;
    }
    const from = { x: view.x, y: view.y, zoom: view.zoom };
    const started = performance.now();
    const step = (now) => {
      const t = Math.min(1, (now - started) / 420);
      const k = 1 - Math.pow(1 - t, 3);
      view.x = from.x + (target.x - from.x) * k;
      view.y = from.y + (target.y - from.y) * k;
      view.zoom = from.zoom + (target.zoom - from.zoom) * k;
      applyView({ quiet: true });
      if (t < 1) requestAnimationFrame(step);
      else applyView();
    };
    requestAnimationFrame(step);
  }

  function hideSpotlight() {
    clearTimeout(countdown);
    countdown = 0;
    pending = null;
    banner.hidden = true;
  }

  function acceptSpotlight() {
    if (!pending) return;
    const remote = pending;
    hideSpotlight();
    const target = spotlightTarget(shellRect(), remote);
    animateView(target);
  }

  stay?.addEventListener("click", hideSpotlight);
  go?.addEventListener("click", acceptSpotlight);

  ctx.onSignal("spotlight", (signal) => {
    const data = validSpotlight(signal.data);
    if (!data) return;
    clearTimeout(countdown);
    pending = data;
    banner.querySelector(".spotlight-title").textContent = `${signal.name || "Someone"} is bringing everyone to their view`;
    banner.hidden = false;
    const bar = banner.querySelector(".spotlight-countdown");
    bar.classList.remove("is-live");
    void bar.offsetWidth;
    bar.classList.add("is-live");
    countdown = setTimeout(acceptSpotlight, 5000);
  });

  document.getElementById("bringEveryoneBtn")?.addEventListener("click", () => {
    if (!ctx.live()) {
      toast("You're offline — everyone won't follow this view");
      return;
    }
    const payload = spotlightPayload(shellRect(), view);
    if (!ctx.send("spotlight", payload)) toast("Not connected live — nobody else can follow");
    else toast("Bringing everyone to your view");
  });
}
