// The invite secret travels in the URL fragment (#p2p=<secret>&board=<id>).
// main.js imports this module first, so the fragment is read and removed from
// the address bar before any other module runs (contract section 7.5): no
// later code, history entry, screenshot or shared URL ever carries the secret.
// The values stay in this module until main.js takes them, once.

let invite = null;

function capture() {
  const loc = globalThis.location;
  if (!loc?.hash || !/[#&]p2p=/.test(loc.hash)) return;
  const params = new URLSearchParams(loc.hash.slice(1));
  const secret = params.get("p2p") ?? "";
  const board = params.get("board") ?? "";
  try { globalThis.history?.replaceState(globalThis.history.state, "", loc.pathname + loc.search); }
  catch { /* sandboxed: the fragment stays, but it is still never sent to a server */ }
  // The transport rejects anything else; a mangled link is reported, not joined.
  invite = { secret, board, valid: /^[A-Za-z0-9_-]{21}[AQgw]$/.test(secret) && /^[A-Za-z0-9_-]{1,64}$/.test(board) };
}

capture();

/** The invite this page was opened with, or null. Returns it only once. */
export function takeInvite() {
  const value = invite;
  invite = null;
  return value;
}
