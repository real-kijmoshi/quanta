import { el, on, uid } from "./core.js";

export const VOTE_MAX_SEATS = 10;

export const ballotKey = (voteId, personId) => `ballot:${voteId}:${personId}`;

export function tallyVotes(settings, vote) {
  const totals = new Map();
  let voters = 0;
  let ballots = 0;
  if (!vote) return { totals, voters, ballots };
  const prefix = `ballot:${vote.id}:`;
  for (const [key, value] of Object.entries(settings || {})) {
    if (!key.startsWith(prefix) || !value || typeof value !== "object") continue;
    voters += 1;
    for (const [objectId, count] of Object.entries(value)) {
      const amount = Math.max(0, Math.floor(Number(count) || 0));
      if (!amount) continue;
      ballots += amount;
      totals.set(objectId, (totals.get(objectId) || 0) + amount);
    }
  }
  return { totals, voters, ballots };
}

export function voteWinners(tally) {
  const totals = tally?.totals;
  if (!totals || !totals.size) return [];
  const best = Math.max(...totals.values());
  if (best <= 0) return [];
  return [...totals.entries()].filter(([, count]) => count === best).map(([id]) => id);
}

export function ballotCleanup(vote, settings) {
  const patch = {};
  if (!vote) return patch;
  const prefix = `ballot:${vote.id}:`;
  for (const key of Object.keys(settings || {})) {
    if (key.startsWith(prefix)) patch[key] = null;
  }
  return patch;
}

export function arrangePositions(objects, gap = 32) {
  const positions = new Map();
  const list = (objects || []).filter((obj) => obj && Number.isFinite(obj.x) && Number.isFinite(obj.y));
  if (!list.length) return positions;
  const cols = Math.max(1, Math.ceil(Math.sqrt(list.length)));
  const width = Math.max(...list.map((obj) => Number(obj.w) || 0));
  const height = Math.max(...list.map((obj) => Number(obj.h) || 0));
  const minX = Math.min(...list.map((obj) => obj.x));
  const minY = Math.min(...list.map((obj) => obj.y));
  list.forEach((obj, index) => {
    positions.set(obj.id, {
      x: minX + (index % cols) * (width + gap),
      y: minY + Math.floor(index / cols) * (height + gap),
    });
  });
  return positions;
}

export function mountVoting(ctx, host) {
  const title = el("input", { class: "text-input", type: "text", maxlength: "80", placeholder: "What are we deciding? (optional)", "aria-label": "Vote title" });
  const seats = el("input", { class: "text-input vote-seats", type: "number", min: "1", max: String(VOTE_MAX_SEATS), value: "3", "aria-label": "Votes per person" });
  const start = el("button", { class: "solid-btn", type: "button", text: "Start vote" });
  const form = el("div", { class: "vote-form" }, [
    title,
    el("label", { class: "vote-seats-field" }, [el("span", { class: "field-label", text: "Votes each" }), seats]),
    start,
  ]);
  const heading = el("h4", { class: "vote-heading" });
  const stateLine = el("p", { class: "hint vote-state" });
  const hint = el("p", { class: "hint vote-hint" });
  const end = el("button", { class: "ghost-btn small", type: "button", text: "End voting" });
  const cancel = el("button", { class: "ghost-btn small danger", type: "button", text: "Cancel vote" });
  const active = el("div", { class: "vote-active", hidden: true }, [heading, stateLine, hint, el("div", { class: "vote-actions" }, [end, cancel])]);
  const results = el("ol", { class: "vote-results" });
  const arrange = el("button", { class: "ghost-btn small", type: "button", text: "Arrange cards by votes" });
  const clear = el("button", { class: "ghost-btn small danger", type: "button", text: "Clear vote" });
  const resultsBox = el("div", { class: "vote-results-box", hidden: true }, [
    el("p", { class: "field-label", text: "Results" }),
    results,
    el("div", { class: "vote-actions" }, [arrange, clear]),
  ]);
  host.append(form, active, resultsBox);

  const layer = el("div", { class: "vote-layer", "aria-hidden": "true" });
  ctx.world.append(layer);

  const current = () => ctx.settings().vote ?? null;

  function ownBallot(vote) {
    const value = ctx.settings()[ballotKey(vote.id, ctx.me.id)];
    return value && typeof value === "object" ? value : {};
  }

  function labelFor(obj) {
    if (!obj) return "Removed card";
    const text = String(obj.text || obj.props?.text || obj.props?.title || "").replace(/\s+/g, " ").trim();
    if (text) return text.slice(0, 48);
    return `${obj.type ? obj.type[0].toUpperCase() + obj.type.slice(1) : "Card"} card`;
  }

  function paintBadges(vote, tally, open) {
    const counts = new Map();
    if (open) {
      for (const [id, count] of Object.entries(ownBallot(vote))) {
        const amount = Math.max(0, Math.floor(Number(count) || 0));
        if (amount) counts.set(id, amount);
      }
    } else {
      for (const [id, count] of tally.totals) counts.set(id, count);
    }
    const winners = open ? new Set() : new Set(voteWinners(tally));
    const badges = [];
    for (const [id, count] of counts) {
      const obj = ctx.object(id);
      if (!obj || !count) continue;
      badges.push(el("div", {
        class: `vote-badge${winners.has(id) ? " winner" : ""}`,
        text: `▲ ${count}`,
        style: `left:${obj.x + obj.w}px;top:${obj.y}px`,
      }));
    }
    layer.replaceChildren(...badges);
  }

  function render() {
    const vote = current();
    const readOnly = ctx.readOnly();
    start.disabled = readOnly;
    title.disabled = readOnly;
    seats.disabled = readOnly;
    if (!vote) {
      form.hidden = false;
      active.hidden = true;
      resultsBox.hidden = true;
      layer.replaceChildren();
      return;
    }
    const open = Boolean(vote.open);
    const tally = tallyVotes(ctx.settings(), vote);
    form.hidden = true;
    active.hidden = !open;
    resultsBox.hidden = open;
    if (open) {
      const mine = ownBallot(vote);
      const used = Object.values(mine).reduce((sum, count) => sum + Math.max(0, Math.floor(Number(count) || 0)), 0);
      heading.textContent = vote.title;
      stateLine.textContent = `Voting open · ${vote.perPerson} ${vote.perPerson === 1 ? "vote" : "votes"} each · ${tally.voters} ${tally.voters === 1 ? "voter" : "voters"}`;
      hint.textContent = readOnly
        ? "View only — you can watch the vote but not cast a vote."
        : `Click a card to vote · Shift+click to take one back · ${Math.max(0, vote.perPerson - used)} left`;
      end.hidden = readOnly;
      cancel.hidden = readOnly;
    } else {
      const rows = [...tally.totals.entries()].sort((a, b) => b[1] - a[1]);
      const winners = new Set(voteWinners(tally));
      results.replaceChildren(...(rows.length
        ? rows.map(([id, count]) => el("li", { class: `vote-result${winners.has(id) ? " winner" : ""}` }, [
          el("span", { text: labelFor(ctx.object(id)) }),
          el("strong", { text: String(count) }),
        ]))
        : [el("li", { class: "hint", text: "No votes were cast." })]));
      arrange.hidden = readOnly;
      clear.hidden = readOnly;
    }
    paintBadges(vote, tally, open);
  }

  function cast(id, take) {
    const vote = current();
    if (!vote?.open) return;
    if (ctx.readOnly()) return ctx.refuse();
    const mine = ownBallot(vote);
    const used = Object.values(mine).reduce((sum, count) => sum + Math.max(0, Math.floor(Number(count) || 0)), 0);
    const count = Math.max(0, Math.floor(Number(mine[id]) || 0));
    if (take) {
      if (!count) return;
      const next = { ...mine };
      if (count <= 1) delete next[id];
      else next[id] = count - 1;
      ctx.patch({ [ballotKey(vote.id, ctx.me.id)]: Object.keys(next).length ? next : null });
    } else {
      if (used >= vote.perPerson) {
        ctx.warn(`All ${vote.perPerson} votes used · Shift+click a card to take one back`);
        return;
      }
      ctx.patch({ [ballotKey(vote.id, ctx.me.id)]: { ...mine, [id]: count + 1 } });
    }
    render();
  }

  function onPointerDown(event) {
    const vote = current();
    if (!vote?.open || event.button !== 0 || event.isPrimary === false) return;
    const target = event.target instanceof Element ? event.target : null;
    if (!target || !ctx.shell.contains(target)) return;
    if (target.closest("button, a, input, select, textarea, [contenteditable='true'], .obj-toolbar, .lasso-bar, .plot-sliders, .session-top, .follow-banner, .toolbar, .ink-bar, .zoom-bar")) return;
    const node = target.closest(".obj");
    const obj = node ? ctx.object(node.dataset.id) : null;
    if (!obj || obj.type === "arrow" || obj.type === "frame" || node.classList.contains("editing")) return;
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    if (ctx.readOnly()) {
      ctx.refuse();
      return;
    }
    cast(obj.id, event.shiftKey);
  }

  start.addEventListener("click", () => {
    if (ctx.readOnly()) return ctx.refuse();
    const text = title.value.trim() || "Vote";
    const perPerson = Math.min(VOTE_MAX_SEATS, Math.max(1, Math.round(Number(seats.value) || 3)));
    seats.value = String(perPerson);
    const vote = { id: uid("v"), title: text.slice(0, 80), perPerson, open: true, by: ctx.me.id };
    if (ctx.patch({ vote })) title.value = "";
    render();
  });
  end.addEventListener("click", () => {
    const vote = current();
    if (!vote) return;
    if (ctx.readOnly()) return ctx.refuse();
    ctx.patch({ vote: { ...vote, open: false } });
    render();
  });
  cancel.addEventListener("click", () => {
    const vote = current();
    if (!vote) return;
    if (ctx.readOnly()) return ctx.refuse();
    ctx.patch({ vote: null, ...ballotCleanup(vote, ctx.settings()) });
    render();
  });
  clear.addEventListener("click", () => {
    const vote = current();
    if (!vote) return;
    if (ctx.readOnly()) return ctx.refuse();
    ctx.patch({ vote: null, ...ballotCleanup(vote, ctx.settings()) });
    render();
  });
  arrange.addEventListener("click", () => {
    const vote = current();
    if (!vote) return;
    if (ctx.readOnly()) return ctx.refuse();
    const tally = tallyVotes(ctx.settings(), vote);
    const objects = [...tally.totals.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([id]) => ctx.object(id))
      .filter(Boolean);
    const positions = arrangePositions(objects);
    if (!positions.size) return;
    ctx.transact(() => {
      for (const [id, point] of positions) ctx.updateObject(id, point);
    });
  });

  window.addEventListener("pointerdown", onPointerDown, true);
  on("settings", render);
  on("doc:changed", render);
  on("board:opened", render);
  render();
}
