import { el } from "./core.js";

export const REACTIONS = ["👍", "❤️", "😂", "🎉", "👏", "🔥", "👋"];

export function validReaction(data) {
  if (!data || typeof data !== "object") return null;
  const emoji = String(data.emoji ?? "");
  if (!REACTIONS.includes(emoji)) return null;
  const x = Number(data.x);
  const y = Number(data.y);
  if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 1e6 || Math.abs(y) > 1e6) return null;
  return { emoji, x, y };
}

export function createLimiter(limit = 6, windowMs = 3000) {
  let hits = [];
  return (now = Date.now()) => {
    hits = hits.filter((time) => now - time < windowMs);
    if (hits.length >= limit) return false;
    hits.push(now);
    return true;
  };
}

export function mountReactions(ctx, host) {
  const allow = createLimiter();
  const tray = el("div", { class: "reaction-tray", role: "group", "aria-label": "Reactions" }, REACTIONS.map((emoji) =>
    el("button", { class: "reaction-btn", type: "button", "aria-label": `React with ${emoji}`, dataset: { emoji } }, [
      el("span", { "aria-hidden": "true", text: emoji }),
    ])));
  host.append(tray, el("p", { class: "hint", text: "Reactions float over the board for everyone in the session." }));

  const layer = el("div", { class: "reaction-layer", "aria-hidden": "true" });
  document.body.append(layer);

  const bubbles = [];
  let cursor = null;

  function viewCenter() {
    const rect = ctx.shell.getBoundingClientRect();
    return ctx.screenToWorld(rect.left + rect.width / 2, rect.top + rect.height / 2);
  }

  function place(bubble) {
    const screen = ctx.worldToScreen(bubble.x, bubble.y);
    const left = Math.min(window.innerWidth - 30, Math.max(30, screen.x));
    const top = Math.min(window.innerHeight - 60, Math.max(60, screen.y));
    bubble.node.style.left = `${left}px`;
    bubble.node.style.top = `${top}px`;
  }

  function show({ emoji, x, y, name, color }) {
    const node = el("div", { class: "reaction-bubble" }, [
      el("span", { class: "reaction-emoji", "aria-hidden": "true", text: emoji }),
      el("span", { class: "reaction-name" }, [
        el("i", { class: "reaction-dot" }),
        el("span", { text: name || "Guest" }),
      ]),
    ]);
    node.style.setProperty("--reaction-color", color || "#5261d6");
    const bubble = { node, x, y };
    layer.append(node);
    place(bubble);
    bubbles.push(bubble);
    if (bubbles.length > 24) bubbles.shift()?.node.remove();
    setTimeout(() => {
      node.remove();
      const index = bubbles.indexOf(bubble);
      if (index >= 0) bubbles.splice(index, 1);
    }, 2100);
  }

  function react(emoji) {
    if (!REACTIONS.includes(emoji)) return;
    if (!allow()) {
      ctx.warn("Reactions are cooling down for a moment");
      return;
    }
    const point = cursor ?? viewCenter();
    if (!ctx.send("reaction", { emoji, x: point.x, y: point.y })) {
      ctx.warn("Not connected live — reactions stay on your screen");
    }
    show({ emoji, x: point.x, y: point.y, name: ctx.me.name, color: ctx.me.color });
  }

  tray.addEventListener("click", (event) => {
    const button = event.target.closest(".reaction-btn");
    if (!button) return;
    react(button.dataset.emoji);
  });

  window.addEventListener("pointermove", (event) => {
    if (!ctx.shell.contains(event.target)) {
      cursor = null;
      return;
    }
    cursor = ctx.screenToWorld(event.clientX, event.clientY);
  }, { passive: true });

  ctx.onSignal("reaction", (signal) => {
    const data = validReaction(signal.data);
    if (!data) return;
    show({ ...data, name: signal.name, color: ctx.peerColor(signal.from) });
  });
}
