import assert from "node:assert/strict";
import { contract } from "./harness.mjs";

await contract("config-transport", ["p2p-config", "p2p"], async ({ page, signalUrl, upgrades }) => {
  const p = await page();
  const defaults = await p.evaluate(async () => {
    window.config = await import("/src/p2p-config.js");
    window.seen = [];
    window.RTCPeerConnection = class extends RTCPeerConnection {
      constructor(options) {
        super(options);
        seen.push(structuredClone(options.iceServers));
      }
    };
    const options = { location: new URL("https://example.test:8443/app/"), document };
    return [config.relayUrl(options), config.iceServers(options)];
  });
  assert.deepEqual(defaults, ["wss://example.test:8443/signal", [
    { urls: "stun:stun.cloudflare.com:3478" }, { urls: "stun:stun.l.google.com:19302" },
  ]]);

  const choices = ["query", "stored", "meta"].map((source, i) => ({
    source, url: signalUrl + "?source=" + source, ice: [{ urls: "stun:127.0.0.1:" + (3400 + i) }],
  }));
  for (const expected of choices) {
    const chosen = await p.evaluate(async ({ signalUrl, choices, source }) => {
      const [query, stored, meta] = choices;
      const doc = document.implementation.createHTMLDocument();
      for (const [name, content] of [["quanta-signal", meta.url], ["quanta-ice", JSON.stringify(meta.ice)]]) {
        doc.head.append(Object.assign(doc.createElement("meta"), { name, content }));
      }
      const url = new URL(location.href);
      if (source === "query") {
        url.searchParams.set("signal", query.url);
        url.searchParams.set("ice", btoa(JSON.stringify(query.ice)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, ""));
      }
      const opts = { location: url, document: doc };
      const relay = config.relayUrl({ ...opts, stored: source === "meta" ? undefined : stored.url });
      const ice = config.iceServers({ ...opts, stored: source === "meta" ? undefined : stored.ice });
      const { joinRoom, newSecret } = await import("/src/p2p.js");
      const secret = newSecret();
      seen.length = 0;
      window.other = joinRoom({ signalUrl, secret, peerId: "other", iceServers: [] });
      window.room = joinRoom({ signalUrl: relay, iceServers: ice, secret, peerId: "chosen" });
      return [relay, ice];
    }, { signalUrl, choices, source: expected.source });
    assert.deepEqual(chosen, [expected.url, expected.ice]);
    await p.waitForFunction(() => room.peers.get("other")?.open && other.peers.get("chosen")?.open);
    const upgrade = upgrades.filter(url => url.searchParams.get("peer") === "chosen").at(-1);
    assert.equal(upgrade.searchParams.get("source"), expected.source);
    assert.deepEqual(await p.evaluate(() => seen.filter(servers => servers.length)), [expected.ice]);
    await p.evaluate(() => { room.leave(); other.leave(); });
  }
});
