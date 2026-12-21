// Offline support for the static editions (website demo, peer-to-peer app).
// scripts/build-site.mjs stamps BUILD and lists the app's files in
// sw-manifest.json. Unbuilt (the Node server edition) this worker does nothing,
// and src/pwa.js does not register it there.
//
// Only the listed files are ever cached, all at install: other origins, the
// signaling relay and every other request are left to the network.
const BUILD = "__QUANTA_BUILD__";

if (!BUILD.startsWith("__")) {
  const scope = self.registration.scope;
  // An origin such as github.io hosts other sites: only touch this app's caches.
  const PREFIX = `quanta-app ${scope} `;
  const CACHE = PREFIX + BUILD;
  // The app, and the shared/ folder it imports from next to it.
  const ROOTS = [scope, new URL("../shared/", scope).href];
  // Present while the server has a newer index.html than this build. Its files
  // then come from the network too, so a new page never runs old scripts.
  const NEWER = new URL("sw-newer-page", scope).href;
  let newer = null;

  self.addEventListener("install", (event) => event.waitUntil((async () => {
    const response = await fetch("sw-manifest.json", { cache: "no-store" });
    const manifest = response.ok ? await response.json() : null;
    // A half-published site: fail, and the browser tries again later.
    if (manifest?.version !== BUILD) throw new Error("The precache list does not match this service worker");
    const cache = await caches.open(CACHE);
    await cache.addAll(manifest.files.map((file) => new Request(new URL(file, scope), { cache: "reload" })));
  })()));

  self.addEventListener("activate", (event) => event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if (name.startsWith(PREFIX) && name !== CACHE) await caches.delete(name);
    }
    await self.clients.claim();
  })()));

  // A new version waits until the person accepts it (src/pwa.js applyUpdate).
  self.addEventListener("message", (event) => {
    if (event.data?.type === "skip-waiting") self.skipWaiting();
  });

  // index.html: the network first, the cached copy when that fails.
  async function page(request) {
    const cache = await caches.open(CACHE);
    const kept = await cache.match(scope, { ignoreVary: true });
    const response = await fetch(request).catch(() => null);
    const chosen = response?.ok ? response : kept;
    if (!chosen) return response ?? Response.error();
    newer = chosen !== kept && (await chosen.clone().text()) !== (await kept?.clone().text());
    if (newer) await cache.put(NEWER, new Response(""));
    else await cache.delete(NEWER);
    return chosen;
  }

  // Everything else listed: the cache first. ?v= queries do not matter, because
  // each build has its own cache.
  async function asset(request, key) {
    const cache = await caches.open(CACHE);
    const kept = await cache.match(key, { ignoreVary: true });
    if (!kept) return fetch(request);
    newer ??= Boolean(await cache.match(NEWER));
    if (!newer) return kept;
    const response = await fetch(request, { cache: "no-cache" }).catch(() => null);
    return response?.ok ? response : kept;
  }

  self.addEventListener("fetch", (event) => {
    const { request } = event;
    const url = new URL(request.url);
    url.search = url.hash = "";
    if (request.method !== "GET" || !ROOTS.some((root) => url.href.startsWith(root))) return;
    if (request.mode !== "navigate") event.respondWith(asset(request, url.href));
    else if (url.href === scope || url.href === `${scope}index.html`) event.respondWith(page(request));
  });
}
