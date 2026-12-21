// Black-box end-to-end tests for the P2P beta: node tests/p2p/e2e-test.mjs
//   --self-test     check the harness itself on the serverless app (no P2P hooks)
//   --only 1,4      run some scenarios      --list     name them
//   --site=DIR --public-site=DIR   use prebuilt sites instead of building
//   --no-build      reuse dist/site         --headed   show the browser
// See README.md beside this file.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join as joinPath, relative } from "node:path";
import { WebSocket } from "ws";
import {
  buildSite, canonicalBoard, createSignalStub, createTcpProxy, createWorld, diffBoards, diffValues,
  launchBrowser, loadRelay, siteDir, sleep, startRelay, startStaticServer, waitConverged, waitFor, withTimeout,
} from "./harness.mjs";

const SUITE_LIMIT = 5 * 60 * 1000;
const started = Date.now();
const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const option = (name) => args.find((arg) => arg.startsWith(`--${name}=`))?.split("=")[1] ?? (flag(name) ? args[args.indexOf(`--${name}`) + 1] : null);

class Skip extends Error {}

// ----------------------------------------------------------------- helpers

const note = (id, x, y = 0, text = id) => ({ id, type: "note", x, y, text });
const stroke = (id, y) => ({ id, tool: "pen", color: "#1b1d1f", size: 3, points: [[0, y, 0.5], [20, y + 10, 0.6], [40, y, 0.5]] });

/** A board expectation: ids present, ids deleted, and x positions. */
const expecting = ({ present = [], gone = [], x = {} }) => (board) => {
  const problems = [];
  const item = (id) => board.objects?.[id] ?? board.strokes?.[id];
  for (const id of present) if (!item(id)) problems.push(`${id} is missing`);
  for (const id of gone) {
    if (item(id)) problems.push(`${id} should be deleted but is still there`);
    if (!board.deleted?.[id]) problems.push(`${id} has no tombstone in deleted`);
  }
  for (const [id, allowed] of Object.entries(x)) {
    const got = board.objects?.[id]?.x;
    if (![allowed].flat().includes(got)) problems.push(`${id}.x is ${got}, expected ${[allowed].flat().join(" or ")}`);
  }
  return problems;
};

async function openHost(world, name = "Ada") {
  const host = await world.openPeer(name);
  await waitFor(async () => (await host.board()) ? true : "board() is null", { what: `${name} to have an open board` });
  return host;
}

function checkLink(link, origin, boardId) {
  assert.equal(typeof link, "string", "inviteLink() must resolve to a string");
  const url = new URL(link);
  const params = new URLSearchParams(url.hash.slice(1));
  const secret = params.get("p2p") ?? "";
  assert.match(secret, /^[A-Za-z0-9_-]{22}$/, `invite link needs #p2p=<22 base64url characters> (section 1): ${link}`);
  assert.equal(params.get("board"), boardId, `invite link needs &board=<boardId> in the fragment (section 1): ${link}`);
  assert.equal(url.origin, origin, `invite link must point at the site that serves the app: ${link}`);
  assert.match(url.pathname, /^\/app\/(index\.html)?$/, `invite link must point at /app/: ${link}`);
  assert.ok(!`${url.pathname}${url.search}`.includes(secret), "the secret must only be in the fragment");
  return secret;
}

async function invite(host) {
  const boardId = await host.boardId();
  assert.ok(boardId, "boardId() is empty on the host");
  const board = await host.board();
  const marks = [...Object.keys(board.objects ?? {}), ...Object.keys(board.strokes ?? {})];
  const link = await host.inviteLink();
  const secret = checkLink(link, host.world.site.origin, boardId);
  return { link, boardId, secret, marks };
}

async function join(world, name, invitation, timeout) {
  const guest = await world.openPeer(name, { link: invitation.link });
  await guest.waitForBoard(invitation, timeout);
  return guest;
}

/** A host and guests on one board that holds `seed`, all seeing each other. */
async function openRoom(world, names, seed = []) {
  const host = await openHost(world, names[0]);
  for (const input of seed) await host.addObject(input);
  await host.flush();
  const invitation = await invite(host);
  const peers = [host];
  for (const name of names.slice(1)) peers.push(await join(world, name, invitation));
  for (const peer of peers) await peer.waitForPeers(peers);
  await waitConverged(peers, { expect: expecting({ present: seed.map((item) => item.id) }) });
  return { host, peers, ...invitation };
}

const flushAll = (peers) => Promise.all(peers.map((peer) => peer.flush()));

/** The local copy a device shows on its own, compared with what it had. */
async function assertKept(peer, before, what) {
  await peer.waitForBoard({ boardId: await peer.boardId(), marks: Object.keys(before.objects) });
  await waitFor(async () => {
    const lines = diffValues(before, canonicalBoard(await peer.board()), "before", "after");
    return lines.length ? `\n      ${lines.slice(0, 8).join("\n      ")}` : true;
  }, { timeout: 8000, what });
}

// --------------------------------------------------------------- scenarios

const scenarios = [
  {
    id: 1,
    title: "invite: a guest with no boards receives the board",
    budget: 45,
    async run(world, step) {
      step("host opens and draws");
      const host = await openHost(world);
      const marker = "MARKER-7f3a9c";
      await host.addObject(note("hello", 40, 40, marker));
      await host.addStroke(stroke("ink_hello", 120));
      await host.flush();

      step("invite link and room id");
      const invitation = await invite(host);
      const roomId = createHash("sha256").update(`quanta-room:${invitation.secret}`).digest("base64url");
      assert.equal(await host.roomId(), roomId, "roomId() must be base64url(SHA-256('quanta-room:' + secret))");

      step("guest opens the link");
      const guest = await join(world, "Ben", invitation);
      await host.waitForPeers([host, guest]);
      await guest.waitForPeers([host, guest]);
      await waitConverged([host, guest], { expect: expecting({ present: ["hello", "ink_hello"] }) });
      assert.equal((await guest.board()).objects.hello.text, marker);
      assert.equal(await guest.roomId(), roomId, "host and guest must use the same room");

      step("guest edits flow back");
      await guest.addObject(note("reply", 300, 40));
      await guest.flush();
      await waitConverged([host, guest], { expect: expecting({ present: ["reply"] }) });

      step("nothing private reaches the relay or the static host");
      for (const peer of [host, guest]) {
        assert.ok(peer.sent.some((item) => item.includes(`room=${roomId}`)), `${peer.name} never connected to the relay it was given in ?signal=`);
        for (const item of peer.sent) {
          assert.ok(!item.includes(invitation.secret), `${peer.name} sent the invite secret over a WebSocket`);
          assert.ok(!item.includes(marker), `${peer.name} sent board content over a WebSocket`);
          if (!item.startsWith("{")) continue;
          const message = JSON.parse(item);
          if (message.type === "signal") assert.match(message.data, /^[A-Za-z0-9_-]+$/, `${peer.name} sent signaling data that is not base64url ciphertext`);
        }
      }
      for (const url of world.site.requests) assert.ok(!url.includes(invitation.secret), "the secret reached the static host");
    },
  },
  {
    id: 2,
    title: "concurrent edits from 3 peers converge",
    budget: 60,
    async run(world, step) {
      step("open a room of three");
      const seed = Array.from({ length: 7 }, (_, i) => note(`seed${i}`, i * 240));
      const { peers } = await openRoom(world, ["Ada", "Ben", "Cleo"], seed);

      step("edit at the same time");
      await Promise.all(peers.map(async (peer, i) => {
        for (let k = 0; k < 3; k += 1) {
          await peer.addObject(note(`add_${i}_${k}`, i * 300, 400 + k * 200));
          await sleep(20);
        }
        await peer.updateObject(`seed${1 + i}`, { x: 1000 + i });
        await peer.removeObjects([`seed${4 + i}`]);
        await peer.addStroke(stroke(`ink_${i}_0`, 1000 + i * 40));
        // Everyone moves the same card; different times, so there is a newest write.
        await sleep(i * 40);
        await peer.updateObject("seed0", { x: 2000 + i });
        await peer.addStroke(stroke(`ink_${i}_1`, 1200 + i * 40));
      }));
      await flushAll(peers);

      step("converge");
      const present = ["seed0", "seed1", "seed2", "seed3"];
      for (let i = 0; i < 3; i += 1) present.push(`add_${i}_0`, `add_${i}_1`, `add_${i}_2`, `ink_${i}_0`, `ink_${i}_1`);
      await waitConverged(peers, {
        expect: expecting({ present, gone: ["seed4", "seed5", "seed6"], x: { seed0: [2000, 2001, 2002], seed1: 1000, seed2: 1001, seed3: 1002 } }),
      });
    },
  },
  {
    id: 3,
    title: "a guest goes offline, both sides edit, they converge",
    budget: 100,
    async run(world, step) {
      step("open a room");
      const { host, peers } = await openRoom(world, ["Ada", "Ben"], [note("a", 0), note("b", 300), note("c", 600)]);
      const guest = peers[1];

      step("guest goes offline");
      await guest.goOffline();
      const offlineAt = Date.now();
      await host.addObject(note("from_host", 0, 400));
      await host.updateObject("a", { x: 11 });
      await host.removeObjects(["c"]);
      await guest.addObject(note("from_guest", 300, 400));
      await guest.updateObject("b", { x: 22 });
      await guest.addStroke(stroke("ink_offline", 700));
      await flushAll(peers);

      // Past the 20 s after which section 3 closes a dead connection.
      step("stay offline for 23 s");
      await sleep(Math.max(0, 23000 - (Date.now() - offlineAt)));
      assert.ok(!(await host.board()).objects.from_guest && !(await guest.board()).objects.from_host, "the partition leaked: an edit crossed while the guest was offline");

      step("guest comes back");
      await guest.goOnline();
      await waitConverged(peers, {
        timeout: 45000,
        expect: expecting({ present: ["from_host", "from_guest", "ink_offline"], gone: ["c"], x: { a: 11, b: 22 } }),
      });
      for (const peer of peers) await peer.waitForPeers(peers);
    },
  },
  {
    id: 4,
    title: "the host leaves, guests carry on, the host catches up later",
    budget: 90,
    async run(world, step) {
      step("open a room of three");
      const { host, peers, boardId } = await openRoom(world, ["Ada", "Ben", "Cleo"], [note("a", 0), note("b", 300), note("keep", 600)]);
      const guests = peers.slice(1);

      step("host closes");
      await host.flush();
      await sleep(2000); // the local cache is written about a second after an edit
      const before = canonicalBoard(await host.board());
      await host.closePage();

      step("guests edit without the host");
      await guests[0].addObject(note("by_ben", 0, 400));
      await guests[1].addObject(note("by_cleo", 300, 400));
      await guests[1].removeObjects(["b"]);
      await guests[0].updateObject("a", { x: 33 });
      await flushAll(guests);
      const expect = expecting({ present: ["by_ben", "by_cleo"], gone: ["b"], x: { a: 33 } });
      await waitConverged(guests, { expect, what: "the two guests to converge without the host" });

      step("host reopens, cut off, from its local copy");
      host.isolate();
      await host.open({ boardId });
      await assertKept(host, before, "the reopened host to show its local copy");

      step("host reconnects and catches up");
      host.heal();
      await waitConverged(peers, { timeout: 45000, expect });
    },
  },
  {
    id: 5,
    title: "a reload keeps the board and rejoins the room",
    budget: 90,
    async run(world, step) {
      step("open a room");
      const { peers } = await openRoom(world, ["Ada", "Ben"], [note("a", 0)]);
      const [host, guest] = peers;
      await guest.addObject(note("g", 300));
      await guest.addStroke(stroke("ink_g", 500));
      await guest.flush();
      await waitConverged(peers, { expect: expecting({ present: ["a", "g", "ink_g"] }) });
      await sleep(2000);

      step("reload both while cut off, so only local storage can answer");
      const before = canonicalBoard(await host.board());
      for (const peer of peers) peer.isolate();
      for (const peer of [guest, host]) {
        await peer.reload();
        await assertKept(peer, before, `${peer.name}'s board to survive the reload`);
      }

      step("rejoin");
      for (const peer of peers) peer.heal();
      for (const peer of peers) await peer.waitForPeers(peers, 45000);
      await host.addObject(note("after_host", 0, 400));
      await guest.addObject(note("after_guest", 300, 400));
      await flushAll(peers);
      await waitConverged(peers, { expect: expecting({ present: ["a", "g", "ink_g", "after_host", "after_guest"] }) });
    },
  },
  {
    id: 6,
    title: "the relay restarts, peers reconnect, edits still flow",
    budget: 90,
    async run(world, step) {
      step("open a room");
      const room = await openRoom(world, ["Ada", "Ben"], [note("a", 0)]);
      const { peers } = room;

      step("relay goes down");
      await world.stopRelay();
      for (const peer of peers) {
        await waitFor(async () => {
          const status = await peer.status();
          return status !== "online" || `status() is still ${status}`;
        }, { what: `${peer.name} to notice the relay is gone` });
      }
      await peers[0].addObject(note("while_down", 300));
      await peers[0].flush();
      await waitConverged(peers, { timeout: 10000, expect: expecting({ present: ["a", "while_down"] }), what: "open data channels to carry edits during the relay outage" });

      step("relay comes back");
      await world.restartRelay();
      for (const peer of peers) {
        await waitFor(async () => {
          const status = await peer.status();
          return status === "online" || `status() is ${status}`;
        }, { timeout: 30000, what: `${peer.name} to reconnect to the relay` });
      }

      step("a newcomer can still join, so both re-registered");
      const late = await join(world, "Cleo", room, 30000);
      const all = [...peers, late];
      for (const peer of all) await peer.waitForPeers(all, 30000);
      for (const [i, peer] of all.entries()) await peer.addObject(note(`after_${i}`, i * 300, 400));
      await flushAll(all);
      await waitConverged(all, { expect: expecting({ present: ["a", "while_down", "after_0", "after_1", "after_2"] }) });
    },
  },
  {
    id: 7,
    title: "a guest waits while nobody is online, then gets the board",
    budget: 75,
    async run(world, step) {
      step("host shares, then leaves");
      const host = await openHost(world);
      await host.addObject(note("kept", 40, 40));
      await host.flush();
      const invitation = await invite(host);
      await sleep(2000);
      await host.closePage();

      step("guest opens the link alone");
      const guest = await world.openPeer("Ben", { link: invitation.link });
      await waitFor(async () => {
        await guest.answerPrompts();
        const status = await guest.status();
        return status === "online" || `status() is ${status}`;
      }, { timeout: 15000, what: "the guest to reach the relay" });
      await sleep(4000);
      const early = await guest.board();
      assert.ok(!early?.objects?.kept, "the guest shows the board although nobody could have sent it");
      assert.equal((await guest.peers()).length, 0, "the guest reports peers in an empty room");
      await waitFor(async () => {
        const text = await guest.run(() => document.body.innerText);
        return /wait/i.test(text) || `page text: ${JSON.stringify(text.replace(/\s+/g, " ").slice(0, 160))}`;
      }, { timeout: 5000, what: "a visible waiting state (text containing 'wait')" });

      step("host arrives");
      await host.open({ boardId: invitation.boardId });
      await guest.waitForBoard(invitation, 45000);
      await waitConverged([host, guest], { expect: expecting({ present: ["kept"] }) });
    },
  },
  {
    id: 8,
    title: "hostile messages from one peer do not break the others",
    budget: 60,
    async run(world, step) {
      step("open a room of three");
      const { peers, boardId } = await openRoom(world, ["Ada", "Ben", "Mal"], [note("a", 0), note("b", 300)]);
      const [ada, ben, mal] = peers;
      const victims = [ada, ben];
      const before = await Promise.all(victims.map((peer) => peer.board()));
      const later = Date.now() + 60 * 60 * 1000; // 7.3: more than 5 minutes ahead is refused
      const errorsBefore = victims.map((peer) => peer.errors.filter((e) => e.startsWith("uncaught")).length);

      step("inject");
      const at = Date.now();
      const card = (id, extra) => ({ id, type: "note", x: 1, y: 1, w: 100, h: 100, z: 1, text: id, props: {}, createdAt: at, updatedAt: at, ...extra });
      const ops = (objects, to = boardId, type = "ops") => JSON.stringify({ type, boardId: to, ops: { objects, strokes: {}, deleted: {} } });
      const json = (value) => JSON.stringify(value);
      const payloads = [
        "this is not json {", "", "null", "42", "\"text\"", "[]", "{}", "{\"type\":\"ops\"}",
        json({ type: "ops", boardId, ops: null }),
        json({ type: "ops", boardId, ops: { objects: "x", strokes: 42, deleted: [] } }),
        ops({ h_null: null, h_str: "boom" }),
        ops({ h_inf: card("h_inf", { x: "__INF__" }) }).replace("\"__INF__\"", "1e999"),
        ops({ h_other: card("h_other") }, "b_someoneelse"),
        ops({ h_type: card("h_type") }, boardId, "nonsense"),
        `{"type":"ops","boardId":${json(boardId)},"ops":{"objects":{"__proto__":{"polluted":true,"updatedAt":${at}}},"strokes":{},"deleted":{}}}`,
        json({ type: "hello", boardId, name: {}, color: 7, board: null, version: 1 }),
        json({ type: "hello", boardId, name: "Mal", color: "#000000", board: { id: boardId, objects: [1], strokes: "x", deleted: 5 }, version: 1 }),
        json({ type: "presence", boardId, id: null, cursor: "x" }),
        json({ type: "rename", boardId, name: { evil: 1 }, at: "soon" }),
        ops({ h_future: card("h_future", { updatedAt: later }) }),
        ops({ h_url: card("h_url", { type: "image", props: { src: "http://example.invalid/track.png" } }) }),
        ops({ h_svg: card("h_svg", { type: "image", props: { src: "data:image/svg+xml;base64,PHN2Zy8+" } }) }),
        json({ type: "ops", boardId, ops: { objects: {}, strokes: {}, deleted: { a: later } } }),
        json({ type: "rename", boardId, name: "Renamed from the future", at: later }),
        json({ type: "hello", boardId, name: "Mal", color: "#000000", board: { ...before[0], id: boardId, objects: { h_hello: card("h_hello", { updatedAt: later }) } }, version: 1 }),
        json({ $chunk: "c1", i: 0, of: 1000000000, d: "x" }),
        json({ $chunk: null, i: -1, of: -1, d: 7 }),
        "x".repeat(200000),
      ];
      let channels = 0;
      for (const payload of payloads) {
        channels = Math.max(channels, await mal.run((data) => globalThis.__harness.inject(data), payload));
        await sleep(30);
      }
      if (!channels) throw new Skip("no open data channel labelled 'quanta' was seen in the attacker's page, so nothing could be injected");
      await sleep(1500);

      step("victims are unharmed");
      for (const [i, peer] of victims.entries()) {
        const board = await peer.board();
        assert.equal(board.id, before[i].id, `${peer.name} no longer shows the board`);
        assert.equal(board.name, before[i].name, `${peer.name}'s board was renamed by a malformed message`);
        for (const id of ["a", "b"]) assert.deepEqual(board.objects[id], before[i].objects[id], `${peer.name}'s card ${id} changed`);
        for (const [id, why] of [["h_null", "a null object"], ["h_str", "a string object"], ["h_inf", "a non-finite number"], ["h_other", "another boardId"], ["h_type", "an unknown message type"], ["h_future", "a write an hour in the future"], ["h_hello", "a future write inside a hello board"]]) {
          assert.ok(!board.objects[id], `${peer.name} accepted ${why} (${id})`);
        }
        for (const id of ["h_url", "h_svg"]) {
          assert.doesNotMatch(String(board.objects[id]?.props?.src ?? ""), /^(https?:|data:image\/svg)/, `${peer.name} kept a remote or SVG image from a peer (${id})`);
        }
        assert.equal(await peer.run(() => ({}).polluted ?? null), null, `${peer.name}: Object.prototype was polluted`);
        const uncaught = peer.errors.filter((e) => e.startsWith("uncaught")).slice(errorsBefore[i]);
        assert.deepEqual(uncaught, [], `${peer.name} threw on hostile input`);
      }

      step("the others still work together");
      await ada.addObject(note("after_ada", 0, 400));
      await ben.addObject(note("after_ben", 300, 400));
      await flushAll(victims);
      await waitConverged(victims, { expect: expecting({ present: ["a", "b", "after_ada", "after_ben"] }) });
      for (const [peer, other] of [[ada, ben], [ben, ada]]) {
        const list = await peer.peers();
        assert.ok(list.some((entry) => entry.open && (entry.name === other.name || entry.name === null)), `${peer.name} lost ${other.name}`);
      }
    },
  },
  {
    id: 9,
    title: "6 peers in one room converge within 10 s",
    budget: 90,
    async run(world, step) {
      step("six join");
      const host = await openHost(world);
      await host.addObject(note("base", 0));
      await host.flush();
      const invitation = await invite(host);
      const guests = await Promise.all(["Ben", "Cleo", "Dev", "Eve", "Finn"].map((name) => join(world, name, invitation, 40000)));
      const peers = [host, ...guests];
      for (const peer of peers) await peer.waitForPeers(peers, 30000);
      await waitConverged(peers, { expect: expecting({ present: ["base"] }) });

      step("everyone edits");
      const editedAt = Date.now();
      await Promise.all(peers.map(async (peer, i) => {
        await peer.addObject(note(`one_${i}`, i * 300, 300));
        await peer.addStroke(stroke(`ink_${i}`, 800 + i * 30));
        await peer.addObject(note(`two_${i}`, i * 300, 500));
        await peer.flush();
      }));
      const present = ["base", ...peers.flatMap((_, i) => [`one_${i}`, `two_${i}`, `ink_${i}`])];
      await waitConverged(peers, { timeout: Math.max(1000, 10000 - (Date.now() - editedAt)), expect: expecting({ present }), what: "6 boards to converge within 10 s of editing" });
    },
  },
  {
    id: 10,
    title: "code cards on a shared board are inert",
    budget: 60,
    async run(world, step) {
      step("share a board with code cards");
      const code = (id, lang, text, y) => ({ id, type: "code", x: 0, y, text, props: { lang } });
      const seed = [code("js", "javascript", "console.log('ran-' + 6 * 7)", 0), code("py", "python", "print('ran-' + str(6 * 7))", 320)];
      const { peers } = await openRoom(world, ["Ada", "Ben"], seed);

      for (const peer of peers) {
        step(`${peer.name} tries to run them`);
        let cards;
        await waitFor(async () => {
          cards = await peer.run(() => ["js", "py"].map((id) => {
            const card = document.querySelector(`.obj[data-id="${id}"]`);
            if (!card) return null;
            const enabled = [...card.querySelectorAll("button")]
              .filter((button) => /run/i.test(`${button.textContent} ${button.title}`) && !/sandbox/i.test(button.textContent))
              .filter((button) => !button.disabled && button.getAttribute("aria-disabled") !== "true" && button.offsetParent !== null);
            const source = [card.innerText, ...[...card.querySelectorAll("textarea")].map((area) => area.value)].join("\n");
            return { enabled: enabled.map((button) => button.textContent.trim()), source };
          }));
          return cards.every(Boolean) || "the code cards are not rendered";
        }, { what: `${peer.name} to draw the code cards` });
        for (const [i, card] of cards.entries()) {
          assert.ok(card.source.includes("ran-"), `${peer.name} does not show the source of card ${seed[i].id}`);
          assert.deepEqual(card.enabled, [], `${peer.name}: card ${seed[i].id} still has an enabled Run button`);
        }
        // Press what can be pressed, and the keyboard shortcut.
        await peer.run(() => {
          for (const card of document.querySelectorAll('.obj[data-id="js"], .obj[data-id="py"]')) {
            for (const button of card.querySelectorAll("button")) if (/run/i.test(button.textContent) && !/sandbox/i.test(button.textContent)) button.click();
            card.querySelector("textarea")?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
          }
        });
      }
      step("nothing ran");
      await sleep(3000);
      for (const peer of peers) {
        const { objects } = await peer.board();
        for (const id of ["js", "py"]) assert.equal(objects[id]?.props?.output, undefined, `${peer.name}: card ${id} was run (props.output is set)`);
      }
    },
  },
  {
    id: 11,
    title: "an invite for a board id that exists locally never overwrites it",
    budget: 60,
    async run(world, step) {
      step("host shares");
      const host = await openHost(world);
      await host.addObject(note("theirs", 300));
      await host.flush();
      const invitation = await invite(host);
      const { boardId } = invitation;

      step("guest already has a different board with that id");
      const guest = await world.openPeer("Ben");
      const own = { id: "mine", type: "note", x: 0, y: 0, w: 220, h: 170, z: 1, text: "private", props: {}, author: "Ben", createdAt: Date.now(), updatedAt: Date.now() };
      await guest.run(async ({ boardId, own }) => {
        const doc = { id: boardId, name: "Mine", folderId: null, rev: 1, objects: { mine: own }, strokes: {}, deleted: {}, settings: { background: "dots" }, updatedAt: Date.now() };
        // Both stores are contract APIs (5.3).
        const library = await import("./src/local-library.js").catch(() => null);
        if (library?.saveBoard) await library.saveBoard(doc);
        else await (await import("./src/local-cache.js")).cacheBoard(doc);
      }, { boardId, own });
      await guest.closePage();

      step("guest opens the invite");
      await guest.open({ link: invitation.link });
      await guest.waitForBoard(invitation);
      assert.notEqual(await guest.boardId(), boardId, "the shared board took over the local board's id; it must open as a separate copy");
      const readOwn = () => guest.run(async (id) => {
        const library = await import("./src/local-library.js").catch(() => null);
        if (library?.loadBoard) return (await library.loadBoard(id)) ?? null;
        return (await (await import("./src/local-cache.js")).readCachedBoard(id)) ?? null;
      }, boardId);
      const unchanged = async (when) => {
        const local = await readOwn();
        assert.ok(local, `the guest's own board is gone ${when}`);
        assert.deepEqual(Object.keys(local.objects), ["mine"], `the guest's own board was overwritten or merged ${when}`);
      };
      await unchanged("after joining");

      step("edits stay in the copy, and the local board is not sent");
      await host.waitForPeers([host, guest]);
      await guest.addObject(note("reply", 600));
      await host.addObject(note("more", 900));
      await flushAll([host, guest]);
      // The copy may get a different name, so names are not compared.
      await waitConverged([host, guest], { ignore: ["name"], expect: expecting({ present: ["theirs", "reply", "more"] }) });
      await sleep(1500);
      assert.ok(!(await host.board()).objects.mine, "the guest's unrelated local board was sent to the host");
      await unchanged("after editing the shared copy");
    },
  },
  {
    id: 12,
    title: "public build: no test hooks, and a relay from the link needs approval",
    budget: 60,
    async run(world, step, { publicDir }) {
      step("the test build has the hooks");
      const host = await openHost(world);
      const invitation = await invite(host);
      if (!publicDir) throw new Skip("no public build (pass --public-site=DIR or drop --no-build)");

      step("scan the public build");
      for (const entry of await readdir(publicDir, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile() || !/\.(js|mjs|html)$/.test(entry.name)) continue;
        const file = joinPath(entry.parentPath, entry.name);
        const text = await readFile(file, "utf8");
        assert.doesNotMatch(text, /(globalThis|window|self)\s*\.\s*__quantaP2P\s*=|["'`]__quantaP2P["'`]/, `the public build defines the test hooks in ${relative(publicDir, file)}`);
      }

      step("run the public build");
      const spy = await createTcpProxy(() => null);
      let attempts = 0;
      spy.server.on("connection", () => { attempts += 1; });
      const open = await createWorld({ browser: world.browser, createRelay: createSignalStub, dir: publicDir });
      try {
        const visitor = await open.newPeer("Zed");
        const link = `${open.site.origin}/app/#p2p=${invitation.secret}&board=${invitation.boardId}`;
        await visitor.open({ link, query: { signal: `ws://127.0.0.1:${spy.port}/signal` }, hooks: false });
        await sleep(5000);
        assert.equal(await visitor.run(() => "__quantaP2P" in globalThis), false, "the public build exposes __quantaP2P with ?p2ptest=1");
        assert.ok(await visitor.run(() => document.querySelector("script[type=module]") !== null), "the public app page did not load");
        assert.equal(attempts, 0, "the app connected to a ?signal= relay from a link without asking (7.5)");
      } finally {
        await open.close();
        await spy.close();
      }
    },
  },
];

async function runScenario(scenario, browser, relay, builds) {
  const began = Date.now();
  const left = SUITE_LIMIT - 10000 - (began - started);
  if (left < 5000) return { status: "FAIL", message: "not run: the 5-minute suite limit was reached" };
  const limit = Math.min(scenario.budget * 1000, left);
  let last = "start";
  let world = null;
  try {
    await withTimeout((async () => {
      world = await createWorld({ browser, createRelay: relay.create, dir: builds.testDir });
      await scenario.run(world, (name) => { last = name; }, builds);
    })(), limit, `scenario limit (during: ${last})`);
    return { status: "PASS", seconds: (Date.now() - began) / 1000 };
  } catch (error) {
    if (error instanceof Skip) return { status: "SKIP", message: error.message };
    const message = error.message.startsWith("timed out") && error.message.includes("scenario limit")
      ? `scenario exceeded ${(limit / 1000).toFixed(0)}s during "${last}"`
      : `[${last}] ${error.message}`;
    return { status: "FAIL", message, seconds: (Date.now() - began) / 1000 };
  } finally {
    await withTimeout(Promise.resolve(world?.close()), 15000, "closing the scenario").catch((error) => console.error(`  cleanup: ${error.message}`));
  }
}

// --------------------------------------------------------------- self-test

const fetchStatus = (url) => withTimeout(new Promise((resolve, reject) => {
  get(url, (response) => {
    let body = "";
    response.on("data", (chunk) => { body += chunk; });
    response.on("end", () => resolve({ status: response.statusCode, type: response.headers["content-type"], body }));
  }).on("error", reject);
}), 5000, url);

async function checkStaticServer(dir) {
  const site = await startStaticServer(dir);
  try {
    const page = await fetchStatus(`${site.origin}/app/`);
    assert.equal(page.status, 200);
    assert.match(page.type, /text\/html/);
    assert.match(page.body, /src\/main\.js/);
    const script = await fetchStatus(`${site.origin}/app/src/main.js`);
    assert.match(script.type, /text\/javascript/);
    assert.equal((await fetchStatus(`${site.origin}/app`)).status, 301);
    assert.equal((await fetchStatus(`${site.origin}/app/api/workspace`)).status, 404, "a static host has no API");
    assert.ok([403, 404].includes((await fetchStatus(`${site.origin}/..%2f..%2fpackage.json`)).status), "path traversal");
  } finally {
    await site.close();
  }
}

/** A WebSocket client that records what it gets. */
function relayClient(port, room, peer) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/signal?room=${room}&peer=${peer}`);
  const messages = [];
  socket.on("message", (data) => messages.push(JSON.parse(data)));
  socket.on("error", () => {});
  const closed = new Promise((resolve) => socket.on("close", resolve));
  const next = async (type) => {
    let found;
    await waitFor(() => {
      const at = messages.findIndex((message) => message.type === type);
      if (at < 0) return `got ${JSON.stringify(messages)}`;
      [found] = messages.splice(at, 1);
      return true;
    }, { timeout: 5000, interval: 10, what: `${peer} to get ${type}` });
    return found;
  };
  return { socket, messages, next, closed: () => withTimeout(closed, 5000, `${peer} to be closed`), send: (message) => socket.send(typeof message === "string" ? message : JSON.stringify(message)) };
}

/** The HTTP status that refused an upgrade, or "open". */
const upgradeStatus = (port, room, peer) => withTimeout(new Promise((resolve) => {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/signal?room=${room}&peer=${peer}`);
  socket.on("unexpected-response", (request, response) => { resolve(response.statusCode); request.destroy(); });
  socket.on("error", () => {});
  socket.on("open", () => { resolve("open"); socket.close(); });
}), 5000, "refused upgrade");

async function checkRelayStub() {
  const relay = await startRelay(createSignalStub);
  const base = `http://127.0.0.1:${relay.port}`;
  const room = "r".repeat(43);
  try {
    assert.equal(await upgradeStatus(relay.port, "short", "peer-a"), 400);
    const a = relayClient(relay.port, room, "peer-a");
    assert.deepEqual((await a.next("welcome")).peers, []);
    const b = relayClient(relay.port, room, "peer-b");
    assert.deepEqual((await b.next("welcome")).peers, ["peer-a"]);
    assert.equal((await a.next("join")).peer, "peer-b");
    a.send({ type: "signal", to: "peer-b", data: "abc" });
    assert.deepEqual(await b.next("signal"), { type: "signal", from: "peer-a", data: "abc" });
    a.send({ type: "ping" });
    await a.next("pong");
    a.send({ type: "signal", to: "nobody", data: "abc" });
    assert.equal((await a.next("error")).code, "unknown-peer");
    a.send("{");
    assert.equal((await a.next("error")).code, "bad-message");
    assert.deepEqual(JSON.parse((await fetchStatus(`${base}/health`)).body), { ok: true, rooms: 1, peers: 2 });
    assert.equal(await upgradeStatus(relay.port, room, "peer-b"), 409);
    await sleep(100);
    assert.deepEqual(a.messages, [], "a refused duplicate must not produce leave or join");
    a.send({ type: "signal", to: "peer-b", data: "still-here" });
    assert.equal((await b.next("signal")).data, "still-here", "the first connection keeps its place");
    b.send("x".repeat(70000));
    assert.equal((await b.next("error")).code, "too-large");
    assert.equal(await b.closed(), 1009);
    assert.equal((await a.next("leave")).peer, "peer-b");
    const crowd = Array.from({ length: 15 }, (_, i) => relayClient(relay.port, room, `crowd-${i}`));
    await Promise.all(crowd.map((client) => client.next("welcome")));
    const extra = relayClient(relay.port, room, "one-too-many");
    assert.equal((await extra.next("error")).code, "room-full");
    assert.equal(await extra.closed(), 4001);
    for (const client of [a, ...crowd]) client.socket.close();
  } finally {
    await relay.close();
  }
}

// The base app without hooks: its own modules stand in for them.
const baseBoard = (peer) => peer.run(async () => {
  const { state } = await import("./src/doc.js");
  return structuredClone(state.board);
}, null, 10000, "reading doc.js");
const baseBoot = (peer) => waitFor(async () => (await baseBoard(peer)) ? true : "no board yet", { what: `${peer.name}'s app to boot` });

async function checkContexts(world) {
  const [a, b] = [await world.openPeer("Ada", { hooks: false }), await world.openPeer("Ben", { hooks: false })];
  await baseBoot(a);
  await baseBoot(b);
  const first = await baseBoard(a);
  assert.notEqual(first.id, (await baseBoard(b)).id, "each device makes its own board");
  assert.equal(Object.keys(first.objects).length, 0, "demo boards are not seeded in tests");
  await a.run(async () => {
    localStorage.setItem("harness:only-a", "1");
    const doc = await import("./src/doc.js");
    doc.addObject({ id: "only_a", type: "note", x: 5 });
  });
  await sleep(2000);
  assert.equal(await b.run(() => localStorage.getItem("harness:only-a")), null, "localStorage is shared between contexts");
  assert.equal(await b.run(async (id) => (await import("./src/local-cache.js")).readCachedBoard(id).then((doc) => doc ?? null), first.id), null, "IndexedDB is shared between contexts");
  await a.reload({ hooks: false });
  await baseBoot(a);
  assert.ok((await baseBoard(a)).objects.only_a, "a reload keeps the board");
  await assert.rejects(a.waitForHooks(1500), /Ada: globalThis\.__quantaP2P is not defined/);
  await assert.rejects(a.board(), /__quantaP2P\.board is not defined/);
  return [a, b];
}

async function checkConvergence([a, b]) {
  const read = async (peer) => ({ ...(await baseBoard(peer)), id: "same", name: "same" });
  await assert.rejects(waitConverged([a, b], { read, timeout: 1000 }), (error) => {
    assert.match(error.message, /objects\.only_a: missing on Ben, Ada=\{/);
    return true;
  });
  const card = (await baseBoard(a)).objects.only_a;
  await b.run(async (value) => {
    const { state } = await import("./src/doc.js");
    state.board.objects[value.id] = value;
  }, card);
  await waitConverged([a, b], { read, timeout: 3000 });
  await assert.rejects(waitConverged([a, b], { read, timeout: 500, expect: () => ["lost_edit is missing"] }), /Ada: lost_edit is missing/);
  const doc = (x) => ({ id: "d", objects: { o: { x } } });
  assert.deepEqual(diffBoards([{ name: "A", board: doc(1) }, { name: "B", board: doc(2) }]), ["objects.o.x: A=1 B=2"]);
  assert.deepEqual(diffBoards([{ name: "A", board: { ...doc(1), rev: 1 } }, { name: "B", board: { ...doc(1), rev: 9 } }]), []);
}

/** Two raw peer connections, to prove that the partition really partitions. */
async function checkPartition(world) {
  const [a, b] = [await world.openPeer("Gia", { hooks: false }), await world.openPeer("Hal", { hooks: false })];
  for (const peer of [a, b]) {
    await peer.run(() => {
      const pc = new RTCPeerConnection({ iceServers: [{ urls: "stun:stun.example.invalid" }] });
      const test = (globalThis.test = { pc, got: [], candidates: [] });
      test.listen = (channel) => { test.channel = channel; channel.onmessage = (event) => test.got.push(event.data); };
      pc.ondatachannel = (event) => test.listen(event.channel);
      pc.onicecandidate = (event) => event.candidate && test.candidates.push(event.candidate.toJSON());
      test.gathered = new Promise((resolve) => { pc.onicegatheringstatechange = () => pc.iceGatheringState === "complete" && resolve(); });
    });
    assert.deepEqual(await peer.run(() => test.pc.getConfiguration().iceServers), [], "ICE servers must be forced off");
  }
  // One side trickles its candidates, the other puts them in the SDP: both paths are rewritten.
  const offer = await a.run(async () => {
    test.listen(test.pc.createDataChannel("quanta"));
    await test.pc.setLocalDescription();
    const { type, sdp } = test.pc.localDescription;
    await test.gathered;
    return { type, sdp: sdp.replace(/^a=candidate:.*\r\n/gm, "") };
  });
  const answer = await b.run(async (offer) => {
    await test.pc.setRemoteDescription(offer);
    await test.pc.setLocalDescription();
    await test.gathered;
    return test.pc.localDescription.toJSON();
  }, offer);
  const candidates = await a.run(() => test.candidates);
  assert.ok(candidates.length, "no host candidates were gathered");
  await b.run(async (list) => { for (const candidate of list) await test.pc.addIceCandidate(candidate); }, candidates);
  await a.run((answer) => test.pc.setRemoteDescription(answer), answer);
  const open = (peer) => waitFor(async () => (await peer.run(() => test.channel?.readyState)) === "open" || "channel not open", { timeout: 10000, what: `${peer.name}'s data channel` });
  await open(a);
  await open(b);

  const send = (peer, text) => peer.run((text) => test.channel.send(text), text);
  const got = (peer, text) => peer.run((text) => test.got.includes(text), text);
  const arrives = (peer, text, timeout = 10000) => waitFor(async () => (await got(peer, text)) || "not received", { timeout, what: `${peer.name} to receive "${text}"` });
  await send(a, "one");
  await arrives(b, "one");
  assert.ok(world.fabric.stats.forwarded > 0, "traffic did not go through the forwarders");
  assert.equal(await a.run(() => globalThis.__harness.inject("injected")), 1, "the data channel was not captured for injection");
  await arrives(b, "injected");

  await a.context.setOffline(true);
  await send(a, "only-set-offline");
  await sleep(1000);
  console.log(`  info: with setOffline() alone a data channel message ${await got(b, "only-set-offline") ? "still arrives (hence the forwarders)" : "does not arrive"}`);
  await a.context.setOffline(false);

  for (const [cut, label] of [[a, "offerer"], [b, "answerer"]]) {
    await cut.goOffline();
    await send(a, `cut-a-${label}`);
    await send(b, `cut-b-${label}`);
    await sleep(2500);
    assert.equal(await got(b, `cut-a-${label}`), false, `isolating the ${label} did not stop A -> B`);
    assert.equal(await got(a, `cut-b-${label}`), false, `isolating the ${label} did not stop B -> A`);
    await cut.goOnline();
    await arrives(b, `cut-a-${label}`, 20000);
    await arrives(a, `cut-b-${label}`, 20000);
  }
}

/** Signaling through the per-device proxy: isolate, heal, relay restart. */
async function checkProxy(world) {
  const peer = await world.openPeer("Ivy", { hooks: false });
  let attempt = 0; // a fresh peerId each time, as clients must after 7.1
  const connect = () => peer.run((url) => new Promise((resolve) => {
    const socket = (globalThis.signal = new WebSocket(url));
    socket.onmessage = (event) => resolve(JSON.parse(event.data).type);
    socket.onclose = () => resolve("closed");
  }), `${peer.signalUrl}?room=${"p".repeat(43)}&peer=page-peer-${attempt++}`);
  const closed = () => waitFor(async () => (await peer.run(() => signal.readyState)) === 3 || "still open", { what: "the signaling socket to close" });
  assert.equal(await connect(), "welcome", "connect #" + attempt);
  peer.isolate();
  await closed();
  assert.equal(await connect(), "closed", "an isolated device reached the relay");
  peer.heal();
  assert.equal(await connect(), "welcome", "connect #" + attempt);
  await world.stopRelay();
  await closed();
  assert.equal(await connect(), "closed");
  await world.restartRelay();
  assert.equal(await connect(), "welcome", "connect #" + attempt);
}

async function selfTest(browser, dir) {
  let world = null;
  let devices = null;
  const checks = [
    ["static server", () => checkStaticServer(dir)],
    ["relay stub (section 2)", () => checkRelayStub()],
    ["isolated contexts, persistence, missing-hook message", async () => {
      world = await createWorld({ browser, createRelay: createSignalStub, dir });
      devices = await checkContexts(world);
    }],
    ["convergence diff", () => checkConvergence(devices)],
    ["network partition (UDP forwarders) and injection", () => checkPartition(world)],
    ["signaling proxy and relay restart", () => checkProxy(world)],
  ];
  let failed = 0;
  try {
    for (const [name, check] of checks) {
      try {
        await withTimeout(check(), 60000, name);
        console.log(`PASS  self-test: ${name}`);
      } catch (error) {
        failed += 1;
        console.log(`FAIL  self-test: ${name}: ${error.message}`);
      }
    }
  } finally {
    await world?.close();
  }
  console.log(failed ? `${failed} self-test check(s) failed` : "Self-test passed");
  return failed;
}

// -------------------------------------------------------------------- main

async function main() {
  if (flag("list")) {
    for (const scenario of scenarios) console.log(`${scenario.id}  ${scenario.title}`);
    return 0;
  }
  const only = option("only")?.split(",").map(Number);
  const chosen = only ? scenarios.filter((scenario) => only.includes(scenario.id)) : scenarios;
  assert.ok(chosen.length, "--only matched no scenario");

  // The public build goes to a temporary copy, then dist/site gets the test build.
  let publicDir = option("public-site");
  const testDir = option("site") ?? siteDir;
  let scratch = null;
  if (!flag("no-build") && !option("site")) {
    if (flag("self-test")) await buildSite();
    else {
      if (!publicDir && chosen.some((scenario) => scenario.id === 12)) {
        await buildSite();
        scratch = await mkdtemp(joinPath(tmpdir(), "quanta-p2p-public-"));
        publicDir = scratch;
        await cp(siteDir, scratch, { recursive: true });
      }
      await buildSite({ test: true });
    }
  }
  const browser = await launchBrowser({ headed: flag("headed") });
  try {
    // The self-test needs a build without hooks, so it uses the public one.
    if (flag("self-test")) return await selfTest(browser, testDir);
    const relay = await loadRelay();
    console.log(`Relay: ${relay.name}`);
    const results = [];
    for (const scenario of chosen) {
      const result = await runScenario(scenario, browser, relay, { testDir, publicDir });
      results.push(result);
      const time = result.seconds ? ` (${result.seconds.toFixed(1)}s)` : "";
      console.log(`${result.status}  ${scenario.id} ${scenario.title}${time}${result.message ? `\n      ${result.message}` : ""}`);
    }
    const count = (status) => results.filter((result) => result.status === status).length;
    console.log(`\n${count("PASS")} passed, ${count("FAIL")} failed, ${count("SKIP")} skipped in ${((Date.now() - started) / 1000).toFixed(0)}s`);
    return count("FAIL");
  } finally {
    await withTimeout(browser.close(), 10000, "closing Chromium").catch((error) => console.error(error.message));
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }
}

// Whatever goes wrong, the run ends within the suite limit.
setTimeout(() => {
  console.error("FAIL  the suite did not finish within 5 minutes");
  process.exit(1);
}, SUITE_LIMIT).unref();

main().then(
  (failed) => { process.exitCode = failed ? 1 : 0; },
  (error) => {
    console.error(`FAIL  ${error.stack ?? error.message}`);
    process.exit(1);
  },
);
