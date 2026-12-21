// Sharing a board peer to peer: the invite link, who is here, the connection
// in plain words, and the two screens a guest sees while joining. Everything
// network-shaped comes from a controller that integration supplies (see
// docs/P2P_PROTOCOL.md, section 5.4); this file only draws it.

import { copyText, el, initials, peerStyle } from "./core.js";
import { closeModal, createDialog, openModal } from "./dialog.js";

const copyKey = () => (/Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? "") ? "⌘C" : "Ctrl+C");
const LOCAL_HOST = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/;
const HINT_AFTER_MS = 15_000;

// ------------------------------------------------------------------- words

/** Who is here, with "you" first. peers() may or may not include you. */
function people(controller) {
  const list = [...(controller.peers?.() ?? [])];
  const selfId = controller.selfId?.();
  const isYou = (peer) => peer.you === true || (selfId != null && peer.id === selfId);
  list.sort((a, b) => Number(isYou(b)) - Number(isYou(a)));
  // Without a marked "you" the list is the others, so you make one more.
  const count = list.some(isYou) ? list.length : list.length + 1;
  return { list, count, isYou };
}

/** The connection as a short label for the top bar and a sentence for everyone else. */
export function describe(status, count) {
  const others = count === 1 ? "only you" : `${count} people`;
  switch (status) {
    case "connecting": return { short: "Connecting…", long: "Connecting to the relay…" };
    case "online": return { short: count > 1 ? `Live · ${count}` : "Live", long: `Live with ${others}` };
    case "offline": return { short: "Offline", long: "Offline: retrying" };
    default: return { short: "Not live", long: "Not shared live yet" };
  }
}

/** A relay address the browser can open, or why not. `warning` is set for ws: off this computer. */
export function checkRelayUrl(text) {
  const value = String(text ?? "").trim();
  if (!value) return { ok: true, value: "" };
  let url;
  try { url = new URL(value); } catch { return { ok: false, error: "Enter a full address, like wss://relay.example.com/signal." }; }
  if (!["ws:", "wss:"].includes(url.protocol)) return { ok: false, error: "A relay address starts with wss:// (or ws:// on this computer)." };
  const warning = url.protocol === "ws:" && !LOCAL_HOST.test(url.hostname)
    ? "ws:// only works with a relay on this computer (localhost). Use wss:// to reach other devices."
    : "";
  return { ok: true, value: url.href, warning };
}

const section = (title, children, className = "") =>
  el("section", { class: `share-section ${className}`.trim() }, [title ? el("h3", { text: title }) : null, ...children]);

function person(peer, you) {
  return el("span", { class: "person", style: peerStyle(peer.color), dataset: { peer: peer.id ?? "" } }, [
    el("i", { "aria-hidden": "true", text: initials(peer.name) }),
    el("span", { text: you ? `${peer.name} (you)` : peer.name }),
  ]);
}

// -------------------------------------------------------------- top bar pill

/**
 * A compact connection pill for the top bar. It is a button that opens the
 * share dialog; a hidden live region says when the connection changes, so a
 * screen reader hears "Offline: retrying" without having to find the pill.
 * Call `node.dispose()` when it leaves the page.
 */
export function createStatusPill(controller, { onOpen = () => openP2PShareDialog(controller) } = {}) {
  const dot = el("span", { class: "p2p-dot", "aria-hidden": "true" });
  const label = el("span", { class: "p2p-pill-text", "aria-hidden": "true" });
  const button = el("button", { class: "pill-btn p2p-pill", type: "button", onclick: () => onOpen() }, [dot, label]);
  const live = el("span", { class: "sr-only", role: "status" });
  const node = el("span", { class: "p2p-pill-wrap" }, [button, live]);
  let last = null;
  const paint = () => {
    const status = controller.status();
    const { count } = people(controller);
    const words = describe(status, count);
    node.hidden = status === "off";
    node.dataset.state = status;
    button.dataset.state = status;
    label.textContent = words.short;
    button.title = `${words.long}. Open sharing`;
    button.setAttribute("aria-label", `Live sharing: ${words.long}. Open sharing`);
    // Announce changes only: the first paint is already on screen.
    if (last !== null && last !== status) live.textContent = words.long;
    last = status;
  };
  const stops = [controller.on("status", paint), controller.on("peers", paint)];
  paint();
  node.dispose = () => stops.splice(0).forEach((stop) => stop?.());
  return node;
}

// -------------------------------------------------------------- share dialog

/** The invite link with Copy and, where the device has one, its share sheet. */
function inviteRow(controller, { title }) {
  const field = el("input", { value: "", readonly: true, placeholder: "Creating link…", "aria-label": "Invite link", onclick: (event) => event.target.select() });
  const status = el("p", { class: "copy-status", role: "status" });
  const copyButton = el("button", { class: "solid-btn", type: "button", text: "Copy link", disabled: true });
  const shareButton = globalThis.navigator?.share
    ? el("button", { class: "ghost-btn", type: "button", text: "Share…", disabled: true })
    : null;
  const say = (kind, text) => {
    status.dataset.kind = kind;
    status.textContent = text;
  };
  copyButton.addEventListener("click", async () => {
    if (await copyText(field.value)) return say("done", "Link copied.");
    field.focus();
    field.select();
    say("manual", `Press ${copyKey()} to copy the selected link.`);
  });
  shareButton?.addEventListener("click", async () => {
    try { await navigator.share({ title, url: field.value }); }
    catch (error) {
      // Closing the share sheet is not a failure.
      if (error?.name !== "AbortError") say("manual", "Could not open the share sheet. Copy the link instead.");
    }
  });
  const set = (url) => {
    field.value = url;
    copyButton.disabled = false;
    if (shareButton) shareButton.disabled = false;
  };
  const busy = () => {
    copyButton.disabled = true;
    if (shareButton) shareButton.disabled = true;
  };
  const node = el("div", {}, [el("div", { class: "share-link" }, [field, copyButton, shareButton]), status]);
  return { node, field, copyButton, set, busy, say };
}

/** "Reset link" asks first, in a small dialog over this one. */
function confirmReset(anchor, onConfirm) {
  const box = createDialog({ title: "Reset the invite link?", className: "sheet narrow p2p-confirm" });
  const cancel = el("button", { class: "ghost-btn", type: "button", text: "Cancel", onclick: () => closeModal(box) });
  const ok = el("button", {
    class: "solid-btn danger",
    type: "button",
    text: "Reset link",
    onclick: () => {
      closeModal(box);
      onConfirm();
    },
  });
  box.append(
    el("p", { text: "Old links stop working for new people. Anyone who still needs to join will need the new link." }),
    el("div", { class: "sheet-actions" }, [cancel, ok]),
  );
  // Cancel takes focus, so a stray Enter never breaks a link already sent.
  openModal(box, { focus: cancel, returnTo: anchor });
  return box;
}

function relaySection(controller, refresh) {
  const input = el("input", { class: "text-input", type: "url", inputmode: "url", spellcheck: "false", placeholder: "wss://relay.example.com/signal" });
  const id = `p2p-relay-${Math.random().toString(36).slice(2, 8)}`;
  input.id = id;
  const error = el("p", { class: "form-error", role: "alert", id: `${id}-error` });
  const warning = el("p", { class: "p2p-warning", id: `${id}-warning` });
  const saved = el("p", { class: "copy-status", role: "status" });
  input.setAttribute("aria-describedby", `${id}-error ${id}-warning`);
  input.value = controller.relayUrl?.() ?? "";
  const check = () => {
    const result = checkRelayUrl(input.value);
    error.textContent = result.ok ? "" : result.error;
    warning.textContent = result.warning ?? "";
    warning.hidden = !result.warning;
    if (result.ok) input.removeAttribute("aria-invalid");
    else input.setAttribute("aria-invalid", "true");
    return result;
  };
  const save = el("button", {
    class: "ghost-btn",
    type: "submit",
    text: "Save relay",
  });
  const form = el("form", { class: "p2p-relay", novalidate: true }, [
    el("label", { class: "field-label", for: id, text: "Signaling relay" }),
    el("div", { class: "share-link" }, [input, save]),
    error,
    warning,
    saved,
    el("p", { class: "hint", text: "The relay only introduces devices to each other. It never sees the board. Leave it empty to use the default." }),
  ]);
  input.addEventListener("input", () => {
    saved.textContent = "";
    // A shown error is re-judged while typing; a new one waits for Save.
    if (input.getAttribute("aria-invalid")) return check();
    warning.textContent = checkRelayUrl(input.value).warning ?? "";
    warning.hidden = !warning.textContent;
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const result = check();
    if (!result.ok) return input.focus();
    try {
      controller.setRelayUrl(result.value);
      refresh();
      input.value = controller.relayUrl?.() ?? result.value;
      saved.dataset.kind = "done";
      saved.textContent = result.value ? "Relay saved. New connections use it." : "Using the default relay.";
    } catch (failure) {
      error.textContent = failure?.message || "Could not save the relay.";
    }
  });
  check();
  return el("details", { class: "hosting-details p2p-advanced" }, [el("summary", { text: "Advanced" }), form]);
}

/**
 * The peer-to-peer Share dialog. Opening it makes the invite link and goes
 * live, because a link nobody is listening on would be a broken promise.
 */
export function openP2PShareDialog(controller, { boardName = controller.boardName?.() } = {}) {
  const title = boardName ? `Share “${boardName}”` : "Share this board";
  const box = createDialog({ title, className: "sheet p2p-dialog" });
  const stops = [];

  const state = el("strong", { class: "p2p-state-text" });
  const stateDot = el("span", { class: "p2p-dot", "aria-hidden": "true" });
  const stateBox = el("div", { class: "p2p-state", role: "status" }, [stateDot, state]);
  const stop = el("button", {
    class: "ghost-btn small",
    type: "button",
    text: "Stop sharing",
    onclick: () => controller.stop(),
  });

  const invite = inviteRow(controller, { title: boardName ?? "Quanta board" });
  const failure = el("p", { class: "form-error", role: "alert" });
  const list = el("div", { class: "share-people", role: "list", "aria-label": "People on this board" });
  const alone = el("p", { class: "hint" });

  const loadLink = async (make) => {
    invite.busy();
    failure.textContent = "";
    try {
      const url = await make();
      if (!box.open) return;
      invite.set(url);
      if (controller.status() === "off") controller.start();
    } catch (error) {
      failure.textContent = error?.message || "Could not create the invite link. Try again.";
    }
    paint();
  };

  const reset = el("button", {
    class: "ghost-btn danger",
    type: "button",
    text: "Reset link",
    onclick: () => confirmReset(reset, async () => {
      await loadLink(() => controller.resetLink());
      if (!failure.textContent) {
        invite.say("done", "New link ready. Old links no longer let new people join.");
        invite.field.focus();
        invite.field.select();
      }
    }),
  });

  function paint() {
    const status = controller.status();
    const { list: peers, count, isYou } = people(controller);
    const words = describe(status, count);
    stateBox.dataset.state = status;
    state.textContent = words.long;
    stop.hidden = status === "off";
    list.replaceChildren(...peers.map((peer) => {
      const chip = person(peer, isYou(peer));
      chip.setAttribute("role", "listitem");
      return chip;
    }));
    alone.textContent = status === "offline"
      ? "Reconnecting. Who else is here is unknown right now."
      : count > 1 ? "" : "Only you are here right now.";
    alone.hidden = !alone.textContent;
  }

  box.append(
    el("div", { class: "p2p-state-row" }, [stateBox, stop]),
    section("Invite link", [
      invite.node,
      failure,
      el("p", { class: "p2p-explain", text: "Boards stay on each person's device. Someone must keep this board open for newcomers to join." }),
    ]),
    section("On this board now", [list, alone]),
    section(null, [
      el("div", { class: "p2p-reset" }, [
        reset,
        el("p", { class: "hint", text: "Makes a new link. Old links stop working for new people." }),
      ]),
      relaySection(controller, () => loadLink(() => controller.inviteLink())),
    ]),
  );

  stops.push(controller.on("status", paint), controller.on("peers", paint));
  openModal(box, { focus: invite.copyButton, onClose: () => stops.splice(0).forEach((fn) => fn?.()) });
  paint();
  // The Copy button is disabled until the link exists; keep focus inside meanwhile.
  if (document.activeElement !== invite.copyButton) invite.field.focus();
  loadLink(() => controller.inviteLink()).then(() => {
    if (box.open && box.contains(document.activeElement) && document.activeElement === invite.field) invite.copyButton.focus();
  });
  return box;
}

// ---------------------------------------------------------------- guest side

/**
 * A guest opened an invite for a board they do not have yet and waits for
 * someone who has it. Escape, the close button and Cancel all call onCancel;
 * `close()` from the caller (the board arrived) does not.
 */
export function showGuestWaiting({ boardName, onCancel } = {}) {
  const box = createDialog({ title: boardName ? `Joining “${boardName}”` : "Joining a shared board", className: "sheet narrow p2p-waiting" });
  const message = el("p", { class: "p2p-wait-text", text: "Waiting for someone who has this board open…" });
  const hint = el("p", { class: "p2p-wait-hint", hidden: true, text: "Ask the person who invited you to open the board." });
  const cancel = el("button", { class: "ghost-btn", type: "button", text: "Cancel", onclick: () => closeModal(box) });
  let byCaller = false;
  box.append(
    el("div", { class: "p2p-wait", role: "status" }, [el("span", { class: "p2p-spinner", "aria-hidden": "true" }), el("div", {}, [message, hint])]),
    el("p", { class: "hint", text: "The board is copied to this device as soon as someone with it is online." }),
    el("div", { class: "sheet-actions" }, [cancel]),
  );
  const timer = setTimeout(() => { hint.hidden = false; }, HINT_AFTER_MS);
  openModal(box, {
    focus: cancel,
    onClose: () => {
      clearTimeout(timer);
      if (!byCaller) onCancel?.();
    },
  });
  return {
    close() {
      byCaller = true;
      clearTimeout(timer);
      closeModal(box);
    },
  };
}

/** Ask a guest for a name before they join. Enter joins, Escape or Skip resolves null. */
export function askGuestName({ suggested = "" } = {}) {
  return new Promise((resolve) => {
    const box = createDialog({ title: "What should others call you?", className: "sheet narrow p2p-name" });
    const id = `p2p-name-${Math.random().toString(36).slice(2, 8)}`;
    const input = el("input", { class: "text-input", id, maxlength: "32", autocomplete: "nickname", value: suggested, "aria-describedby": `${id}-error` });
    const error = el("p", { class: "form-error", role: "alert", id: `${id}-error` });
    let answer = null;
    const form = el("form", { novalidate: true }, [
      el("p", { text: "Your name appears beside your cursor and selections." }),
      el("label", { class: "field-label", for: id, text: "Your name" }),
      input,
      error,
      el("div", { class: "sheet-actions" }, [
        el("button", { class: "ghost-btn", type: "button", text: "Skip", onclick: () => closeModal(box) }),
        el("button", { class: "solid-btn", type: "submit", text: "Join" }),
      ]),
    ]);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const name = input.value.trim();
      if (!name) {
        error.textContent = "Enter a name, or choose Skip.";
        input.setAttribute("aria-invalid", "true");
        return input.focus();
      }
      answer = name.slice(0, 32);
      closeModal(box);
    });
    box.append(form);
    openModal(box, { focus: input, onClose: () => resolve(answer) });
    input.select();
  });
}
