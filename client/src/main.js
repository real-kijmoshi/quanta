// Boot order: view and layers first, then chrome, then load the board.
import { demo, identity, on, prefs, setPrefs, toast, setIdentity, UNNAMED } from "./core.js";
import { api, createBoard, importBoard, loadWorkspace, openBoard, reconnectLive, state } from "./doc.js";
import { fitRect, mountView, restoreView, shellRect } from "./view.js";
import { mountInk } from "./ink.js";
import { mountObjects } from "./objects.js";
import { mountCanvas, setMode } from "./canvas.js";
import { mountDirect } from "./direct.js";
import { mountUi, promptName } from "./ui.js";
import { mountViewOnlyLabel, promptJoinName, showAccessScreen, showJoinError, showMissingBoard, showStartupError } from "./screens.js";
import { mountPresent } from "./present.js";
import { mountAgent } from "./agent.js";
import { mountWorkspace } from "./workspace.js";
import { mountFolders } from "./folders.js";
import { ensureAccount, mountAccount, showNoFolders } from "./account.js";
import { mountSettings } from "./settings.js";
import { mountSwitcher } from "./switcher.js";
import { mountToolbar } from "./toolbar.js";
import { mountMobile } from "./mobile.js";
import { mountSession } from "./session.js";
import { mountTheme } from "./theme.js";
import { mountLibrary } from "./library.js";

// The website demo starts from showcase boards shipped next to the app. When
// a newer set ships (DEMO_VERSION in scripts/demo-boards.mjs), returning
// visitors get the boards they don't have yet; nothing of theirs is touched.
async function seedDemo() {
  const data = await fetch("demo/boards.json").then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const boards = Array.isArray(data) ? data : data?.boards ?? [];
  const version = data?.version ?? 1;
  if (!boards.length || prefs("demo:seeded", 0) >= version) return null;
  const have = new Set(state.workspace.boards.map((b) => b.id));
  const now = Date.now();
  for (const board of [...boards].reverse()) {
    if (board.id && have.has(board.id)) continue;
    // Comment times ship as "minutes ago", so the threads read as recent.
    for (const obj of Object.values(board.objects ?? {})) {
      for (const message of obj.props?.thread ?? []) if (message.at <= 0) message.at = now + message.at;
    }
    // Fixed ids keep the hub's portals pointing at the right boards.
    if (board.id) await createBoard(board.name, null, { id: board.id, objects: board.objects ?? {}, strokes: board.strokes ?? {}, deleted: {}, settings: board.settings ?? { background: "dots" } });
    else await importBoard(board.name, board);
  }
  setPrefs("demo:seeded", version);
  return boards[0];
}

async function boot() {
  const params = new URLSearchParams(location.hash.slice(1));
  const invitation = params.get("invite");
  const ownerLink = params.get("owner");
  const hosted = await ensureAccount(invitation);
  try {
    if (ownerLink && !hosted) {
      history.replaceState({}, "", location.pathname + location.search);
      await api("/api/access", { method: "POST", body: { owner: ownerLink } });
    } else if (invitation && !hosted) {
      history.replaceState({}, "", location.pathname + location.search);
      await api("/api/access", { method: "POST", body: { token: invitation } });
    }
  } catch (error) {
    const text = String(error?.message ?? "");
    if ([401, 403, 404, 410].includes(error.status) || /expired|revoked|invitation/i.test(text)) {
      return showJoinError(/expired/i.test(text) ? "expired" : "revoked");
    }
    if (!error.status) return showJoinError("server-off");
    throw error;
  }
  mountTheme();
  mountView();
  mountInk();
  mountObjects();
  mountCanvas();
  mountUi();
  mountDirect();
  mountLibrary();
  mountToolbar();
  mountWorkspace();
  mountFolders();
  mountAccount();
  mountSettings();
  mountSwitcher();
  mountPresent();
  mountMobile();
  mountViewOnlyLabel();
  mountSession();

  on("board:opened", (doc) => {
    const url = new URL(location.href);
    url.searchParams.set("board", doc.id);
    history.replaceState({}, "", url);
  });

  // Provider discovery must not hold up the canvas or first board request.
  const agentReady = mountAgent().catch((error) => console.warn("Assistant unavailable", error));
  await loadWorkspace();
  if (hosted && !state.workspace.access.owner && !state.workspace.access.folderIds.length) {
    showNoFolders();
    return;
  }
  const access = state.workspace.access;
  const guest = !hosted && access?.owner === false;
  // The invitation may carry the guest's name: offer it, never overwrite a name they chose.
  if (access?.name && (hosted || (guest && access.name !== "Guest" && !prefs("identity:named")))) setIdentity({ name: access.name });
  const seeded = demo ? await seedDemo() : null;
  const requested = new URL(location.href).searchParams.get("board");
  // Boards saved in this browser (and the website demo) open without a server;
  // somebody else's board does not.
  const savedHere = (id) => state.workspace.boards.some((b) => b.id === id);
  if (state.serverless && !demo && (invitation || (requested && !savedHere(requested)))) return showJoinError("disconnected");
  const last = prefs("lastBoard");
  const fallback = () => (state.workspace.boards.some((b) => b.id === last) && last) || state.workspace.boards[0]?.id;
  // A link to a board that is not there gets a notice, never a silent swap.
  if (!requested || !(await openBoard(requested))) {
    const chosen = requested ? await showMissingBoard(state.workspace.boards) : null;
    if (!chosen || !(await openBoard(chosen))) await openBoard(fallback());
  }
  if (!state.board) {
    // Nothing could be opened (for example a stale listing): let the person
    // pick instead of crashing on state.board.id.
    const chosen = await showMissingBoard(state.workspace.boards);
    if (chosen) await openBoard(chosen);
    else await openBoard();
    if (!state.board) return;
  }
  restoreView(state.board.id);
  // A phone opens the demo on the hub's `focus` area (its welcome column)
  // rather than a postage stamp of the whole board.
  if (seeded?.focus && seeded.id === state.board.id && shellRect().width < 700) fitRect(seeded.focus, 12);
  setMode("select");
  if (guest) {
    let shown = identity().name;
    on("identity", (me) => {
      if (me.name === shown) return;
      shown = me.name;
      reconnectLive();
    });
  }
  if (guest) {
    if (invitation || !prefs("identity:named")) {
      const current = identity().name;
      const prefill = current && current !== UNNAMED ? current : access?.name && access.name !== UNNAMED ? access.name : "";
      promptJoinName({ prefill });
    }
  } else {
    promptName();
  }

  if (demo) {
    toast("You're trying Quanta in your browser. Boards stay on this device; install it for files, sharing, and AI");
  } else if (state.serverless) {
    toast("Local-only mode: run `quanta` in a terminal for board files, Python, and sharing", "warn");
  }
  await agentReady;
}

boot().catch((error) => {
  console.error(error);
  if (error.status === 401) { location.reload(); return; }
  if (error.status === 403) return showAccessScreen();
  const message = String(error?.message ?? "");
  if (/Can't reach the server/.test(message)) return showJoinError("disconnected");
  if (!error?.status && /failed to fetch|networkerror|load failed/i.test(message)) return showJoinError("server-off");
  showStartupError(error);
});
