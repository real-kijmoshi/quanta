// Boot order: view and layers first, then chrome, then load the board.
import { takeInvite } from "./p2p-fragment.js";
import { demo, identity, on, prefs, toast, setIdentity } from "./core.js";
import { api, createBoard, loadWorkspace, openBoard, reconnectLive, state } from "./doc.js";
import { mountView, restoreView } from "./view.js";
import { mountInk } from "./ink.js";
import { mountObjects } from "./objects.js";
import { mountSmart } from "./smart.js";
import { mountSmartLocal } from "./smart-local.js";
import { mountCanvas, setMode } from "./canvas.js";
import { mountUi, promptName } from "./ui.js";
import { showAccessScreen, showMissingBoard, showStartupError } from "./screens.js";
import { mountPresent } from "./present.js";
import { mountAgent } from "./agent.js";
import { mountWorkspace } from "./workspace.js";
import { mountFolders } from "./folders.js";
import { ensureAccount, mountAccount, showNoFolders } from "./account.js";
import { mountNotes } from "./notes.js";
import { mountSettings } from "./settings.js";
import { mountSwitcher } from "./switcher.js";
import { mountToolbar } from "./toolbar.js";
import { mountMobile } from "./mobile.js";
import { mountTheme } from "./theme.js";

async function boot() {
  const params = new URLSearchParams(location.hash.slice(1));
  const invitation = params.get("invite");
  const ownerLink = params.get("owner");
  const hosted = await ensureAccount(invitation);
  if (ownerLink && !hosted) {
    history.replaceState({}, "", location.pathname + location.search);
    await api("/api/access", { method: "POST", body: { owner: ownerLink } });
  } else if (invitation && !hosted) {
    history.replaceState({}, "", location.pathname + location.search);
    await api("/api/access", { method: "POST", body: { token: invitation } });
  }
  mountTheme();
  mountView();
  mountInk();
  mountObjects();
  mountSmart();
  mountSmartLocal();
  mountCanvas();
  mountUi();
  mountToolbar();
  mountWorkspace();
  mountFolders();
  mountAccount();
  mountNotes();
  mountSettings();
  mountSwitcher();
  mountPresent();
  mountMobile();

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
  if (demo && !state.workspace.boards.length) await createBoard("Untitled board");
  let requested = new URL(location.href).searchParams.get("board");
  if (requested?.startsWith("b_demo_") && !state.workspace.boards.some(row => row.id === requested)) requested = null;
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
  setMode("select");
  promptName();
  if (guest) {
    let shown = identity().name;
    on("identity", (me) => {
      if (me.name === shown) return;
      shown = me.name;
      reconnectLive();
    });
  }

  if (demo) {
    const { registerApp, applyUpdate } = await import("./pwa.js");
    void registerApp({ onUpdate() { if (confirm("Reload Quanta to apply an update?")) applyUpdate(); } });
    (await import("./p2p-session.js")).initPeers(takeInvite());
  } else if (state.serverless) {
    toast("Local-only mode: run `quanta` in a terminal for board files, Python, and sharing", "warn");
  }
  await agentReady;
  if (new URL(location.href).searchParams.has("measure")) {
    (await import("../diagnostics/live-app-profile.js")).mountMeasurement();
  }
}

boot().catch((error) => {
  console.error(error);
  if (error.status === 401) { location.reload(); return; }
  if (error.status === 403) return showAccessScreen();
  showStartupError(error);
});
