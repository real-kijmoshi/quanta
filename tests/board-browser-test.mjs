// Optional real-browser checks. No external server or production workspace.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromiumExecutable, freePort, resolvePlaywright, spawnServer, waitHealthy } from "./browser-helper.mjs";

const resolved = resolvePlaywright();
assert(resolved, "Install Playwright locally or use an existing npx cache to run browser checks");
const executablePath = chromiumExecutable(resolved.chromium);
const data = await mkdtemp(join(tmpdir(), "quanta-browser-"));
const errors = [];
let server, browser;

async function board(base, viewport, touch = false) {
  const response = await fetch(base + "/api/boards", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Browser test" }),
  });
  assert(response.ok);
  const { id } = await response.json();
  return openBoard(base, id, viewport, touch);
}

async function openBoard(base, id, viewport, touch = false) {
  const page = await browser.newPage({ viewport, hasTouch: touch, isMobile: touch });
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(10000);
  await page.route(/^https?:\/\//, route =>
    new URL(route.request().url()).origin === base ? route.continue() : route.abort());
  await page.addInitScript(() => localStorage.setItem("quanta:identity:named", "true"));
  await page.goto(base + "/?board=" + encodeURIComponent(id));
  await page.waitForFunction(async id => (await import("/src/doc.js")).state.board?.id === id, id);
  await page.waitForSelector("#emptyBoard");
  return page;
}

async function desktop(page) {
  await page.click("#moreBtn");
  await page.keyboard.press("End");
  assert(await page.evaluate(() => document.activeElement ===
    [...document.querySelectorAll("#moreMenu button:not(:disabled)")].filter(b => b.getClientRects().length).at(-1)));
  await page.keyboard.press("Escape");
  assert(!await page.isVisible("#moreMenu"));
  await page.click("#zoomOptions");
  await page.getByRole("menuitem", { name: "150%", exact: true }).click();
  await page.waitForFunction(() => document.querySelector("#zoomLabel").textContent === "150%");
  await page.click("#zoomLabel");
  await page.waitForFunction(() => document.querySelector("#zoomLabel").textContent === "100%");
  const count = () => page.evaluate(async () => (await import("/src/doc.js")).objectList().length);
  await page.hover('[data-tool="pen"]');
  assert.match(await page.innerText(".tool-hint"), /snap/);
  await page.click('[data-tool="pen"]');
  const slider = page.locator("#inkBar input[type=range]");
  const box = await slider.boundingBox();
  await page.mouse.move(box.x + 5, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2, { steps: 12 });
  await page.mouse.up();
  assert.equal(await slider.inputValue(), await slider.getAttribute("max"), "a slider drag survives live updates");
  await page.click("#inkBar .size-value");
  assert.equal(await slider.inputValue(), "1", "last pen width wraps to the first preset");
  await page.keyboard.press("Enter");
  assert.equal(await slider.inputValue(), "2", "keyboard activates width presets");
  await page.click('[data-tool="note"]');
  await page.mouse.click(700, 300, { button: "right" });
  assert.equal(await count(), 0, "right-click never inserts a card");
  await page.getByRole("menuitem", { name: "Sticky note" }).click();
  await page.keyboard.type("Tidal forces");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+k");
  await page.fill("#paletteInput", "tidal");
  await page.keyboard.press("Enter");
  await page.click('#objectToolbar [data-act="delete"]');
  assert.equal(await count(), 0);
  await page.click(".toast-action");
  assert.equal(await count(), 1);
  const camera = () => page.evaluate(async () => {
    const { view } = await import("/src/view.js");
    return [view.x, view.y, view.zoom];
  });
  await page.evaluate(async () => (await import("/src/view.js")).centerOn(-4200, 6200, 0.5));
  const before = await camera();
  await page.keyboard.press("Control+f");
  await page.fill("#overviewSearch", "forces");
  assert.equal(await page.innerText("#overviewList mark"), "forces");
  await page.keyboard.press("Enter");
  assert.equal(await page.isVisible("#overviewPanel"), false);
  const found = await camera();
  assert.notDeepEqual(found, before);
  await page.getByRole("button", { name: "Go back", exact: true }).click();
  assert.deepEqual(await camera(), before, "return to the original location and zoom");
  await page.click("#zoomOptions");
  await page.getByRole("menuitem", { name: "Next view" }).click();
  assert((await camera()).every((v, i) => Math.abs(v - found[i]) < 1e-8), "return to the search result");
  await page.click("#zoomOptions");
  await page.getByRole("menuitem", { name: "Previous view" }).click();
  assert.deepEqual(await camera(), before);
  await page.keyboard.press("Control+f");
  await page.fill("#overviewSearch", "forces");
  await page.keyboard.press("Enter");
  await page.click("#zoomOptions");
  await page.getByRole("menuitem", { name: "Previous view" }).click();
  await page.keyboard.press("Delete");
  assert.equal(await count(), 1, "Previous view clears the off-screen search selection");
  await page.keyboard.press("Shift+f");
  await page.waitForSelector("#exitFocus");
  assert.equal(await page.isVisible(".topbar"), false);
  await page.click("#exitFocus");
  assert(await page.isVisible(".topbar"));
  const bounds = await page.evaluate(async () => {
    const { addObject } = await import("/src/doc.js");
    const { jumpToCard } = await import("/src/ui.js");
    const { viewportWorldRect } = await import("/src/view.js");
    addObject({ id: "poster", type: "frame", x: 100, y: 200, w: 3400, h: 2200, text: "Poster" });
    addObject({ id: "final", type: "frame", x: 4200, y: 200, w: 400, h: 300, text: "Closing slide" });
    jumpToCard("poster");
    return viewportWorldRect();
  });
  assert(bounds.x < 100 && bounds.y < 200 && bounds.r > 3500 && bounds.b > 2400,
    "large frames fit entirely in the viewport");
  await page.click("#pagesBtn");
  await page.fill("#frameFilter", "closing");
  assert.equal(await page.locator("#pageList .page-row").count(), 1);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  assert.equal(await page.locator("#pageList [aria-current]").getAttribute("data-frame"), "final");
  await page.fill("#frameFilter", "1");
  assert.equal(await page.locator("#pageList .page-row").getAttribute("data-frame"), "poster");
  await page.click("#pagesBtn");
  await page.evaluate(async () => (await import("/src/view.js")).centerOn(-2300, 900, 1.5));
  const writingPosition = await camera();
  await page.click("#presentBtn");
  await page.waitForSelector("#presentOverlay");
  assert.notDeepEqual(await camera(), writingPosition);
  await page.keyboard.press("l");
  await page.mouse.move(640, 350);
  assert(await page.isVisible("#laserDot"));
  await page.mouse.click(640, 350);
  assert(await page.locator("#app").evaluate(node => node.inert));
  await page.keyboard.press("l");
  assert(!await page.isVisible("#laserDot"));
  await page.keyboard.press("End");
  assert.equal(await page.innerText("#presentCount"), "2 / 2");
  await page.keyboard.press("Home");
  assert.equal(await page.innerText("#presentCount"), "1 / 2");
  await page.selectOption("#presentLabel", "1");
  assert.equal(await page.innerText("#presentCount"), "2 / 2");
  await page.keyboard.press("Delete");
  assert.equal(await count(), 3);
  // Let the debounced viewport save fire while the slide is still visible.
  await page.waitForTimeout(380);
  await page.getByRole("button", { name: "Exit presentation" }).click();
  assert.deepEqual(await camera(), writingPosition, "presentation preserves the editing viewport");
}

async function collaborationControls(page) {
  if (!await page.isVisible("#workspaceSettingsBtn")) await page.click("#sidebarToggle");
  await page.click("#workspaceSettingsBtn");
  await page.keyboard.press("End");
  assert.equal(await page.locator(".settings-nav button:last-child").getAttribute("aria-current"), "true");
  await page.keyboard.press("Home");
  assert.equal(await page.locator(".settings-nav button:first-child").getAttribute("aria-current"), "true");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+k");
  await page.fill("#paletteInput", "Customize toolbar");
  await page.keyboard.press("Enter");
  await page.waitForSelector(".tool-editor input:focus");
  const original = await page.locator(".tool-editor-row").first().getAttribute("data-tool");
  await page.keyboard.press("Alt+ArrowDown");
  assert.equal(await page.locator(".tool-editor-row").nth(1).getAttribute("data-tool"), original);
  await page.keyboard.press("Alt+ArrowUp");
  assert.equal(await page.locator(".tool-editor-row").first().getAttribute("data-tool"), original);
  await page.keyboard.press("Escape");
  await page.click("#shareBtn");
  await page.waitForSelector(".share-body .share-link");
  assert(await page.locator(".share-link input").first().evaluate(field => field.readOnly));
  await page.keyboard.press("Escape");
  await page.evaluate(async () => {
    (await import("/src/doc.js")).addObject({ id: "discussion", type: "comment", x: 100, y: 200, w: 30, h: 30, props: { thread: [] } });
  });
  await page.click("#commentsBtn");
  const reply = page.locator('#commentList [data-thread="discussion"] textarea');
  await reply.fill("Keep this draft");
  await page.click('[data-comments="resolved"]');
  assert(!await reply.isVisible());
  await page.click('[data-comments="open"]');
  assert.equal(await reply.inputValue(), "Keep this draft");
  await reply.press("Enter");
  await page.click('#commentList [data-act="resolve"]');
  await page.click('[data-comments="resolved"]');
  await page.locator("#commentList").getByText("Keep this draft", { exact: true }).waitFor();
  assert.equal(await reply.inputValue(), "");
  await page.click('#commentList [data-act="remove"]');
  await page.evaluate(async () => {
    const doc = await import("/src/doc.js");
    const props = doc.object("discussion").props;
    doc.updateObject("discussion", { props: { ...props, resolved: false } });
  });
  await page.click("#confirmOk");
  await page.locator("#toast").filter({ hasText: /thread changed/ }).waitFor();
  await page.click("#commentsBtn");
}

async function arrangeAndPaste(page) {
  await page.evaluate(async () => {
    const doc = await import("/src/doc.js");
    const { select } = await import("/src/objects.js");
    const { centerOn } = await import("/src/view.js");
    doc.addObject({ id: "first", type: "note", x: 100, y: 200, w: 140, h: 120, text: "First" });
    doc.addObject({ id: "second", type: "note", x: 400, y: 350, w: 140, h: 120, text: "Second" });
    doc.addObject({ id: "line", type: "arrow", x: 240, y: 250, w: 160, h: 150, props: { from: "first", to: "second" } });
    centerOn(350, 350, 1);
    select(["first", "second", "line"]);
  });
  const position = () => page.evaluate(async () => (await import("/src/doc.js")).object("second").x);
  await page.selectOption(".arrange-cards", "row");
  assert.equal(await position(), 264);
  await page.keyboard.press("Control+z");
  assert.equal(await position(), 400);
  const modifier = process.platform === "darwin" ? "Meta" : "Control";
  await page.keyboard.press(modifier + "+c");
  await page.keyboard.press(modifier + "+v");
  await page.waitForFunction(async () => (await import("/src/doc.js")).objectList().length === 6);
  assert(await page.evaluate(async () => {
    const doc = await import("/src/doc.js");
    const arrow = doc.objectList().find(o => o.type === "arrow" && o.id !== "line");
    return arrow.props.from !== "first" && doc.object(arrow.props.from)?.text === "First"
      && arrow.props.to !== "second" && doc.object(arrow.props.to)?.text === "Second";
  }));
  await page.keyboard.press("Control+z");
  assert.equal(await page.evaluate(async () => (await import("/src/doc.js")).objectList().length), 3);
  await page.keyboard.press("Control+f");
  const map = page.locator("#overviewMap");
  await map.waitFor();
  await map.evaluate(node => Promise.all(node.parentElement.getAnimations().map(a => a.finished)));
  const box = await map.boundingBox();
  await page.mouse.move(box.x + 30, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 30, box.y + box.height / 2, { steps: 6 });
  await page.mouse.up();
  assert(await map.isVisible(), "drag leaves the map available for further navigation");
  const centerX = () => page.evaluate(async () => {
    const rect = (await import("/src/view.js")).viewportWorldRect();
    return (rect.x + rect.r) / 2;
  });
  const afterDrag = await centerX();
  assert(afterDrag > 350);
  await map.press("ArrowLeft");
  assert(await centerX() < afterDrag);
  await map.click();
  assert(!await map.isVisible(), "a click jumps to the destination and closes the panel");
}

async function switchDuringStroke(page) {
  await page.click('[data-tool="pen"]');
  const box = await page.locator("#canvasShell").boundingBox();
  await page.mouse.move(box.x + 120, box.y + 120);
  await page.mouse.down();
  await page.mouse.move(box.x + 190, box.y + 150);
  await page.evaluate(async () => {
    const doc = await import("/src/doc.js");
    const next = await doc.createBoard("Another board");
    await (await import("/src/sidebar.js")).switchBoard(next.id);
  });
  await page.mouse.up();
  assert.equal(await page.evaluate(async () => (await import("/src/doc.js")).strokeList().length), 0,
    "a stroke started on another board cannot land on the newly opened one");
}

async function touchSlides(page) {
  await page.evaluate(async () => {
    const { addObject } = await import("/src/doc.js");
    for (let i = 0; i < 2; i++) {
      addObject({ id: "slide" + i, type: "frame", x: 1200 * i, y: 0, w: 1000, h: 1400, text: "Slide " + i });
    }
    (await import("/src/present.js")).startPresentation();
  });
  const session = await page.context().newCDPSession(page);
  const send = (type, x) => session.send("Input.dispatchTouchEvent", {
    type, touchPoints: x == null ? [] : [{ x, y: 180 }],
  });
  const swipe = async () => {
    await send("touchStart", 290);
    for (const x of [260, 210, 175, 165]) await send("touchMove", x);
    await send("touchEnd");
  };
  await swipe();
  assert.equal(await page.innerText("#presentCount"), "2 / 2");
  await page.tap("#laserToggle");
  await page.waitForSelector('#laserToggle[aria-pressed="true"]');
  await swipe();
  assert.equal(await page.innerText("#presentCount"), "2 / 2", "laser strokes do not change slide");
  assert(!await page.isVisible("#laserDot"));
  await page.tap('[data-close="presentOverlay"]');
  await session.detach();
}

async function tabletDocks(page) {
  await page.setViewportSize({ width: 820, height: 390 });
  await page.evaluate(async () => (await import("/src/canvas.js")).setMode("pen"));
  for (const dock of ["left", "right", "bottom", "top"]) {
    const overlaps = await page.evaluate(async dock => {
      document.body.dataset.dock = dock;
      await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
      const selectors = ["#toolbar", "#inkBar", ".zoom-bar"];
      const boxes = selectors.map(selector => document.querySelector(selector).getBoundingClientRect());
      const collisions = [];
      for (const [i, a] of boxes.entries()) {
        for (const [j, b] of boxes.entries()) {
          if (j <= i) continue;
          if (a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top) {
            collisions.push([selectors[i], selectors[j]]);
          }
        }
      }
      return collisions;
    }, dock);
    assert.deepEqual(overlaps, [], `touch controls should not overlap with the ${dock} dock`);
  }
}

async function mobile(page) {
  await page.tap('[data-quick-add="pen"]');
  await page.tap(".ink-options");
  await page.tap('[aria-label="Red ink"]');
  assert.equal(await page.getAttribute('[aria-label="Red ink"]', "aria-pressed"), "true");
  await page.tap(".ink-options");
  const rect = await page.locator(".size-slider").boundingBox();
  assert(rect.x >= 0 && rect.x + rect.width <= page.viewportSize().width);
  await page.tap('[data-tool="select"]');
  await page.tap('[data-quick-add="note"]');
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+f");
  await page.tap("#savedViewsBtn");
  await page.fill(".view-form input", "Chapter one");
  await page.tap(".view-form button[type=submit]");
  await page.waitForSelector(".open-view");
  await page.evaluate(async () => (await import("/src/view.js")).setZoom(1.5));
  await page.tap(".update-view");
  await page.tap("#confirmOk");
  await page.waitForFunction(() => document.querySelector(".open-view small")?.textContent === "150%");
  await page.reload();
  await page.waitForSelector("#canvasShell");
  await page.keyboard.press("Control+k");
  await page.fill("#paletteInput", "chapter one");
  assert.match(await page.innerText(".palette-item.active"), /Chapter one/);
}

async function exampleBoards(base) {
  const page = await board(base, { width: 320, height: 720 }, true);
  for (const [template, label, selector] of [
    ["cafe", "Start quiz", ".study-quiz-question"],
    ["team", "Open workshop", ".workshop-presets"],
  ]) {
    await page.evaluate(async () => (await import("/src/ui.js")).openTemplates());
    await page.tap('[data-filter="examples"]');
    assert.equal(await page.locator("#templateGrid button:visible").count(), 2);
    assert(await page.locator("#templateOverlay").evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await page.tap('button[data-template="' + template + '"]');
    await page.getByRole("button", { name: label, exact: true }).tap();
    await page.waitForSelector(selector);
    assert.equal(await page.evaluate(async () =>
      (await import("/src/doc.js")).objectList().filter(o => o.type === "note").length), 6);
    await page.keyboard.press("Escape");
  }
  await page.close();
}

async function studyAndExport(base) {
  const page = await board(base, { width: 390, height: 780 }, true);
  const command = async value => {
    await page.keyboard.press("Control+k");
    await page.fill("#paletteInput", value);
    await page.keyboard.press("Enter");
  };
  await command("Mind map from outline");
  await page.getByText("Try example", { exact: true }).click();
  await page.waitForSelector(".outline-preview svg");
  const outline = page.getByLabel("Outline", { exact: true });
  await outline.fill("Roots\n  Apples\n   Wrong");
  assert(await page.getByText("Create mind map", { exact: true }).isDisabled());
  await outline.fill("Roots\n  Apples\n    Gala\n  Pears");
  await page.getByText("Create mind map", { exact: true }).click();
  const map = await page.evaluate(async () => {
    const { objectList, object } = await import("/src/doc.js");
    const arrows = objectList().filter(o => o.type === "arrow");
    return arrows.map(o => [object(o.props.from).text, object(o.props.to).text]);
  });
  assert.deepEqual(map, [["Roots", "Apples"], ["Apples", "Gala"], ["Roots", "Pears"]]);
  await page.keyboard.press("Control+z");
  assert.equal(await page.evaluate(async () => (await import("/src/doc.js")).objectList().length), 0);
  await command("Quiz from flashcards");
  await page.getByText("More flashcards needed").waitFor();
  await page.getByText("Paste flashcards", { exact: true }).click();
  const input = page.getByLabel("Questions and answers");
  const add = page.getByRole("button", { name: "Add cards", exact: true });
  await input.fill("One\tUno\nInvalid row");
  assert(await add.isDisabled());
  await input.fill("One\tUno\nTwo :: Dos\nOne\tUno");
  assert.equal(await page.locator(".flashcard-preview li").count(), 2);
  await add.click();
  await page.getByRole("button", { name: "Start quiz" }).click();
  for (let i = 0; i < 2; i++) {
    const prompt = await page.innerText(".study-quiz-question");
    const correct = prompt.includes("One") ? "Uno" : "Dos";
    const answer = i === 0 ? (correct === "Uno" ? "Dos" : "Uno") : correct;
    await page.locator(".study-quiz-options button").filter({ hasText: answer }).click();
    await page.locator(".study-quiz-actions button").first().click();
  }
  await page.getByText("1 of 2 correct.").waitFor();
  await page.getByText("Retry missed questions").click();
  assert.equal(await page.locator(".study-quiz-body progress").getAttribute("max"), "1");
  await page.keyboard.press("Escape");
  const download = page.waitForEvent("download");
  await command("Export notes as Markdown");
  const file = await download;
  assert.match(file.suggestedFilename(), /\.md$/);
  const content = await readFile(await file.path(), "utf8");
  assert.match(content, /Uno/);
  assert.match(content, /Dos/);
  const deckReady = page.waitForEvent("download");
  await command("Download offline flashcards");
  const deck = await deckReady;
  assert.match(deck.suggestedFilename(), /-flashcards\.html$/);
  assert.match(await readFile(await deck.path(), "utf8"), /"answer":"Uno"/);
  await page.keyboard.press("Control+z");
  assert.equal(await page.evaluate(async () => (await import("/src/doc.js")).objectList().length), 0,
    "one undo removes the imported cards and their frame");
  await page.close();
}

async function workshop(base) {
  const host = await board(base, { width: 1280, height: 800 });
  const id = new URL(host.url()).searchParams.get("board");
  const guest = await openBoard(base, id, { width: 320, height: 680 }, true);
  await guest.evaluate(async () => (await import("/src/view.js")).centerOn(1234, 5678, 1));
  await host.waitForFunction(async () => [...(await import("/src/core.js")).app.peers.values()].some(p => p.view?.cx === 1234));
  await host.click("#teamBtn");
  await host.getByRole("button", { name: /Join .* at their current view/ }).click();
  const joined = await host.evaluate(async () => {
    const rect = (await import("/src/view.js")).viewportWorldRect();
    return [Math.round((rect.x + rect.r) / 2), Math.round((rect.y + rect.b) / 2), (await import("/src/core.js")).app.following];
  });
  assert.deepEqual(joined, [1234, 5678, null]);
  await host.evaluate(async () => {
    const { addObject, transact } = await import("/src/doc.js");
    transact(() => {
      for (let i = 1; i <= 4; i++) {
        addObject({ id: "idea-" + i, type: "note", text: "Idea " + i, x: i * 240, y: 120, w: 200, h: 160 });
      }
    });
    (await import("/src/ui.js")).runCommand("workshop");
  });

  const dialog = page => page.getByRole("dialog", { name: "Workshop" });
  const card = (page, number) => dialog(page).locator('[data-idea="idea-' + number + '"]');
  const waitForCount = (page, number, count) => page.waitForFunction(
    ({ number, count }) => document.querySelector('[data-idea="idea-' + number + '"] b')?.textContent === String(count),
    { number, count },
  );

  await dialog(host).getByRole("button", { name: "5 min", exact: true }).click();
  await guest.locator("#workshopClock").click();
  await card(guest, 4).waitFor();
  assert.equal(await dialog(guest).locator(".workshop-card").count(), 4);
  for (const selector of [".topbar", ".workshop-dialog"]) {
    const fits = await guest.locator(selector).evaluate(el => {
      const bounds = el.getBoundingClientRect();
      return bounds.left >= 0 && bounds.right <= innerWidth && el.scrollWidth <= el.clientWidth + 1;
    });
    assert(fits, selector + " fits at 320px with the workshop active");
  }

  for (const number of [1, 2, 3]) await card(host, number).click();
  await dialog(host).getByText("0 votes left").waitFor();
  assert.equal(await card(host, 4).getAttribute("aria-disabled"), "true");
  await card(host, 4).dispatchEvent("click");
  assert.equal(await card(host, 4).getAttribute("aria-pressed"), "false");
  await waitForCount(guest, 1, 1);
  const search = dialog(host).getByRole("searchbox");
  await search.focus();
  await search.dispatchEvent("compositionstart");
  await card(guest, 1).click();
  await host.waitForFunction(async () => [...(await import("/src/core.js")).app.peers.values()].some(p => p.workshop?.votes.includes("idea-1")));
  assert(await search.evaluate(node => node === document.activeElement));
  await search.dispatchEvent("compositionend");
  await waitForCount(host, 1, 2);
  await card(host, 1).click();
  await dialog(host).getByText("1 vote left").waitFor();
  assert.equal(await card(host, 1).getAttribute("aria-pressed"), "false");
  await waitForCount(guest, 1, 1);
  await card(host, 4).click();
  await waitForCount(guest, 4, 1);

  await dialog(host).getByRole("button", { name: "Finish voting" }).click();
  await dialog(guest).getByText("Voting closed").waitFor();
  // A stale client can still send a ballot while the finish signal is in flight.
  await guest.evaluate(async () => {
    const host = [...(await import("/src/core.js")).app.peers.values()].find(p => p.workshop?.until);
    (await import("/src/doc.js")).sendPresence({ workshop: { round: host.workshop.round, votes: ["idea-4"] } });
  });
  await host.waitForFunction(async () => [...(await import("/src/core.js")).app.peers.values()].some(p => p.workshop?.votes.includes("idea-4")));
  assert.equal(await card(host, 1).locator("b").innerText(), "1", "late ballots cannot rewrite final scores");
  assert.equal(await card(guest, 1).getAttribute("aria-disabled"), "true");
  await card(guest, 1).dispatchEvent("click");
  assert.equal(await card(guest, 1).getAttribute("aria-pressed"), "true");
  assert.equal(await dialog(guest).getByRole("button", { name: "Save results" }).count(), 0);
  await dialog(host).getByRole("button", { name: "Save results" }).click();
  for (const page of [host, guest]) {
    await page.waitForFunction(async () => {
      const { objectList } = await import("/src/doc.js");
      const results = objectList().filter(obj => obj.type === "text" && obj.props?.workshopRound);
      return results.length === 1 && results[0].text.includes("Idea 1");
    });
  }
  await dialog(host).getByRole("button", { name: "Close round" }).click();
  for (const page of [host, guest]) {
    await page.locator("#workshopClock").waitFor({ state: "hidden" });
    await dialog(page).getByRole("button", { name: "5 min", exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await dialog(page).waitFor({ state: "hidden" });
    await page.close();
  }
}

try {
  const port = await freePort();
  const base = "http://127.0.0.1:" + port;
  server = await spawnServer(port, data, { QUANTA_HOME: data });
  assert(await waitHealthy(base), server.log());
  browser = await resolved.chromium.launch({ executablePath: executablePath || undefined, headless: true });
  const mouse = await board(base, { width: 1440, height: 900 });
  await mouse.click("#emptyTemplates");
  await mouse.waitForSelector("#templateOverlay[open]");
  await mouse.click('#templateFilters [data-filter="writing"]');
  assert.equal(await mouse.locator("#templateGrid button:visible").count(), 2);
  await mouse.keyboard.press("Escape");
  await mouse.click("#helpBtn");
  await mouse.fill("#shortcutSearch", "zoom");
  assert(await mouse.locator("#shortcutGrid .shortcut-entry").count() > 0);
  await mouse.fill("#shortcutSearch", "zzzznosuchkey");
  assert.equal(await mouse.locator("#shortcutGrid .shortcut-entry").count(), 0);
  await mouse.keyboard.press("Escape");
  await mouse.keyboard.press("Control+b");
  await mouse.fill(".switcher input", "zzzznosuchboard");
  await mouse.keyboard.press("Enter");
  assert(await mouse.isVisible(".switcher"));
  await mouse.keyboard.press("Escape");
  await mouse.click("#boardFind");
  assert(await mouse.locator("#paletteInput").evaluate(el => el === document.activeElement));
  await mouse.keyboard.press("Escape");
  if (!await mouse.isVisible("#searchInput")) await mouse.click("#sidebarToggle");
  await mouse.route("**/api/search?*", route => route.fulfill({ status: 503, json: { error: "offline" } }), { times: 1 });
  await mouse.fill("#searchInput", "unmatched-quantatest");
  await mouse.locator("#boardList").getByRole("button", { name: "Retry" }).click();
  await mouse.locator("#boardList").getByText(/Nothing matches/).waitFor();
  await mouse.fill("#searchInput", "");
  await desktop(mouse);
  await collaborationControls(mouse);
  await switchDuringStroke(mouse);
  await arrangeAndPaste(await board(base, { width: 1280, height: 800 }));
  const touch = await board(base, { width: 390, height: 780 }, true);
  for (const width of [320, 360, 390, 768, 1024, 1366, 390]) {
    await touch.setViewportSize({ width, height: 780 });
    const overflow = await touch.locator(".topbar").evaluate(el => el.scrollWidth - el.clientWidth);
    assert(overflow <= 1, "header overflow at " + width + "px: " + overflow);
  }
  await mobile(touch);
  await touch.keyboard.press("Escape");
  await tabletDocks(touch);
  await touchSlides(touch);
  await workshop(base);
  await studyAndExport(base);
  await exampleBoards(base);
  assert.deepEqual(errors, []);
  console.log("PASS desktop and touch board interactions in Chromium");
} finally {
  await browser?.close();
  await server?.stop();
  await rm(data, { force: true, recursive: true });
}
