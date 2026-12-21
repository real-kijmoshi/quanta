// Installing the static editions and opening them offline (see ../sw.js).
// The Node server edition has neither meta tag, so nothing registers there.
const STATIC_EDITION = 'meta[name="quanta-demo"], meta[name="quanta-p2p"]';

let registration = null;
let applying = false;

/**
 * Register the service worker next to the page. `onUpdate` is called when a new
 * version is ready and applyUpdate() would switch to it.
 */
export async function registerApp({ onUpdate } = {}) {
  const workers = navigator.serviceWorker;
  if (!workers || !document.querySelector(STATIC_EDITION)) return null;

  let controlled = Boolean(workers.controller);
  workers.addEventListener("controllerchange", () => {
    // Another tab applied the update: this one still runs the old files.
    if (controlled && !applying) onUpdate?.();
    controlled = true;
  });

  try {
    registration = await workers.register("sw.js");
  } catch (error) {
    console.warn("Quanta will not be available offline:", error);
    return null;
  }

  if (!registration) return null;
  let reported = null;
  const report = () => {
    // With no active worker this is the first install, not an update.
    const next = registration.waiting;
    if (!next || !registration.active || next === reported) return;
    reported = next;
    onUpdate?.();
  };
  const watch = () => registration.installing?.addEventListener("statechange", report);
  registration.addEventListener("updatefound", watch);
  watch();
  report();
  return registration;
}

/** Activate the waiting version and reload. Save open work before calling. */
export function applyUpdate() {
  const next = registration?.waiting;
  if (!next) return location.reload();
  applying = true;
  navigator.serviceWorker.addEventListener("controllerchange", () => location.reload(), { once: true });
  next.postMessage({ type: "skip-waiting" });
}
