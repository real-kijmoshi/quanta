// One place to share: the board's link, invitations with an explicit scope,
// who is here now, and who has access.

import { app, copyText, demo, el, identity, initials, on, peerStyle, toast } from "./core.js";
import { api, createFolder, loadWorkspace, moveBoard, state } from "./doc.js";
import { closeModal, createDialog, openModal } from "./dialog.js";
import { account } from "./account.js";
import { confirmSheet } from "./ui.js";

let healthInfo = null;
on("health", (info) => {
  healthInfo = info;
});

const onLocalhost = () => /^(localhost|127\.|\[::1\])/.test(location.hostname);
const owner = () => state.workspace.access?.owner !== false;
const folderById = (id) => state.workspace.folders.find((folder) => folder.id === id) ?? null;
const copyKey = () => (/Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? "") ? "⌘C" : "Ctrl+C");

export function boardLink(id, base = location.origin) {
  return `${new URL(base).origin}${location.pathname}?board=${id}`;
}

// Where other people reach this server: the tunnel, then the network, then
// whatever address this page was opened on. Null means only this computer can.
export function shareBase() {
  if (!onLocalhost()) return location.origin;
  return healthInfo?.tunnelUrl ?? healthInfo?.lan?.[0] ?? null;
}

/** A link with its Copy button. Falls back to selecting the text. With `share`, also the device's share sheet. */
function linkRow(url, { name = "Board link", button = "Copy link", done = "Link copied", share = null } = {}) {
  const field = el("input", { value: url, readonly: true, "aria-label": name, onclick: (event) => event.target.select() });
  const status = el("p", { class: "copy-status", role: "status" });
  const copy = async () => {
    const requested = field.value;
    const copied = await copyText(requested);
    if (requested !== field.value) return;
    status.dataset.kind = copied ? "done" : "manual";
    if (copied) status.textContent = `${done}.`;
    else {
      field.focus();
      field.select();
      status.textContent = `Press ${copyKey()} to copy the selected link.`;
    }
  };
  const nativeShare = share && navigator.share ? el("button", {
    class: "ghost-btn",
    type: "button",
    text: "Share…",
    onclick: async () => {
      try { await navigator.share({ title: share, url: field.value }); }
      catch (error) {
        // Closing the share sheet is not a failure.
        if (error?.name === "AbortError") return;
        status.dataset.kind = "manual";
        status.textContent = "Could not open the share sheet. Copy the link instead.";
      }
    },
  }) : null;
  const node = el("div", {}, [
    el("div", { class: "share-link" }, [field, el("button", { class: "solid-btn", type: "button", text: button, onclick: copy }), nativeShare]),
    status,
  ]);
  const setAddress = (address) => {
    if (field.value === address) return;
    field.value = address;
    status.textContent = "";
  };
  return { node, field, copy, setAddress };
}

export async function copyBoardLink(id) {
  const base = shareBase();
  const url = boardLink(id, base ?? location.origin);
  if (await copyText(url)) return toast(base ? "Link copied" : "Link copied. It works only on this computer.");
  const box = createDialog({ title: "Board link", className: "narrow" });
  const row = linkRow(url);
  box.append(row.node);
  openModal(box, { focus: row.field });
  row.copy();
}

function commandRow(label, command) {
  const code = el("code", { text: command });
  return el("div", { class: "share-command" }, [
    el("span", { text: label }),
    code,
    el("button", {
      class: "ghost-btn small",
      type: "button",
      text: "Copy",
      "aria-label": `Copy command: ${command}`,
      onclick: async () => toast((await copyText(command)) ? "Command copied" : `Select the command and press ${copyKey()}.`, "warn"),
    }),
  ]);
}

const section = (title, children) => el("section", { class: "share-section" }, [title ? el("h3", { text: title }) : null, ...children]);

// ------------------------------------------------------------------ presence

function presenceSection(cleanups) {
  const people = el("div", { class: "share-people" });
  const note = el("p", { class: "hint", role: "status" });
  const person = (who, you) => el("span", { class: "person", style: peerStyle(who.color) }, [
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
  return section("On this board now", [people, note]);
}

// --------------------------------------------------------------------- reach

/**
 * Who can reach this server, with the owner's buttons to open it up or close it
 * again. `changed` runs after each change so the links can be repainted.
 */
function reachSection({ box, sharing, address, changed }) {
  const node = el("div", { class: "share-reach" });
  let watching = false;
  let remember = sharing.remembered;
  let failure = null;

  const paint = () => {
    const { mode, busy, phase, canControl, reason } = sharing;
    const problem = failure ?? sharing.error;
    const action = (text, className, onclick) => el("button", { class: className, type: "button", text, onclick });
    const choice = (text, className, next, detail) => el("div", { class: "reach-choice" }, [action(text, className, () => change(next)), el("p", { class: "hint", text: detail })]);
    const keep = () => {
      if (!canControl || !sharing.canRemember) return null;
      const input = el("input", { type: "checkbox", name: "rememberSharing" });
      input.checked = remember;
      input.addEventListener("change", () => {
        remember = input.checked;
        // Already shared: save or forget straight away.
        if (sharing.mode !== "local") change(sharing.mode);
      });
      return el("label", { class: "reach-remember" }, [input, el("span", { text: "Share this way again next time Quanta starts" })]);
    };
    const alert = el("p", { class: "form-error", role: "alert", text: problem ?? "" });

    if (busy) {
      const tunnel = busy === "tunnel";
      node.replaceChildren(el("div", { class: "share-status" }, [
        el("strong", { text: tunnel ? "Creating your internet link…" : busy === "lan" ? "Turning on network sharing…" : "Stopping sharing…" }),
        el("p", { role: "status", text: tunnel ? `${phase ?? "Preparing Cloudflare"}. This can take a minute.` : "One moment." }),
        tunnel ? action("Cancel", "ghost-btn small", () => change("local")) : null,
      ]));
    } else if (mode === "local" && !address()) {
      node.replaceChildren(el("div", { class: "share-warning" }, [
        el("strong", { text: "Only this computer can open this board" }),
        ...(canControl ? [
          el("p", { text: "Choose how your friend reaches it:" }),
          choice("Share on my network", "solid-btn", "lan", "For someone on the same Wi-Fi or cable network. If your computer asks, allow Node.js on private networks."),
          choice("Share over the internet", "ghost-btn", "tunnel", "For anyone, anywhere, through a free Cloudflare link. The first time, Quanta downloads Cloudflare's connector (cloudflared)."),
          keep(),
        ] : [
          el("p", { text: reason }),
          commandRow("Same network", "quanta restart --share"),
          commandRow("Internet", "quanta restart --tunnel"),
        ]),
        alert,
      ]));
    } else if (mode !== "local") {
      const shown = address();
      node.replaceChildren(el("div", { class: "share-status" }, [
        el("strong", { text: mode === "tunnel" ? "Shared over the internet" : "Shared on your network" }),
        el("p", { text: shown ? `People you invite can reach Quanta at ${shown}` : "No network address was found. Join Wi-Fi or plug in a cable." }),
        ...(canControl ? [
          el("div", { class: "sheet-actions" }, [
            mode === "lan" ? action("Use an internet link instead", "ghost-btn small", () => change("tunnel")) : null,
            action("Stop sharing", "ghost-btn small danger", () => change("local")),
          ]),
          el("p", { class: "hint", text: "Stopping disconnects others at once. Invitations work again the next time you share; revoke one below to end it." }),
          keep(),
        ] : [el("p", { class: "hint", text: reason })]),
        alert,
      ]));
    } else node.replaceChildren();
  };

  const settle = async () => {
    await changed();
    paint();
  };
  // A tunnel takes a while: follow it until the server says it is done.
  const watch = async () => {
    if (watching) return false;
    watching = true;
    let missed = 0;
    try {
      while (sharing.busy && box.open) {
        await new Promise((resolve) => setTimeout(resolve, 700));
        try {
          sharing = await api("/api/sharing");
          missed = 0;
        } catch (error) {
          // The server swaps its listening address mid-change; give it a moment.
          if (++missed < 6) continue;
          sharing = { ...sharing, busy: null };
          throw error;
        }
        paint();
      }
    } finally { watching = false; }
    return box.open;
  };
  const change = async (mode) => {
    const before = sharing.mode;
    failure = null;
    const body = { mode };
    // Unticked leaves the saved default alone, unless it was just unticked here.
    if (remember) body.remember = true;
    else if (sharing.remembered && mode === sharing.mode) body.remember = false;
    node.querySelectorAll("button").forEach((button) => { button.disabled = true; });
    try {
      sharing = await api("/api/sharing", { method: "POST", headers: { "content-type": "application/json", "x-quanta-request": "sharing" }, body });
      paint();
      if (!(await watch())) return;
    } catch (error) {
      failure = error.message;
    }
    await settle();
    const opened = !sharing.busy && sharing.mode !== "local" && sharing.mode !== before;
    if (opened) node.dispatchEvent(new CustomEvent("shared"));
  };

  paint();
  if (sharing.busy) watch().then((open) => open && settle()).catch((error) => { failure = error.message; paint(); });
  return { node, paint };
}

// -------------------------------------------------------------------- access

function accessSection(folderId, cleanups, revoked) {
  const list = el("div", { class: "folder-members", tabindex: "-1" });
  const via = el("p", { class: "hint" });
  const node = section("People with access", [list, via]);
  const refresh = async () => {
    const id = folderId();
    node.hidden = !id;
    if (!id) return;
    const { invitations } = await api(`/api/folders/${id}/invitations`);
    const member = (invite) => {
      const name = invite.member?.name || invite.name;
      const detail = invite.member ? `${invite.member.email} · Can view and edit`
        : invite.expiresAt && invite.expiresAt < Date.now() ? "Invitation expired"
          : account.enabled ? `${invite.email} · Invitation not accepted yet` : "Can view and edit · Invite link";
      return el("div", { class: "folder-member" }, [
        el("span", { class: "member-initial", "aria-hidden": "true", text: (name[0] ?? "?").toUpperCase() }),
        el("div", { class: "member-name" }, [el("strong", { text: name }), el("small", { text: detail })]),
        el("button", {
          class: "ghost-btn small danger",
          type: "button",
          text: invite.member ? "Remove" : "Revoke",
          "aria-label": `${invite.member ? "Remove" : "Revoke the invitation for"} ${name}`,
          onclick: async () => {
            try {
              await api(`/api/folders/${id}/invitations/${invite.id}`, { method: "DELETE" });
              revoked?.(invite.id);
              await refresh();
              list.focus();
              await loadWorkspace();
            } catch (error) { toast(error.message, "bad"); }
          },
        }),
      ]);
    };
    list.replaceChildren(...invitations.map(member));
    if (!invitations.length) list.append(el("p", { class: "hint", text: "Only the workspace owner so far." }));
    const above = [];
    for (let parent = folderById(folderById(id)?.parentId); parent && !above.includes(parent); parent = folderById(parent.parentId)) {
      if (parent.sharedWith) above.push(parent);
    }
    via.textContent = above.length ? `Also shared through ${above.map((f) => `“${f.name}”`).join(", ")}. Manage those invitations on the parent folder.` : "";
  };
  const load = () => refresh().catch((error) => { list.textContent = `Could not load access: ${error.message}`; });
  load();
  cleanups.push(on("workspace", load));
  return { node, load };
}

// ------------------------------------------------------------------- invites

// Invitation tokens are stored only as hashes on the server, so the link just
// made is kept here to show again while this page is open.
const madeLinks = new Map();

// An invitation opens a whole folder, so sharing just this board means giving
// it a folder of its own (it stays where it was in the tree).
function needsOwnFolder(boardId, folderId) {
  return !folderId
    || state.workspace.boards.some((b) => b.folderId === folderId && b.id !== boardId)
    || state.workspace.folders.some((f) => f.parentId === folderId);
}

function inviteSection({ boardId, folderId, base, access }) {
  const folderMode = !boardId;
  const currentFolder = () => (folderMode ? folderById(folderId) : folderById(state.board.folderId));
  const key = boardId ?? folderId;

  const option = (value) => {
    const input = el("input", { type: "radio", name: "inviteScope", value });
    const title = el("strong");
    const detail = el("small");
    return { input, title, detail, node: el("label", { class: "scope-option" }, [input, el("span", {}, [title, detail])]) };
  };
  const onlyBoard = option("board");
  const wholeFolder = option("folder");
  onlyBoard.input.checked = true;
  const scope = el("fieldset", { class: "scope-choice" }, [el("legend", { text: "What can they open?" }), onlyBoard.node, wholeFolder.node]);
  const paintScope = () => {
    const folder = currentFolder();
    onlyBoard.title.textContent = "This board only";
    onlyBoard.detail.textContent = needsOwnFolder(boardId, state.board.folderId)
      ? "They can view and edit it. The board moves into a shared folder of its own."
      : `They can view and edit it. It is the only board in “${folder?.name}”; boards you add there later are shared too.`;
    wholeFolder.title.textContent = folder ? `Folder “${folder.name}”` : "A whole folder";
    wholeFolder.detail.textContent = folder
      ? "They can view and edit every board in it and in its subfolders."
      : "This board is not in a folder yet.";
    wholeFolder.input.disabled = !folder;
  };
  if (!folderMode) paintScope();

  const who = account.enabled
    ? el("input", { class: "text-input", type: "email", required: true, maxlength: 254, placeholder: "teammate@example.com", "aria-label": "Teammate's email address" })
    : el("input", { class: "text-input", maxlength: 40, placeholder: "Their name (optional)", "aria-label": "Their name (optional)" });
  const make = el("button", { class: "solid-btn", type: "submit", text: "Create invite link" });
  const error = el("p", { class: "form-error", role: "alert" });
  const result = el("div", { class: "invite-result" });
  result.hidden = true;
  const form = el("form", { class: "invite-form" }, [
    folderMode
      ? el("p", { class: "hint", text: `People you invite can view and edit everything in “${folderById(folderId)?.name}” and its subfolders.` })
      : scope,
    el("div", { class: "invite-form-row" }, [who, make]),
    error,
  ]);

  let shown = null; // { made, row }
  const linkFor = (made, address) => {
    const url = made.folderWide ? new URL("/", address).href : boardLink(boardId, address);
    return `${url}#${new URLSearchParams({ invite: made.token })}`;
  };
  const show = (made) => {
    const title = folderById(folderId)?.name ?? state.board?.name;
    const row = linkRow(linkFor(made, base() ?? location.origin), { name: "Invitation link", button: "Copy invite", done: "Invitation copied", share: `Join “${title}” on Quanta` });
    shown = { made, row };
    result.hidden = false;
    result.replaceChildren(
      el("strong", { text: `Invitation for ${made.name}: can view and edit` }),
      row.node,
      el("p", { class: "hint", text: account.enabled
        ? "Send this link to your teammate. It works once, with their email address, for 7 days."
        : "Send this link to them. Anyone who has it can use it until you revoke it below." }),
    );
    return row;
  };
  const forget = (id) => {
    if (madeLinks.get(key)?.id !== id) return;
    madeLinks.delete(key);
    shown = null;
    result.hidden = true;
    result.replaceChildren();
  };

  const create = async () => {
    // A board dialog preselects "this board"; either radio can be chosen instead.
    const chosen = folderMode || wholeFolder.input.checked ? "folder" : "board";
    const address = base();
    if (!address) {
      error.textContent = "Enter the address other people use to reach this server.";
      return;
    }
    error.textContent = "";
    make.disabled = true;
    try {
      let target = folderMode ? folderId : state.board.folderId;
      if (chosen === "board" && needsOwnFolder(boardId, target)) {
        const folder = await createFolder(state.board.name, target ?? null);
        await moveBoard(boardId, folder.id);
        target = folder.id;
      }
      const value = who.value.trim();
      const person = await api(`/api/folders/${target}/invitations`, {
        method: "POST",
        body: { name: value || "Guest", ...(account.enabled ? { email: value } : {}) },
      });
      await loadWorkspace();
      const made = { id: person.id, name: person.name, token: person.token, target, folderWide: folderMode };
      // Hosted invitations work once; only the local, reusable ones are worth keeping.
      if (!account.enabled) madeLinks.set(key, made);
      const row = show(made);
      who.value = "";
      if (!folderMode) {
        wholeFolder.input.checked = false;
        onlyBoard.input.checked = true;
        paintScope();
      }
      await access.load();
      await row.copy();
    } catch (issue) {
      error.textContent = issue.message;
    } finally {
      make.disabled = false;
    }
  };
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    await create();
  });

  /** Show the link made earlier, if it has not been revoked since. */
  const restore = async () => {
    const made = madeLinks.get(key);
    if (!made || (!folderMode && made.target !== state.board.folderId)) return false;
    const { invitations } = await api(`/api/folders/${made.target}/invitations`);
    if (!invitations.some((invite) => invite.id === made.id)) {
      madeLinks.delete(key);
      return false;
    }
    show(made);
    return true;
  };

  return {
    node: section("Invite someone", [form, result]),
    restore,
    forget,
    /** The server's address changed: keep the link pointing at it. */
    rebase() {
      const address = base();
      if (shown && address) shown.row.setAddress(linkFor(shown.made, address));
    },
    /** Sharing was just turned on: have a link ready, unless that would move the board. */
    async offer() {
      if (shown || await restore().catch(() => false)) return;
      if (!account.enabled && (folderMode || !needsOwnFolder(boardId, state.board.folderId))) await create();
    },
  };
}

// -------------------------------------------------------------------- dialog

const readHealth = () => fetch("/health", { credentials: "same-origin" }).then((r) => (r.ok ? r.json() : healthInfo)).catch(() => healthInfo);

/** Share the open board, or (with a folder id) a folder. */
export async function openShare({ folderId = null } = {}) {
  const folder = folderId ? folderById(folderId) : null;
  if (folderId && !owner()) return toast("The workspace owner manages invitations.");
  if (!folderId && !state.board) return;
  const boardId = folder ? null : state.board.id;
  const box = createDialog({ title: `Share “${folder ? folder.name : state.board.name}”`, className: "share-dialog" });
  const body = el("div", { class: "share-body" }, [el("p", { class: "hint", role: "status", text: "Checking who can reach this server…" })]);
  box.append(body);
  const cleanups = [];
  openModal(box, { onClose: () => cleanups.splice(0).forEach((stop) => stop()) });
  cleanups.push(on("board:opened", (doc) => { if (boardId && doc.id !== boardId) closeModal(box); }));

  if (demo || state.serverless) {
    body.replaceChildren(
      section(null, [
        el("div", { class: "share-warning" }, [
          el("strong", { text: "This link works only on this computer" }),
          el("p", { text: demo
            ? "This demo keeps boards in your browser. Install Quanta to invite people."
            : "Boards are saved in this browser until the Quanta server is running. Start it in a terminal to share:" }),
          demo ? null : commandRow("Same network", "quanta --share"),
          demo ? null : commandRow("Internet", "quanta --tunnel"),
        ]),
        boardId ? linkRow(boardLink(boardId)).node : null,
      ]),
    );
    return box;
  }

  const hosted = account.enabled;
  // Refresh: sharing may have changed after this page loaded.
  healthInfo = await readHealth();
  // Only the owner of a self-run server can change who reaches it.
  const sharing = !hosted && owner()
    ? await api("/api/sharing").then((status) => (status?.mode ? status : null)).catch(() => null)
    : null;
  if (!box.open) return box;

  const custom = el("input", { class: "text-input", type: "url", placeholder: "https://boards.example.com", "aria-label": "Server address" });
  const automatic = () => (hosted ? account.publicUrl ?? location.origin : shareBase());
  const base = () => {
    try {
      const url = new URL(custom.value.trim());
      if (["http:", "https:"].includes(url.protocol)) return url.origin;
    } catch { /* nothing typed, or not an address yet */ }
    return automatic();
  };

  let reach = null;
  let invite = null;
  let warning = null;
  const link = boardId ? linkRow(boardLink(boardId, automatic() ?? location.origin)) : null;
  const linkHint = el("p", { class: "hint", text: "Opens this board for people who already have access to it." });
  const repaint = () => {
    const address = base();
    linkHint.hidden = !address;
    if (invite) invite.node.hidden = !address;
    if (invite) invite.rebase();
    if (link) link.setAddress(boardLink(boardId, address ?? location.origin));
    if (warning) warning.hidden = Boolean(address);
    if (reach) reach.node.hidden = Boolean(custom.value.trim() && address);
  };

  const parts = [];
  if (sharing) {
    reach = reachSection({
      box,
      sharing,
      address: automatic,
      changed: async () => {
        healthInfo = await readHealth();
        repaint();
      },
    });
    parts.push(reach.node);
  } else if (!automatic()) {
    parts.push(warning = el("div", { class: "share-warning" }, [
      el("strong", { text: "This link works only on this computer" }),
      el("p", { text: "Quanta is only listening on this computer. Restart it in a terminal to reach other devices:" }),
      commandRow("Same network", "quanta restart --share"),
      commandRow("Internet", "quanta restart --tunnel"),
    ]));
  }

  if (link) parts.push(section("Board link", [linkHint, link.node]));
  let access = null;
  if (owner()) {
    access = accessSection(() => (folder ? folder.id : state.board.folderId), cleanups, (id) => invite.forget(id));
    invite = inviteSection({ boardId, folderId: folder?.id ?? null, base, access });
    parts.push(invite.node);
    reach?.node.addEventListener("shared", () => invite.offer());
  }
  if (boardId) parts.push(presenceSection(cleanups));
  if (access) parts.push(access.node);
  else {
    parts.push(section("Your access", [
      el("p", { class: "hint", text: "You can view and edit this folder and its subfolders. The workspace owner manages invitations." }),
      el("button", {
        class: "ghost-btn danger",
        type: "button",
        text: "Leave shared folder",
        onclick: () => confirmSheet(
          "Leave this shared folder?",
          "You lose access to its boards until someone invites you again.",
          async () => {
            await api("/api/access", { method: "DELETE" });
            location.reload();
          },
          "Leave folder",
        ),
      }),
    ]));
  }
  if (!hosted) {
    parts.push(el("details", { class: "hosting-details" }, [
      el("summary", { text: "Use a different server address" }),
      custom,
    ]));
    custom.addEventListener("input", repaint);
  }
  body.replaceChildren(...parts);
  repaint();
  invite?.restore().catch(() => {});
  return box;
}
