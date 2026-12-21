import { readSignal } from "./signal-envelope.mjs";
import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { contract } from "./harness.mjs";

const { subtle } = webcrypto;

// Use the documented key, independently of the transport, to make sure that
// even two clients with the same encoding mistake cannot pass by talking to each other.
async function checkSignals(secret, frames) {
  const key = await subtle.importKey("raw", Buffer.from(secret), "HKDF", false, ["deriveKey"]);
  const aes = await subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: Buffer.from("quanta-p2p"),
    info: Buffer.from("signal") }, key, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
  const signals = frames.filter(frame => frame.type === "signal");
  assert(signals.length > 0);
  let sawSdp = false, sawBatch = false;
  for (const { data, from } of signals) {
    assert.match(data, /^[\w-]+$/);
    const bytes = Buffer.from(data, "base64url");
    const plain = await subtle.decrypt({ name: "AES-GCM", iv: bytes.subarray(0, 12) }, aes, bytes.subarray(12));
    const message = await readSignal(secret, JSON.parse(Buffer.from(plain).toString()));
    assert.equal(message.from, from);
    assert.equal(message.to, from === "alpha" ? "bravo" : "alpha");
    assert(message.sid && "rsid" in message);
    sawBatch ||= Array.isArray(message.candidates) && message.candidates.length > 0;
    sawSdp ||= JSON.stringify(message).includes("v=0");
  }
  assert(sawBatch, "No batched ICE candidates");
  assert(sawSdp, "No encrypted SDP in relayed messages");
}

await contract("relay-transport", ["p2p"], async ({ page, signalUrl, upgrades }) => {
  const first = await page();
  const secret = await first.evaluate(async () => (await import("/src/p2p.js")).newSecret());
  assert.match(secret, /^[\w-]{22}$/);
  const expected = createHash("sha256").update("quanta-room:" + secret).digest("base64url");
  async function connect(p, peerId) {
    const id = await p.evaluate(async ({ signalUrl, secret, peerId }) => {
      // Observe actual socket events, including close codes unavailable on Room.
      window.trace = { frames: [], closes: [], opens: [], left: [], attempts: 0, errors: [], earlyClose: [], times: [] };
      window.WebSocket = class extends WebSocket {
        send(raw) {
          if (JSON.parse(raw).type === "signal") trace.times.push(performance.now());
          super.send(raw);
        }
        constructor(...args) {
          super(...args);
          trace.attempts++;
          this.addEventListener("message", e => trace.frames.push(JSON.parse(e.data)));
          this.addEventListener("close", e => trace.closes.push(e.code));
        }
      };
      const { joinRoom, roomIdFor } = await import("/src/p2p.js");
      window.room = joinRoom({ signalUrl, secret, peerId, iceServers: [] });
      room.on("peer:open", id => trace.opens.push(id));
      room.on("error", error => trace.errors.push(error));
      room.on("peer:close", id => {
        if (!trace.opens.includes(id)) trace.earlyClose.push(id);
        trace.left.push(id);
      });
      await room.ready;
      return [room.self, room.id, await roomIdFor(secret)];
    }, { signalUrl, secret, peerId });
    assert.deepEqual(id, [peerId, expected, expected]);
    return p;
  }
  await connect(first, "alpha");
  await first.waitForFunction(() => room.status === "online");
  const second = await connect(await page(), "bravo");
  await Promise.all([[first, "bravo"], [second, "alpha"]].map(([p, other]) =>
    p.waitForFunction(id => trace.opens.includes(id) && room.peers.get(id)?.open, other)));
  const [a, b] = await Promise.all([first, second].map(p => p.evaluate(() => trace.frames)));
  assert.deepEqual(a[0], { type: "welcome", peers: [] });
  assert(a.some(f => f.type === "join" && f.peer === "bravo"));
  assert.deepEqual(b[0], { type: "welcome", peers: ["alpha"] });
  await checkSignals(secret, [...a, ...b]);
  await second.evaluate(() => room.leave());
  await first.waitForFunction(() => trace.left.includes("bravo") &&
    trace.frames.some(f => f.type === "leave" && f.peer === "bravo") && !room.peers.get("bravo")?.open);

  // A relay-only participant leaves without ever opening a data channel.
  await second.evaluate(async ({ signalUrl, expected }) => {
    const socket = new WebSocket(signalUrl + "?room=" + expected + "&peer=brief");
    await new Promise(resolve => socket.onmessage = resolve);
    socket.close();
  }, { signalUrl, expected });
  await first.waitForFunction(() => trace.frames.some(f => f.type === "leave" && f.peer === "brief"));
  assert.deepEqual(await first.evaluate(() => trace.earlyClose), []);
  // Section 7.1 rejects a duplicate upgrade and preserves the original socket.
  const refused = await second.evaluate(url => new Promise(resolve => {
    const duplicate = new WebSocket(url);
    duplicate.onerror = () => resolve(true);
    duplicate.onopen = () => { duplicate.close(); resolve(false); };
  }), signalUrl + "?room=" + expected + "&peer=alpha");
  assert(refused);
  assert.equal(await first.evaluate(() => room.status), "online");
  const ids = ["alpha", ...Array.from({ length: 15 }, (_, i) => "peer" + i)];
  const pages = [first, ...await Promise.all(ids.slice(1).map(() => page()))];
  await Promise.all(pages.slice(1).map((p, i) => connect(p, ids[i + 1])));
  const mesh = () => Promise.all(pages.map(p => p.waitForFunction(ids => ids.every(id =>
    id === room.self || (room.peers.get(id)?.open && trace.opens.includes(id))), ids, { timeout: 75_000 })));
  const errors = async () => (await Promise.all(pages.map(p => p.evaluate(() =>
    trace.frames.filter(f => f.type === "error").map(f => [room.self, f.code]))))).flat();
  try { await mesh(); }
  catch (error) {
    assert.deepEqual(await errors(), [], "Signaling errors while establishing the mesh");
    throw error;
  }
  const overflow = await connect(await page(), "extra");
  await overflow.waitForFunction(() => trace.frames.some(f => f.type === "error" && f.code === "room-full")
    && trace.closes.includes(4001));
  // Observe several initial reconnect intervals for both terminal codes.
  await delay(3500);
  for (const p of [first, overflow]) assert.equal(await p.evaluate(() => trace.attempts), 1);
  assert.equal(await overflow.evaluate(() => room.status), "offline");
  assert.equal(await first.evaluate(() => room.status), "online");
  assert.deepEqual(await overflow.evaluate(() => trace.errors), [{ code: "room-full" }]);
  for (const p of pages) {
    const times = await p.evaluate(() => trace.times);
    assert(times.length >= 15);
    let remaining = 80, prev = times[0];
    for (const time of times) {
      remaining = Math.min(80, remaining + (time - prev) * 0.04) - 1;
      assert(remaining >= -1, "Exceeded 40/s burst 80 (one frame timing tolerance)");
      prev = time;
    }
  }
  assert.deepEqual(await errors(), [], "Expected no rate-limited or other relay errors");
  assert.deepEqual(upgrades.map(url => url.searchParams.get("peer")).sort(), [...ids, "alpha", "bravo", "brief", "extra"].sort());
  for (const url of upgrades) {
    assert.equal(url.searchParams.get("room"), expected);
    assert(!url.href.includes(secret));
  }
});
