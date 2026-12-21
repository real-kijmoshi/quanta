import { createSignalServer } from "../../../relay/server.mjs";
import { launchBrowser, startRelay, startStaticServer } from "./harness.mjs";
import assert from "node:assert/strict";

const browser = await launchBrowser();
const site = await startStaticServer();
const relay = await startRelay(createSignalServer);
try {
  const host = await browser.newPage();
  const guest = await browser.newPage();
  const errors = [];
  for (const page of [host, guest]) {
    page.on("pageerror", error => errors.push(error.stack));
    page.setDefaultTimeout(12000);
  }
  await host.addInitScript(url => {
    localStorage.setItem("quanta:p2p:relay", JSON.stringify(url));
  }, "ws://127.0.0.1:" + relay.port + "/signal");
  await host.goto(site.origin + "/app/");
  await host.waitForFunction(async () => (await import("./src/doc.js")).state.board);
  await host.evaluate(async port => {
    const { setPrefs } = await import("./src/core.js");
    setPrefs("p2p:relay", "ws://127.0.0.1:" + port + "/signal");
    const editor = await import("./src/doc.js");
    await editor.openBoard((await editor.createBoard("Test")).id);
  }, relay.port);
  await host.locator("#shareBtn").click();
  const link = await host.getByLabel("Invite link", { exact: true }).inputValue();
  assert.equal(new URL(link).searchParams.get("signal"), "ws://127.0.0.1:" + relay.port + "/signal");

  await guest.goto(link);
  await guest.getByRole("button", { name: "Join as a separate copy" }).click();
  await guest.waitForFunction(async () => (await import("./src/doc.js")).state.board?.name === "Test");
  for (const [a,b,id] of [[host,guest,"fromHost"],[guest,host,"fromGuest"]]) {
    await a.evaluate(async id => {
      const editor = await import("./src/doc.js");
      editor.addObject({ id, text: id });
      await editor.flushSave();
    }, id);
    await b.waitForFunction(async id => (await import("./src/doc.js")).state.board?.objects[id]?.text === id, id);
  }
  await guest.evaluate(async () => {
    const editor = await import("./src/doc.js");
    editor.sendPresence({ x: 87, y: 29, sel: ["fromGuest"] }, { urgent: true });
  });
  await host.waitForFunction(async () => [...(await import("./src/core.js")).app.peers.values()]
    .some(peer => peer.x === 87 && peer.sel?.includes("fromGuest")));
  await host.evaluate(async () => {
    const editor = await import("./src/doc.js");
    const now = Date.now;
    try {
      Date.now = () => now() + 60000;
      editor.updateObject("fromHost", { text: "fast" });
      await editor.flushSave();
    } finally { Date.now = now; }
  });
  await guest.waitForFunction(async () => (await import("./src/doc.js")).object("fromHost")?.text === "fast");
  await guest.evaluate(async () => {
    const editor = await import("./src/doc.js");
    editor.updateObject("fromHost", { text: "later" });
    await editor.flushSave();
  });
  await host.waitForFunction(async () => (await import("./src/doc.js")).object("fromHost")?.text === "later");
  const backup = await guest.evaluate(async () => (await (await import("./src/local-library.js")).exportLibrary()).text());
  assert(!backup.includes(new URLSearchParams(new URL(link).hash.slice(1)).get("p2p")));
  assert(JSON.parse(backup).boards.some(doc => doc.objects.fromHost?.text === "later"));
  assert.deepEqual(errors, []);
  console.log("PASS static sharing, bidirectional edits, presence, clock skew and backup");
} finally {
  await browser.close();
  await relay.close();
  await site.close();
}
