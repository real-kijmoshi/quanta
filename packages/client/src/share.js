// One place to share a board or folder: the link (with its role), a QR code,
// who is here, and the links that exist. Self-hosted owners get one button that
// also turns on an internet link; guests get a short address copy.

import { app, copyText, demo, el, identity, initials, on, peerStyle, relativeTime, shortcut, toast, uid } from "./core.js";
import { api, createFolder, moveBoard, state } from "./doc.js";
import { closeModal, createDialog, openModal } from "./dialog.js";
import { account } from "./account.js";
import { qrSvg } from "./qr.js";

const SHARING_HEADERS = { "content-type": "application/json", "x-quanta-request": "sharing" };
const SHARING_POLL_MS = 650;

let healthInfo = null;
on("health", (info) => {
  healthInfo = info;
});

const owner = () => state.workspace.access?.owner !== false;
const folderById = (id) => state.workspace.folders.find((folder) => folder.id === id) ?? null;
const copyKey = () => shortcut("Ctrl+C");
const onLocalhost = () => /^(localhost|127\.|\[::1\])/.test(location.hostname);
const isLoopbackHost = (host) => host === "localhost" || host === "::1" || host === "[::1]" || host.startsWith("127.");

function usableBase(value) {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol)) return null;
    if (onLocalhost() && isLoopbackHost(url.hostname)) return null;
    return url.origin;
  } catch {
    return null;
  }
}

export function boardLink(id, base = location.origin) {
  return `${new URL(base).origin}${location.pathname}?board=${id}`;
}

// Where other people reach this server: the tunnel, then the network, then
// whatever address this page was opened on. Null means only this computer can.
export function shareBase() {
  if (account.enabled) {
    return usableBase(account.publicUrl) ?? usableBase(healthInfo?.publicUrl) ?? (onLocalhost() ? null : usableBase(location.origin));
  }
  if (!onLocalhost()) return usableBase(location.origin);
  return usableBase(healthInfo?.tunnelUrl)
    ?? (healthInfo?.shared === false ? null : usableBase(healthInfo?.lan?.[0]));
}

const readHealth = () => fetch("/health", { credentials: "same-origin" })
  .then((response) => (response.ok ? response.json() : healthInfo))
  .catch(() => healthInfo);

async function resolvePublicBase() {
  if (account.enabled) {
    const info = healthInfo?.publicUrl ? healthInfo : await readHealth();
    if (info) healthInfo = info;
    return usableBase(account.publicUrl) ?? usableBase(info?.publicUrl) ?? (onLocalhost() ? null : usableBase(location.origin));
  }
  if (!onLocalhost()) return usableBase(location.origin);
  const [info, status] = await Promise.all([
    readHealth(),
    api("/api/sharing").then((value) => (value?.mode ? value : null)).catch(() => null),
  ]);
  if (info) healthInfo = info;
  if (status) {
    if (status.mode === "tunnel") return usableBase(status.url) ?? usableBase(info?.tunnelUrl);
    if (status.mode === "lan") return usableBase(status.url) ?? usableBase(info?.lan?.[0]);
    return null;
  }
  return usableBase(info?.tunnelUrl) ?? (info?.shared === false ? null : usableBase(info?.lan?.[0]));
}

/**
 * The link to this board that lets its receiver in. The plain address opens only for
 * people who already have access, so the owner's link carries an invitation.
 */
async function invitedBoardLink(id, base) {
  const key = `board:${id}`;
  const path = `/api/boards/${encodeURIComponent(id)}/invitations`;
  const saved = madeLinks.get(key);
  if (saved) {
    const listed = await api(path);
    if (listed?.invitations?.some((invite) => invite.id === saved.id)) return { url: inviteLink(saved, base), role: saved.role };
    madeLinks.delete(key);
  }
  const made = await api(path, { method: "POST", body: { role: "edit" } });
  if (!made?.token) throw new Error("The server did not return a link.");
  const entry = { id: made.id, name: made.name ?? "Guest", role: made.role ?? "edit", createdAt: made.createdAt ?? Date.now(), token: made.token, linkScope: "board", boardId: id, folderId: null };
  madeLinks.set(key, entry);
  return { url: inviteLink(entry, base), role: entry.role };
}

export async function copyBoardLink(id) {
  const base = await resolvePublicBase();
  if (!base) {
    if (state.board?.id === id) return openShare();
    toast("Turn on sharing first to get a link other people can open.", "warn");
    return;
  }
  let url = boardLink(id, base);
  let done = "Address copied. It opens only for people who already have access.";
  if (owner() && !account.enabled) {
    try {
      const link = await invitedBoardLink(id, base);
      url = link.url;
      done = `Link copied. Anyone who has it can ${link.role === "view" ? "view" : "edit"} this board.`;
    } catch (issue) {
      return toast(issue?.message ?? "Could not create the link.", "warn");
    }
  }
  if (await copyText(url)) return toast(done);
  const box = createDialog({ title: "Board link", className: "narrow share-dialog" });
  const card = linkDisplay({ label: "Board link", doneText: done });
  box.append(card.node);
  openModal(box, { focus: card.field });
  card.setUrl(url);
  card.selectManual(`Press ${copyKey()} to copy the link.`);
}

// --------------------------------------------------------------- link card

function linkDisplay({ label = "Invitation link", doneText = "Link copied.", manualText = null, showQr = true, shareTitle = null } = {}) {
  const field = el("input", {
    class: "share-link-input",
    type: "text",
    readonly: true,
    spellcheck: "false",
    autocomplete: "off",
    "aria-label": label,
  });
  field.value = "";
  const status = el("p", { class: "share-copy-status", role: "status" });
  const copyBtn = el("button", { class: "solid-btn share-copy-btn", type: "button", text: "Copy" });
  const qr = el("div", { class: "share-qr", role: "img", "aria-label": "QR code to open this link on a phone" });
  qr.hidden = true;
  const caption = el("p", { class: "share-qr-caption", text: "Scan to open on a phone" });
  caption.hidden = true;
  const shareBtn = shareTitle && typeof globalThis.navigator?.share === "function"
    ? el("button", { class: "ghost-btn share-sheet-btn", type: "button", text: "Share…", "aria-label": "Share link" })
    : null;
  let url = "";

  const setStatus = (kind, text) => {
    status.dataset.kind = kind;
    status.textContent = text;
  };
  const render = () => {
    field.value = url;
    if (showQr && url) {
      try {
        qr.innerHTML = qrSvg(url);
        qr.hidden = false;
        caption.hidden = false;
      } catch {
        qr.replaceChildren();
        qr.hidden = true;
        caption.hidden = true;
      }
    } else {
      qr.replaceChildren();
      qr.hidden = true;
      caption.hidden = true;
    }
  };
  const copy = async () => {
    if (!url) return false;
    let copied = false;
    try {
      copied = await copyText(url);
    } catch {
      copied = false;
    }
    if (copied) setStatus("done", doneText);
    else {
      setStatus("manual", manualText ?? `Press ${copyKey()} to copy the link.`);
      field.focus?.();
      field.select?.();
    }
    return copied;
  };
  copyBtn.addEventListener("click", () => {
    if (copyBtn.getAttribute("aria-disabled") === "true") return;
    copy();
  });
  if (shareBtn) {
    shareBtn.addEventListener("click", async () => {
      try {
        await globalThis.navigator.share({ title: shareTitle, url });
      } catch (error) {
        if (error?.name === "AbortError") return;
        setStatus("manual", "Could not open the share sheet. Copy the link instead.");
      }
    });
  }
  const side = el("div", { class: "share-link-side" }, [shareBtn, caption]);
  const meta = el("div", { class: "share-link-meta" }, [qr, side]);
  meta.hidden = !showQr && !shareBtn;
  const node = el("div", { class: "share-link-card" }, [
    el("div", { class: "share-link-row" }, [field, copyBtn]),
    meta,
    status,
  ]);
  return {
    node, field, copyBtn, shareBtn, qr, status,
    setUrl(value) {
      const next = value || "";
      if (next === url) return;
      url = next;
      setStatus("", "");
      render();
    },
    getUrl: () => url,
    copy,
    setStatus,
    selectManual(text) {
      setStatus("manual", text);
      field.focus?.();
      field.select?.();
    },
  };
}

// ----------------------------------------------------------------- pieces

function presenceSection(cleanups) {
  const people = el("div", { class: "share-people" });
  const note = el("p", { class: "hint share-presence-note", role: "status" });
  const person = (who, you) => el("span", { class: "share-person", style: peerStyle(who.color) }, [
    el("i", { "aria-hidden": "true", text: initials(who.name) }),
    el("span", { text: you && who.name !== "You" ? `${who.name} (you)` : who.name }),
  ]);
  const paint = () => {
    const paused = !state.serverless && (app.online === false || state.status === "offline");
    const peers = paused ? [] : [...app.peers.values()];
    people.replaceChildren(person(identity(), true), ...peers.map((peer) => person(peer)));
    note.textContent = paused
      ? "Reconnecting. Who else is here is unknown right now."
      : peers.length ? `${peers.length + 1} people are on this board.` : "Only you are here right now.";
  };
  paint();
  for (const event of ["peers", "status", "identity"]) cleanups.push(on(event, paint));
  return el("section", { class: "share-part share-now" }, [
    el("h3", { text: "On this board now" }),
    people,
    note,
  ]);
}

function roleChoices() {
  const group = uid("share-role");
  const edit = el("input", { type: "radio", name: group, value: "edit" });
  const view = el("input", { type: "radio", name: group, value: "view" });
  edit.checked = true;
  view.checked = false;
  const option = (input, text) => el("label", { class: "share-role-option" }, [input, el("span", { text })]);
  const node = el("fieldset", { class: "share-role" }, [
    el("legend", { class: "sr-only", text: "What people with the link can do" }),
    option(edit, "Can edit"),
    option(view, "Can view"),
  ]);
  return {
    node,
    edit,
    view,
    value: () => (view.checked ? "view" : "edit"),
    set: (role) => {
      edit.checked = role !== "view";
      view.checked = role === "view";
    },
  };
}

function roleLabel(role) {
  return role === "view" ? "Can view" : "Can edit";
}

function needsOwnFolder(boardId, folderId) {
  return !folderId
    || state.workspace.boards.some((board) => board.folderId === folderId && board.id !== boardId)
    || state.workspace.folders.some((folder) => folder.parentId === folderId);
}

function inviteLink(made, base) {
  const origin = usableBase(base);
  if (!origin || !made?.token) return null;
  if (made.linkScope === "board" && made.boardId) {
    const url = new URL(location.pathname || "/", origin);
    url.searchParams.set("board", made.boardId);
    return `${url.href}#${new URLSearchParams({ invite: made.token })}`;
  }
  return `${new URL("/", origin).href}#${new URLSearchParams({ invite: made.token })}`;
}

const madeLinks = new Map();

function linksSection({ box, loadPath, removePath, mapInvite, getCurrentMade, setCurrentMade, fallbackFocus }) {
  const list = el("div", { class: "share-links-list", role: "list" });
  const empty = el("p", { class: "hint share-links-empty" });
  const problem = el("p", { class: "form-error", role: "alert" });
  const node = el("section", { class: "share-part share-links" }, [
    el("h3", { text: "Links" }),
    list,
    empty,
    problem,
  ]);
  const refresh = async () => {
    problem.textContent = "";
    let result;
    try {
      result = await api(loadPath());
    } catch (error) {
      problem.textContent = `Could not load links: ${error.message}`;
      return [];
    }
    const invitations = result?.invitations ?? [];
    const current = getCurrentMade?.();
    if (current && !invitations.some((invite) => invite.id === current.id)) setCurrentMade?.(null);
    list.replaceChildren(...invitations.map((invite, index) => {
      const info = mapInvite(invite);
      const revoke = el("button", {
        class: "ghost-btn small danger share-revoke",
        type: "button",
        text: info.action,
        "aria-label": `${info.action} ${info.name}`,
      });
      const row = el("div", { class: "share-link-item", role: "listitem" }, [
        el("div", { class: "share-link-info" }, [
          el("strong", { text: info.name }),
          el("small", { text: info.detail }),
        ]),
        revoke,
      ]);
      revoke.addEventListener("click", async () => {
        if (revoke.getAttribute("aria-disabled") === "true") return;
        revoke.setAttribute("aria-disabled", "true");
        try {
          await api(removePath(invite), { method: "DELETE" });
          if (getCurrentMade?.()?.id === invite.id) setCurrentMade?.(null);
          await refresh();
          if (!box.open) return;
          const buttons = list.querySelectorAll(".share-revoke");
          (buttons[Math.min(index, buttons.length - 1)] ?? fallbackFocus?.()).focus?.();
        } catch (error) {
          problem.textContent = error.message;
          revoke.setAttribute("aria-disabled", "false");
        }
      });
      return row;
    }));
    empty.hidden = invitations.length > 0;
    empty.textContent = invitations.length ? "" : "No links yet.";
    return invitations;
  };
  return { node, refresh };
}

// ------------------------------------------------------------ owner (local)

function currentOwnerBase(sharing, hosted) {
  if (hosted) {
    return usableBase(account.publicUrl) ?? usableBase(healthInfo?.publicUrl) ?? (onLocalhost() ? null : usableBase(location.origin));
  }
  if (!onLocalhost()) return usableBase(location.origin);
  if (sharing?.mode) {
    if (sharing.mode === "tunnel") return usableBase(sharing.url) ?? usableBase(healthInfo?.tunnelUrl);
    if (sharing.mode === "lan") return usableBase(sharing.url) ?? (healthInfo?.shared === false ? null : usableBase(healthInfo?.lan?.[0]));
    return null;
  }
  return usableBase(healthInfo?.tunnelUrl) ?? (healthInfo?.shared === false ? null : usableBase(healthInfo?.lan?.[0]));
}

async function buildOwnerLocal(box, body, cleanups, { boardId, folderId }) {
  const isFolder = Boolean(folderId);
  const targetKey = isFolder ? `folder:${folderId}` : `board:${boardId}`;
  const displayName = isFolder ? folderById(folderId)?.name ?? "folder" : state.board.name;
  const basePath = isFolder ? `/api/folders/${encodeURIComponent(folderId)}/invitations` : `/api/boards/${encodeURIComponent(boardId)}/invitations`;

  let sharing = await api("/api/sharing").then((value) => (value?.mode ? value : null)).catch(() => null);
  if (!box.open) return;
  healthInfo = await readHealth();
  if (!box.open) return;

  let currentMade = null;
  let busy = null;
  let currentOp = null;
  let opSeq = 0;
  let whereProblem = null;
  const links = { refresh: async () => [] };

  const setSharing = (next) => {
    if (!next) return;
    sharing = { ...(sharing ?? {}), ...next };
  };

  // ---------- top: anyone with the link
  const role = roleChoices();
  const copyBtn = el("button", { class: "primary-btn share-primary", type: "button", text: "Copy link" });
  const nameId = uid("share-name");
  const nameInput = el("input", {
    class: "text-input",
    type: "text",
    id: nameId,
    maxlength: "80",
    autocomplete: "off",
    placeholder: "For example, Sam",
  });
  const nameToggle = el("button", {
    class: "share-name-toggle",
    type: "button",
    text: "Name this link",
    "aria-expanded": "false",
    "aria-controls": nameId,
  });
  const nameField = el("div", { class: "share-name-field", hidden: true }, [
    el("label", { for: nameId, text: "Link name" }),
    nameInput,
  ]);
  nameToggle.addEventListener("click", () => {
    const opening = nameField.hidden;
    nameField.hidden = !opening;
    nameToggle.setAttribute("aria-expanded", String(opening));
    if (opening) nameInput.focus?.();
  });
  nameInput.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    copyBtn.click();
  });

  const progressTitle = el("strong");
  const progressPhase = el("p");
  progressPhase.hidden = true;
  const progressText = el("div", { class: "share-progress-text", role: "status", "aria-live": "polite" }, [progressTitle, progressPhase]);
  const cancelBtn = el("button", { class: "ghost-btn small share-cancel", type: "button", text: "Cancel" });
  const progress = el("div", { class: "share-progress", hidden: true }, [progressText, cancelBtn]);
  const error = el("p", { class: "form-error", role: "alert" });

  const top = el("section", { class: "share-part share-top" }, [
    el("h3", { text: "Anyone with the link" }),
    el("div", { class: "share-top-row" }, [role.node, copyBtn]),
    nameToggle,
    nameField,
    progress,
    error,
  ]);

  // ---------- secondary: where it works
  const anywhereBtn = el("button", { class: "share-where-btn", type: "button", text: "Anywhere (internet)", "aria-pressed": "false" });
  const lanBtn = el("button", { class: "share-where-btn", type: "button", text: "Only on my network", "aria-pressed": "false" });
  const stopBtn = el("button", { class: "share-stop", type: "button", text: "Stop sharing" });
  const whereError = el("p", { class: "form-error", role: "alert" });
  const whereNote = el("p", { class: "share-where-note" });
  const where = el("section", { class: "share-part share-where", "aria-label": "Where the link works" }, [
    el("h3", { text: "Where it works" }),
    el("div", { class: "share-where-options" }, [anywhereBtn, lanBtn, stopBtn]),
    whereNote,
    whereError,
  ]);

  // ---------- current link + QR
  const linkCard = linkDisplay({
    label: "Invitation link",
    doneText: "Link copied.",
    showQr: true,
    shareTitle: `Join “${displayName}” on Quanta`,
  });
  linkCard.node.hidden = true;
  const note = el("p", { class: "share-note", text: "Works while this computer is on and Quanta is running. You may need a new internet link after a restart." });
  const linkPart = el("section", { class: "share-part share-link-part" }, [linkCard.node, note]);

  const presence = presenceSection(cleanups);

  const ownLinks = linksSection({
    box,
    loadPath: () => basePath,
    removePath: (invite) => `${basePath}/${encodeURIComponent(invite.id)}`,
    mapInvite: (invite) => ({
      name: invite.name || "Guest",
      detail: [roleLabel(invite.role), invite.createdAt ? `made ${relativeTime(invite.createdAt)}` : ""].filter(Boolean).join(" · "),
      action: "Revoke",
    }),
    getCurrentMade: () => currentMade,
    setCurrentMade: (value) => {
      currentMade = value;
      if (!value) madeLinks.delete(targetKey);
      paint();
    },
    fallbackFocus: () => copyBtn,
  });
  links.refresh = ownLinks.refresh;

  body.append(top, where, linkPart, presence, ownLinks.node);

  const baseFor = () => currentOwnerBase(sharing, false);

  function paintProgress() {
    if (!busy) {
      progress.hidden = true;
      progressTitle.textContent = "";
      progressPhase.hidden = true;
      progressPhase.textContent = "";
      return;
    }
    progress.hidden = false;
    let title = "Creating your link";
    let phase = "";
    if (busy === "tunnel") {
      title = "Turning on the internet link";
      phase = sharing?.phase ?? "Preparing the link";
    } else if (busy === "lan") title = "Turning on network sharing";
    else if (busy === "stop") title = "Stopping sharing";
    else if (busy === "creating") title = "Creating your link";
    progressTitle.textContent = title;
    progressPhase.hidden = !phase;
    progressPhase.textContent = phase;
  }

  function paint() {
    if (!box.open) return;
    paintProgress();
    const isBusy = Boolean(busy);
    const can = sharing?.canControl !== false;
    const mode = sharing?.mode ?? "local";
    copyBtn.setAttribute("aria-disabled", String(isBusy));
    role.edit.disabled = isBusy;
    role.view.disabled = isBusy;
    nameToggle.disabled = isBusy;
    nameInput.disabled = isBusy;
    cancelBtn.disabled = false;
    anywhereBtn.setAttribute("aria-disabled", String(isBusy || !can));
    lanBtn.setAttribute("aria-disabled", String(isBusy || !can));
    stopBtn.setAttribute("aria-disabled", String(isBusy || !can));
    anywhereBtn.setAttribute("aria-pressed", String(mode === "tunnel"));
    lanBtn.setAttribute("aria-pressed", String(mode === "lan"));
    stopBtn.hidden = !sharing || mode === "local";
    whereNote.textContent = sharing?.reason || (sharing?.canControl === false ? "Change sharing from the computer running Quanta." : sharing?.mode === "tunnel" && sharing.service ? `The link goes through ${sharing.service}. It works while Quanta is running here.` : sharing && mode === "local" && !baseFor() ? "Copy link turns on the internet link first." : "");
    whereError.textContent = whereProblem ?? sharing?.error ?? "";
    const base = baseFor();
    const link = currentMade && base ? inviteLink(currentMade, base) : null;
    linkCard.setUrl(link ?? "");
    linkCard.node.hidden = !link;
    linkCard.copyBtn.setAttribute("aria-disabled", String(isBusy));
  }

  function startOp(kind) {
    const op = { id: ++opSeq, kind, cancelled: false };
    currentOp = op;
    busy = kind;
    paint();
    return op;
  }

  function endOp(op) {
    if (currentOp !== op) return;
    currentOp = null;
    busy = null;
    paint();
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  async function pollSharing(op) {
    let missed = 0;
    while (box.open && !op.cancelled) {
      if (!sharing?.busy) return true;
      paint();
      await sleep(SHARING_POLL_MS);
      if (!box.open || op.cancelled) return false;
      try {
        const next = await api("/api/sharing");
        if (!box.open || op.cancelled) return false;
        setSharing(next);
        missed = 0;
        paint();
      } catch (issue) {
        if (++missed < 6) continue;
        throw issue;
      }
    }
    return false;
  }

  async function turnOnTunnel(op) {
    const response = await api("/api/sharing", { method: "POST", headers: SHARING_HEADERS, body: { mode: "tunnel" } });
    if (!box.open || op.cancelled) return null;
    setSharing(response);
    paint();
    if (sharing?.busy) {
      const done = await pollSharing(op);
      if (!done || !box.open || op.cancelled) return null;
    }
    if (sharing?.error) {
      const issue = new Error(sharing.error);
      issue.sharingError = true;
      throw issue;
    }
    healthInfo = await readHealth().catch(() => healthInfo);
    const base = baseFor();
    if (sharing?.mode !== "tunnel" || !base) {
      whereProblem = "Could not turn on the internet link. Try again in a moment.";
      const issue = new Error(whereProblem);
      issue.sharingError = true;
      throw issue;
    }
    return base;
  }

  function cancelOperation() {
    const op = currentOp;
    if (!op) return;
    op.cancelled = true;
    currentOp = null;
    const wasTunnel = op.kind === "tunnel";
    busy = null;
    paint();
    if (box.open) copyBtn.focus?.();
    if (wasTunnel) {
      api("/api/sharing", { method: "POST", headers: SHARING_HEADERS, body: { mode: "local" } })
        .then(async (next) => {
          if (!box.open || currentOp) return;
          setSharing(next);
          healthInfo = await readHealth().catch(() => healthInfo);
          if (box.open) paint();
        })
        .catch(() => {});
    }
  }
  cancelBtn.addEventListener("click", cancelOperation);

  async function changeWhere(mode) {
    if (busy || !box.open) return;
    if (sharing?.mode === mode && !sharing?.busy) return;
    error.textContent = "";
    whereProblem = null;
    const op = startOp(mode === "tunnel" ? "tunnel" : mode === "lan" ? "lan" : "stop");
    try {
      if (mode === "tunnel") {
        const base = await turnOnTunnel(op);
        if (!base || op.cancelled) return;
      } else {
        const response = await api("/api/sharing", { method: "POST", headers: SHARING_HEADERS, body: { mode } });
        if (!box.open || op.cancelled) return;
        setSharing(response);
        if (response?.error) whereProblem = response.error;
        healthInfo = await readHealth().catch(() => healthInfo);
      }
    } catch (issue) {
      if (op.cancelled) return;
      whereProblem = issue?.message ?? (mode === "tunnel" ? "Could not turn on the internet link." : "Could not change sharing.");
    } finally {
      endOp(op);
    }
  }

  anywhereBtn.addEventListener("click", () => {
    if (anywhereBtn.getAttribute("aria-disabled") === "true") return;
    changeWhere("tunnel");
  });
  lanBtn.addEventListener("click", () => {
    if (lanBtn.getAttribute("aria-disabled") === "true") return;
    changeWhere("lan");
  });
  stopBtn.addEventListener("click", () => {
    if (stopBtn.getAttribute("aria-disabled") === "true") return;
    changeWhere("local");
  });

  copyBtn.addEventListener("click", async () => {
    if (busy || !box.open) return;
    error.textContent = "";
    const chosenRole = role.value();
    const chosenName = nameInput.value.trim();
    const reuse = Boolean(currentMade && currentMade.role === chosenRole && (!chosenName || chosenName === currentMade.name));
    const needTunnel = !baseFor();
    if (reuse && !needTunnel) {
      await linkCard.copy();
      return;
    }
    const op = startOp(needTunnel ? "tunnel" : "creating");
    try {
      if (needTunnel) {
        const base = await turnOnTunnel(op);
        if (!base || op.cancelled || !box.open) return;
      }
      if (!box.open || op.cancelled) return;
      if (!reuse) {
        op.kind = "creating";
        busy = "creating";
        paint();
        const made = await api(basePath, {
          method: "POST",
          body: { role: chosenRole, ...(chosenName ? { name: chosenName } : {}) },
        });
        if (!box.open || op.cancelled) return;
        if (!made?.token) throw new Error("The server did not return a link.");
        const entry = {
          id: made.id,
          name: made.name ?? (chosenName || "Guest"),
          role: made.role ?? chosenRole,
          createdAt: made.createdAt ?? Date.now(),
          token: made.token,
          linkScope: isFolder ? "folder" : "board",
          boardId,
          folderId,
        };
        currentMade = entry;
        madeLinks.set(targetKey, entry);
        nameInput.value = "";
        nameField.hidden = true;
        nameToggle.setAttribute("aria-expanded", "false");
        paint();
        await links.refresh().catch(() => {});
        if (!box.open || op.cancelled) return;
      } else {
        paint();
      }
      if (!linkCard.getUrl()) throw new Error("Could not build the link. Turn sharing on and try again.");
      await linkCard.copy();
    } catch (issue) {
      if (!op.cancelled && box.open && !issue?.sharingError) {
        error.textContent = issue?.message ?? "Could not create the link.";
      }
    } finally {
      endOp(op);
    }
  });

  // Restore the last link made in this tab, if it still exists.
  const listed = await links.refresh().catch(() => []);
  if (!box.open) return;
  const saved = madeLinks.get(targetKey);
  if (saved) {
    if (listed.some((invite) => invite.id === saved.id)) {
      currentMade = saved;
      role.set(saved.role);
      paint();
    } else madeLinks.delete(targetKey);
  }

  // A tunnel may already be starting from another tab.
  if (sharing?.busy) {
    const op = startOp(sharing.busy);
    (async () => {
      try {
        const done = await pollSharing(op);
        if (!done || !box.open || op.cancelled) return;
        if (sharing?.error) whereProblem = sharing.error;
        healthInfo = await readHealth().catch(() => healthInfo);
      } catch (issue) {
        if (!op.cancelled) whereProblem = issue?.message ?? "Could not finish sharing.";
      } finally {
        endOp(op);
      }
    })();
  }

  paint();
  if (box.open) copyBtn.focus?.();
}

// ---------------------------------------------------------- owner (hosted)

async function buildOwnerHosted(box, body, cleanups, { boardId, folderId }) {
  const isFolder = Boolean(folderId);
  const boardRoom = !isFolder;
  let listFolder = isFolder ? folderId : state.board.folderId ?? null;
  let currentMade = null;
  let busy = false;
  let links = { refresh: async () => [] };
  let listNode = null;

  healthInfo = await readHealth().catch(() => healthInfo);
  if (!box.open) return;

  const hostedBase = () => usableBase(account.publicUrl) ?? usableBase(healthInfo?.publicUrl) ?? (onLocalhost() ? null : usableBase(location.origin));

  const role = roleChoices();
  const emailId = uid("share-email");
  const email = el("input", {
    class: "text-input",
    type: "email",
    id: emailId,
    required: true,
    maxlength: "254",
    autocomplete: "email",
    placeholder: "teammate@example.com",
  });

  let scope = null;
  if (boardRoom) {
    const scopeGroup = uid("share-scope");
    const onlyBoard = el("input", { type: "radio", name: scopeGroup, value: "board" });
    const wholeFolder = el("input", { type: "radio", name: scopeGroup, value: "folder" });
    onlyBoard.checked = true;
    wholeFolder.checked = false;
    const onlyTitle = el("strong", { text: "This board only" });
    const onlyDetail = el("small");
    const folderTitle = el("strong");
    const folderDetail = el("small");
    const folder = () => folderById(state.board.folderId);
    const paintScope = () => {
      const f = folder();
      onlyDetail.textContent = needsOwnFolder(boardId, state.board.folderId)
        ? "A shared folder of its own, with just this board."
        : `In “${f?.name}”, which has only this board.`;
      folderTitle.textContent = f ? `Folder “${f.name}”` : "A whole folder";
      folderDetail.textContent = f ? "Every board in it and its subfolders." : "This board is not in a folder yet.";
      wholeFolder.disabled = !f;
    };
    paintScope();
    scope = el("fieldset", { class: "share-scope" }, [
      el("legend", { text: "What can they open?" }),
      el("label", { class: "share-scope-option" }, [onlyBoard, el("span", {}, [onlyTitle, onlyDetail])]),
      el("label", { class: "share-scope-option" }, [wholeFolder, el("span", {}, [folderTitle, folderDetail])]),
    ]);
    scope.onlyBoard = onlyBoard;
    scope.wholeFolder = wholeFolder;
  }

  const nameId = uid("share-name");
  const nameInput = el("input", {
    class: "text-input",
    type: "text",
    id: nameId,
    maxlength: "80",
    autocomplete: "off",
    placeholder: "For example, Sam",
  });
  const nameToggle = el("button", {
    class: "share-name-toggle",
    type: "button",
    text: "Name this link",
    "aria-expanded": "false",
    "aria-controls": nameId,
  });
  const nameField = el("div", { class: "share-name-field", hidden: true }, [
    el("label", { for: nameId, text: "Link name" }),
    nameInput,
  ]);
  nameToggle.addEventListener("click", () => {
    const opening = nameField.hidden;
    nameField.hidden = !opening;
    nameToggle.setAttribute("aria-expanded", String(opening));
    if (opening) nameInput.focus?.();
  });
  nameInput.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    submit.click();
  });

  const submit = el("button", { class: "primary-btn share-primary", type: "button", text: "Create invite link" });
  const error = el("p", { class: "form-error", role: "alert" });
  email.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    submit.click();
  });
  const form = el("section", { class: "share-part share-top share-hosted" }, [
    el("h3", { text: "Invite people by email" }),
    scope,
    role.node,
    el("label", { class: "field-label", for: emailId, text: "Email address" }),
    email,
    submit,
    nameToggle,
    nameField,
    error,
  ]);

  const linkCard = linkDisplay({
    label: "Invitation link",
    doneText: "Link copied.",
    showQr: true,
    shareTitle: `Join “${isFolder ? folderById(folderId)?.name : state.board.name}” on Quanta`,
  });
  linkCard.node.hidden = true;
  const linkNote = el("p", { class: "hint share-hosted-note", text: "Send this link to your teammate. It works once, with their email address, for 7 days." });
  linkNote.hidden = true;
  const linkPart = el("section", { class: "share-part share-link-part" }, [linkCard.node, linkNote]);

  const ownLinks = linksSection({
    box,
    loadPath: () => (listFolder ? `/api/folders/${encodeURIComponent(listFolder)}/invitations` : ""),
    removePath: (invite) => `/api/folders/${encodeURIComponent(listFolder)}/invitations/${encodeURIComponent(invite.id)}`,
    mapInvite: (invite) => {
      const name = invite.member?.name || invite.name || invite.email || "Guest";
      const parts = [];
      if (invite.role) parts.push(roleLabel(invite.role));
      if (invite.member) parts.push(invite.member.email);
      else if (invite.email) parts.push(invite.expiresAt && invite.expiresAt < Date.now() ? `${invite.email} · Invitation expired` : `${invite.email} · Not accepted yet`);
      if (invite.createdAt) parts.push(`made ${relativeTime(invite.createdAt)}`);
      return {
        name,
        detail: parts.join(" · "),
        action: invite.member ? "Remove" : "Revoke",
      };
    },
    getCurrentMade: () => currentMade,
    setCurrentMade: (value) => {
      currentMade = value;
      paintLink();
    },
    fallbackFocus: () => submit,
  });
  links = ownLinks;
  listNode = ownLinks.node;
  listNode.hidden = !listFolder;

  const presence = presenceSection(cleanups);
  body.append(form, linkPart, presence, ownLinks.node);

  function paintLink() {
    const base = hostedBase();
    const link = currentMade && base ? inviteLink(currentMade, base) : null;
    linkCard.setUrl(link ?? "");
    linkCard.node.hidden = !link;
    linkNote.hidden = !link;
    linkCard.copyBtn.setAttribute("aria-disabled", String(busy));
  }

  function paint() {
    if (!box.open) return;
    submit.setAttribute("aria-disabled", String(busy));
    role.edit.disabled = busy;
    role.view.disabled = busy;
    email.disabled = busy;
    paintLink();
  }

  submit.addEventListener("click", async () => {
    if (busy) return;
    error.textContent = "";
    const value = email.value.trim();
    if (!value || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
      error.textContent = "Enter the email address of the person you want to invite.";
      email.focus?.();
      return;
    }
    if (!hostedBase()) {
      error.textContent = "This workspace has no public address for invitation links yet.";
      return;
    }
    busy = true;
    paint();
    try {
      const chosenRole = role.value();
      const chosenName = nameInput.value.trim();
      let boardOnly = false;
      let target = isFolder ? folderId : state.board.folderId ?? null;
      if (boardRoom) {
        boardOnly = !scope.wholeFolder.checked;
        if (boardOnly && needsOwnFolder(boardId, target)) {
          const created = await createFolder(state.board.name, target ?? null);
          await moveBoard(boardId, created.id);
          target = created.id;
        }
      }
      if (!target) throw new Error("Choose a folder to invite people to.");
      const made = await api(`/api/folders/${encodeURIComponent(target)}/invitations`, {
        method: "POST",
        body: { email: value, role: chosenRole, ...(chosenName ? { name: chosenName } : {}) },
      });
      if (!box.open) return;
      if (!made?.token) throw new Error("The server did not return an invitation link.");
      const entry = {
        id: made.id,
        name: made.name ?? value,
        role: made.role ?? chosenRole,
        createdAt: made.createdAt ?? Date.now(),
        token: made.token,
        linkScope: boardId ? "board" : "folder",
        boardId: boardId ?? null,
        folderId: target,
        hosted: true,
      };
      currentMade = entry;
      email.value = "";
      nameInput.value = "";
      nameField.hidden = true;
      nameToggle.setAttribute("aria-expanded", "false");
      listFolder = target;
      listNode.hidden = false;
      paint();
      await links.refresh().catch(() => {});
      if (!box.open) return;
      if (!linkCard.getUrl()) throw new Error("Could not build the invitation link.");
      await linkCard.copy();
    } catch (issue) {
      if (box.open) error.textContent = issue?.message ?? "Could not create the invitation.";
    } finally {
      busy = false;
      paint();
    }
  });

  if (listFolder) await links.refresh().catch(() => []);
  if (!box.open) return;
  paint();
  email.focus?.();
}

// --------------------------------------------------------------- guest view

async function guestBase() {
  if (account.enabled) {
    if (account.publicUrl) return usableBase(account.publicUrl);
    const info = await readHealth();
    if (info) healthInfo = info;
    return usableBase(account.publicUrl) ?? usableBase(info?.publicUrl) ?? (onLocalhost() ? null : usableBase(location.origin));
  }
  if (!onLocalhost()) return usableBase(location.origin);
  const info = await readHealth();
  if (info) healthInfo = info;
  return usableBase(info?.tunnelUrl) ?? (info?.shared === false ? null : usableBase(info?.lan?.[0]));
}

async function buildGuestShare(box, body, cleanups) {
  const presence = presenceSection(cleanups);
  const card = linkDisplay({
    label: "Board address",
    doneText: "Address copied.",
    manualText: `Press ${copyKey()} to copy the address.`,
    showQr: false,
  });
  const note = el("p", { class: "hint share-address-note", text: "Anyone who already has access can open this board at this address." });
  const address = el("section", { class: "share-part share-address" }, [
    el("h3", { text: "Board address" }),
    card.node,
    note,
  ]);
  body.append(presence, address);
  const base = await guestBase();
  if (!box.open) return;
  if (base) {
    card.setUrl(boardLink(state.board.id, base));
    note.textContent = "Copy this address to share it with someone who already has access.";
  } else {
    card.node.hidden = true;
    note.textContent = "Ask the person sharing this board for its address.";
  }
  if (box.open && base) card.copyBtn.focus?.();
}

// ------------------------------------------------------------------ dialog

export async function openShare({ folderId = null } = {}) {
  const folder = folderId ? folderById(folderId) : null;
  if (folderId && !owner()) return toast("The workspace owner manages invitations.");
  if (folderId && !folder) return toast("That folder is no longer here.");
  if (!folderId && !state.board) return;
  const boardId = folder ? null : state.board.id;
  const targetName = folder ? folder.name : state.board.name;
  const box = createDialog({ title: `Share “${targetName}”`, className: "share-dialog" });
  const body = el("div", { class: "share-body" });
  box.append(body);
  const cleanups = [];
  openModal(box, {
    onClose: () => {
      cleanups.splice(0).forEach((stop) => stop?.());
    },
  });
  cleanups.push(on("board:opened", (doc) => {
    if (boardId && doc?.id !== boardId) closeModal(box);
  }));

  try {
    if (demo || state.serverless) {
      body.replaceChildren(el("section", { class: "share-part share-offline" }, [
        el("h3", { text: "Sharing" }),
        el("p", {
          class: "hint",
          text: demo
            ? "This demo keeps boards in your browser. Install Quanta to share boards."
            : "Quanta's server isn't running, so boards can't be shared from this page.",
        }),
      ]));
      return box;
    }
    if (!owner()) {
      await buildGuestShare(box, body, cleanups);
      return box;
    }
    if (account.enabled) {
      await buildOwnerHosted(box, body, cleanups, { boardId, folderId });
      return box;
    }
    await buildOwnerLocal(box, body, cleanups, { boardId, folderId });
  } catch (issue) {
    if (!box.open) return box;
    body.replaceChildren(el("section", { class: "share-part share-offline" }, [
      el("p", { class: "form-error", role: "alert", text: issue?.message ?? "Could not open sharing." }),
    ]));
  }
  return box;
}
