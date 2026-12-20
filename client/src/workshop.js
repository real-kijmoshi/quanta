// A round lives in presence, never in the saved document or undo history.
import { $, app, copyText, el, identity, on, toast, uid } from "./core.js";
import { viewportWorldRect } from "./view.js";
import { addObject, objectList, sendPresence, state } from "./doc.js";
import { closeModal, createDialog, openModal } from "./dialog.js";

let local = null, dialog, body, timer, round, finished, search = "";
let suspended = null, composing = false;

function finish() {
  if (!local?.until || local.results) return;
  const results = ideas().filter(c => c.count > 0).map(c => [c.id, c.count]);
  publish({ ...local, until: Date.now(), results });
}
const button = (text, onclick, style = "ghost-btn") => el("button", { type: "button", class: style, text, onclick });
const peers = () => [{ ...identity(), workshop: local }, ...app.peers.values()];
const format = ms => {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
};

function publish(value) {
  local = value;
  sendPresence({ workshop: local }, { urgent: true });
  sync();
}

function sync() {
  // All clients resolve simultaneous starts in the same order.
  const host = peers().filter(p => p.workshop?.until)
    .sort((a, b) => a.workshop.round.localeCompare(b.workshop.round))[0];
  const next = host?.workshop;
  if (round?.id !== next?.round) {
    search = "";
    if (next && suspended?.round === next.round && !local) {
      local = suspended;
      sendPresence({ workshop: local }, { urgent: true });
    }
    suspended = !next && local && !local.until ? local : null;
    if (local && local.round !== next?.round) {
      local = null;
      sendPresence({ workshop: null }, { urgent: true });
    }
  }
  round = next && { id: next.round, until: next.until, host: host.id, name: host.name, results: next.results };
  const clock = $("#workshopClock");
  clock.hidden = !round;
  clearInterval(timer);
  if (round) {
    finished = Boolean(round.results) || Date.now() >= round.until;
    if (finished && local?.until && !local.results) return finish();
    tick();
    if (!finished) timer = setInterval(tick, 500);
  }
  render();
}

function tick() {
  const left = round.results ? 0 : round.until - Date.now();
  const label = left <= 0 ? "Results" : format(left);
  $("#workshopClock").textContent = label;
  $("#workshopClock").setAttribute("aria-label", "Open workshop · " + label);
  const display = $(".workshop-summary strong");
  if (display) display.textContent = label;
  if (left <= 0 && !finished) {
    finished = true;
    clearInterval(timer);
    if (local?.until) finish();
    else render();
    toast("Time’s up. Open Results to see the votes.");
  }
}

function ideas() {
  const counts = new Map(round.results ?? []);
  if (!round.results) for (const { workshop } of peers()) {
    if (workshop?.round !== round.id) continue;
    for (const id of workshop.votes) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const cards = objectList().filter(o => !o.props?.workshopRound && ["note", "text"].includes(o.type) && o.text?.trim())
    .map(o => ({ id: o.id, label: o.text.trim(), count: counts.get(o.id) ?? 0 }));
  if (finished) cards.sort((a, b) => b.count - a.count);
  return cards;
}

function render() {
  if (!dialog?.open || composing) return;
  const previous = document.activeElement;
  const focused = previous.dataset.idea;
  const action = previous.closest(".workshop-actions") ? previous.textContent : null;
  const typing = previous.classList.contains("workshop-search");
  const caret = previous.selectionStart;
  const scroll = body.querySelector(".workshop-list")?.scrollTop ?? 0;
  const hint = text => el("p", { class: "hint", text });
  if (!round) {
    body.replaceChildren(hint("Start a timed brainstorm. Add sticky notes or text cards on the board, then vote here. Each connected tab gets three votes."),
      el("div", { class: "workshop-presets" }, [1, 3, 5, 10, 15].map(minutes =>
        button(minutes + " min", () => publish({ round: uid("vote"), until: Date.now() + minutes * 60000, votes: [] })))),
      hint(state.serverless ? "Local demo. This round only runs in this tab." : "Votes are public and temporary. Leaving removes your votes. The round ends when the host leaves."));
    return;
  }
  const cards = ideas();
  const votes = (local?.votes ?? []).filter(id => cards.some(c => c.id === id));
  const summary = el("div", { class: "workshop-summary" }, [
    el("strong", { text: finished ? "Results" : format(round.until - Date.now()) }),
    el("span", { text: finished ? "Voting closed" : votes.length === 2 ? "1 vote left" : (3 - votes.length) + " votes left" }),
  ]);
  const input = el("input", { class: "text-input workshop-search", type: "search", placeholder: "Find an idea", "aria-label": "Find an idea", value: search });
  const list = el("div", { class: "workshop-list" });
  const best = Math.max(1, cards[0]?.count ?? 0);
  function filter() {
    const matches = cards.filter(c => c.label.toLowerCase().includes(search.trim().toLowerCase()));
    list.replaceChildren(...matches.map(card => {
      const chosen = votes.includes(card.id);
      const row = el("button", { class: "workshop-card", type: "button", dataset: { idea: card.id },
        "aria-pressed": String(chosen), "aria-disabled": String(finished || (!chosen && votes.length >= 3)),
        onclick: () => {
          if (finished || Date.now() >= round.until || (!chosen && votes.length >= 3)) return;
          const updated = chosen ? votes.filter(id => id !== card.id) : [...votes, card.id];
          publish({ round: round.id, until: local?.until ?? null, votes: updated });
        } }, [el("span", { text: card.label }), el("b", { text: String(card.count) })]);
      if (finished) {
        row.classList.add("ranked");
        row.style.setProperty("--score", (100 * card.count / best) + "%");
      }
      return row;
    }));
    if (!matches.length) list.append(hint(cards.length ? "No ideas match." : "Add a sticky note or text card to start voting."));
  }
  input.oncompositionstart = () => { composing = true; };
  input.oncompositionend = () => { composing = false; search = input.value; render(); };
  input.oninput = () => { search = input.value; filter(); };
  filter();
  const actions = el("div", { class: "workshop-actions" });
  if (cards.length) actions.append(button("Copy results", async () => {
    const text = [...cards].sort((a, b) => b.count - a.count).map(c => c.count + " · " + c.label).join("\n");
    toast(await copyText(text) ? "Results copied" : "Could not copy results");
  }));
  if (round.host === identity().id) {
    if (finished && cards.some(c => c.count > 0)) {
      const saved = objectList().some(o => o.props?.workshopRound === round.id);
      const save = button(saved ? "Results saved" : "Save results", () => {
        if (objectList().some(o => o.props?.workshopRound === round.id)) return;
        const winners = cards.filter(c => c.count > 0);
        const text = ["## Workshop results", "", ...winners.map(c =>
          "- **" + c.count + "** · " + c.label.replace(/\s+/g, " ").slice(0, 240))].join("\n");
        const box = viewportWorldRect();
        const height = Math.min(780, 110 + winners.length * 52);
        addObject({ type: "text", x: (box.x + box.r) / 2 - 200, y: (box.y + box.b - height) / 2,
          w: 400, h: height, text, props: { workshopRound: round.id } });
        toast("Results added at the centre of your view");
      });
      save.disabled = saved;
      actions.append(save);
    }
    actions.append(finished ? button("Close round", () => publish(null)) :
      button("Finish voting", finish));
  }
  actions.append(button("Back to board", () => closeModal(dialog), "solid-btn"));
  body.replaceChildren(summary, hint("Hosted by " + round.name + " · Votes count while participants stay connected."), input, list, actions);
  list.scrollTop = scroll;
  if (typing) { input.focus(); input.setSelectionRange(caret, caret); }
  else if (action) [...actions.children].find(n => n.textContent === action)?.focus({ preventScroll: true });
  else if (focused) [...list.children].find(n => n.dataset.idea === focused)?.focus({ preventScroll: true });
}

export function openWorkshop() {
  if (!state.board || dialog?.open) return;
  dialog = createDialog({ title: "Workshop", className: "workshop-dialog" });
  body = el("div", { class: "workshop-body" });
  dialog.append(body);
  dialog.addEventListener("close", () => { composing = false; });
  openModal(dialog);
  render();
}

export function mountWorkshop() {
  $("#workshopClock").onclick = openWorkshop;
  const snapshots = new Map();
  on("board:opened", () => {
    snapshots.clear();
    suspended = null;
    if (dialog?.open) closeModal(dialog);
    local = null;
    sync();
  });
  on("peer:update", peer => {
    const key = JSON.stringify(peer.workshop ?? null);
    if (snapshots.get(peer.id) === key) return;
    snapshots.set(peer.id, key);
    sync();
  });
  on("peer:left", id => snapshots.delete(id));
  on("peers", sync);
  on("doc:changed", () => { if (dialog?.open && round) render(); });
}
