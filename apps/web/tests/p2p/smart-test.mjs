// Select it and it works, in the built static site: the Solve and Plot buttons on typed
// formulas, on handwriting (the reader is stubbed here), and on a doubtful reading.
import assert from "node:assert/strict";
import { launchBrowser, startStaticServer } from "./harness.mjs";
import { lassoAround, until, write } from "../../../../tests/handwriting-helper.mjs";

const browser = await launchBrowser();
const site = await startStaticServer();
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.stack));
  page.setDefaultTimeout(12000);
  await page.goto(site.origin + "/app/");
  await until(page, async () => (await import("./src/doc.js")).state.board);
  await page.evaluate(async () => {
    const doc = await import("./src/doc.js");
    await doc.openBoard((await doc.createBoard("Maths")).id);
  });

  const cards = (type) => page.evaluate(async (kind) => (await import("./src/doc.js")).objectList().filter((o) => o.type === kind).map((o) => ({ id: o.id, text: o.text, props: o.props })), type);
  const addCard = (type, text, x = 100, y = 100) => page.evaluate(async ([kind, body, left, top]) => {
    const doc = await import("./src/doc.js");
    const objects = await import("./src/objects.js");
    const card = doc.addObject({ type: kind, x: left, y: top, w: 320, h: 140, text: body });
    objects.select([card.id]);
    return card.id;
  }, [type, text, x, y]);
  const toolbarButton = (name) => page.locator("#objectToolbar button.tb-smart", { hasText: name });

  // A typed equation: Solve puts a live, worked answer beside it.
  const equation = await addCard("text", "x^2 - 5x + 6 = 0");
  await toolbarButton("Solve").waitFor();
  await toolbarButton("Plot").waitFor();
  await toolbarButton("Solve").click();
  await until(page, async () => (await import("./src/doc.js")).objectList().some((o) => o.type === "math"));
  let [solved] = await cards("math");
  assert.match(solved.text, /x1 = \(-b - sqrt\(D\)\)\/\(2a\)/);
  assert.equal(solved.props.smart.from, "solve");
  assert.match(await page.locator("#toast").textContent(), /x1 = 2, x2 = 3/);
  // The answer card computes: 2 and 3 are on screen.
  const shown = await page.locator(`[data-id="${solved.id}"] .math-view`).textContent();
  assert.ok(shown.includes("2") && shown.includes("3"), shown);

  // Asking again for the same selection refreshes that card instead of piling up copies.
  await page.evaluate(async (id) => (await import("./src/objects.js")).select([id]), equation);
  await toolbarButton("Solve").click();
  await page.waitForTimeout(300);
  assert.equal((await cards("math")).length, 1);

  // Plot the same thing: where the two sides meet are the solutions.
  await page.evaluate(async (id) => (await import("./src/objects.js")).select([id]), equation);
  await toolbarButton("Plot").click();
  await until(page, async () => (await import("./src/doc.js")).objectList().some((o) => o.type === "plot"));
  const [plot] = await cards("plot");
  assert.match(plot.text, /f\(x\) = x\^2 - 5x \+ 6/);
  assert.match(plot.text, /\(2, 0\)/);
  assert.ok((await page.locator(`[data-id="${plot.id}"] .plot-curve`).count()) >= 1);

  // A circle is a curve in x and y, drawn as one.
  await addCard("note", "x^2 + y^2 = 9", 100, 500);
  await toolbarButton("Plot").click();
  await until(page, async () => (await import("./src/doc.js")).objectList().filter((o) => o.type === "plot").length === 2);
  const circle = (await cards("plot")).find((p) => p.text.includes("y^2"));
  assert.match(circle.text, /x: -5\.\.5/);
  await page.waitForSelector(`[data-id="${circle.id}"] path.plot-curve[d^="M"]`);

  // Prose is not offered a graph.
  await addCard("note", "Buy milk and eggs tomorrow", 600, 500);
  assert.equal(await toolbarButton("Solve").count(), 0);

  // Real handwriting: written with the pen, circled with the lasso, and read by the quick reader that
  // ships with the site. What it read is always shown first; the large reader is offered, not fetched.
  // Out of the way first: the lasso takes a card it covers, and these would be read along with the ink.
  await page.evaluate(async () => {
    const doc = await import("./src/doc.js");
    for (const card of doc.objectList()) doc.updateObject(card.id, { x: card.x + 5000 });
  });
  await page.mouse.click(1000, 700);
  await page.keyboard.press("Escape");
  const outside = [];
  page.on("request", (request) => { if (/huggingface|transformers\.min/.test(request.url())) outside.push(request.url()); });
  const mathBefore = (await cards("math")).length;
  await lassoAround(page, await write(page, "2x+3=11", 330, 560, 56));
  await page.locator("#lassoBar button.tb-smart", { hasText: "Solve" }).click();
  const offer = page.locator("dialog.smart-confirm");
  await offer.waitFor({ timeout: 60000 });
  assert.equal((await offer.locator("textarea").inputValue()).replaceAll(" ", ""), "2x+3=11");
  await offer.getByRole("button", { name: /accurate reader \(256 MB, once\)/ }).waitFor();
  await offer.getByRole("button", { name: "Cancel" }).click();
  await page.waitForTimeout(300);
  assert.equal((await cards("math")).length, mathBefore);
  assert.deepEqual(outside, []);
  for (const kind of ["quick", "accurate"]) assert.equal(await page.evaluate(async (name) => (await import("./src/math-reader.js")).readerAvailable(name), kind), true, `the build has the ${kind} reader's runtime`);
  // It was kept: with no connection the same browser still reads.
  await page.context().setOffline(true);
  await page.evaluate(async () => (await import("./src/smart.js")).forgetReadings());
  await page.locator("#lassoBar button.tb-smart", { hasText: "Solve" }).click();
  await offer.waitFor({ timeout: 60000 });
  await page.context().setOffline(false);
  await offer.getByRole("button", { name: "Cancel" }).click();
  // A stacked fraction stays one expression: x over 2, a bar, = 4.
  const lines = await page.evaluate(async () => {
    const { mathLines } = await import("./src/math-reader.js");
    const stroke = (...points) => ({ tool: "pen", size: 3, points: points.map(([x, y]) => [x, y, 0.5]) });
    const fraction = [stroke([760, 380], [790, 424]), stroke([790, 380], [760, 424]), stroke([740, 448], [850, 449]), stroke([770, 470], [800, 470], [770, 510], [800, 510]), stroke([885, 440], [915, 440]), stroke([885, 460], [915, 460])];
    const next = [stroke([740, 700], [770, 744]), stroke([770, 700], [740, 744])];
    return mathLines([...fraction, ...next]).map((line) => line.strokes.length);
  });
  assert.deepEqual(lines, [6, 2]);
  await page.evaluate(async () => { const doc = await import("./src/doc.js"); doc.removeStrokes(Object.keys(doc.state.board.strokes)); (await import("./src/ink.js")).clearInkSelection(); });

  // Handwriting: lasso it, and the reader's lines are worked out by the same engine.
  await page.evaluate(async () => {
    const smart = await import("./src/smart.js");
    window.__reads = 0;
    smart.connectAssistant({ ready: () => true, read: async () => { window.__reads += 1; return { lines: ["2x + 3 = 11"], unsure: false }; } });
    const doc = await import("./src/doc.js");
    const ink = await import("./src/ink.js");
    const objects = await import("./src/objects.js");
    objects.select([]);
    const stroke = (id, points) => ({ id, tool: "pen", color: "#1f2328", size: 3, style: "ballpoint", points: points.map(([x, y]) => [x, y, 0.5]) });
    doc.addStrokes([stroke("w1", [[700, 120], [740, 160], [780, 120]]), stroke("w2", [[800, 120], [840, 160]])]);
    ink.selectInk(["w1", "w2"]);
  });
  await page.locator("#lassoBar button.tb-smart", { hasText: "Solve" }).click();
  await until(page, async () => (await import("./src/doc.js")).objectList().filter((o) => o.type === "math").length === 2);
  const handwritten = (await cards("math")).find((card) => card.text.includes("2x + 3 = 11"));
  assert.match(handwritten.text, /x = \(11 - 3\)\/2/);
  assert.equal(await page.evaluate(() => window.__reads), 1);
  assert.match(await page.locator("#toast").textContent(), /Read “2x \+ 3 = 11”\. x = 4/);

  // Plot reads nothing again: the reading is remembered for the same ink.
  await page.evaluate(async () => (await import("./src/ink.js")).selectInk(["w1", "w2"]));
  await page.locator("#lassoBar button.tb-smart", { hasText: "Plot" }).click();
  await until(page, async () => (await import("./src/doc.js")).objectList().filter((o) => o.type === "plot").length === 3);
  assert.equal(await page.evaluate(() => window.__reads), 1);

  // A doubtful reading is shown first. The other reader can be asked, and the person's fix is what gets solved.
  await page.evaluate(async () => {
    const smart = await import("./src/smart.js");
    smart.connectAssistant({ ready: () => true, read: async () => ({ lines: ["x + 1 = 9"], unsure: true, alternative: { label: "The other reader", run: async () => ({ lines: ["x + 1 = 7"], unsure: true, note: "The 7 could be a 1." }) } }) });
    const doc = await import("./src/doc.js");
    const ink = await import("./src/ink.js");
    doc.addStrokes([{ id: "w3", tool: "pen", color: "#1f2328", size: 3, style: "ballpoint", points: [[700, 300, 0.5], [760, 340, 0.5], [820, 300, 0.5]] }]);
    ink.selectInk(["w3"]);
  });
  await page.locator("#lassoBar button.tb-smart", { hasText: "Solve" }).click();
  const check = page.locator("dialog.smart-confirm");
  await check.waitFor().catch(async (error) => { throw new Error(`${error.message}\ntoast: ${await page.locator("#toast").textContent()}\npage errors: ${errors.join("\n")}`); });
  assert.equal(await check.locator("textarea").inputValue(), "x + 1 = 9");
  await check.getByRole("button", { name: "The other reader" }).click();
  await until(page, () => /The 7 could be a 1/.test(document.querySelector("dialog.smart-confirm")?.textContent ?? ""));
  await check.locator("textarea").fill("x + 1 = 3");
  await check.getByRole("button", { name: "Use this" }).click();
  await until(page, async () => (await import("./src/doc.js")).objectList().some((o) => o.type === "math" && o.text.includes("x + 1 = 3")));
  assert.match(await page.locator("#toast").textContent(), /x = 2/);

  // A decimal point that was written and not read is asked about: 4.5 must not quietly become 45.
  const dots = await page.evaluate(async () => {
    const { lostDots, connectAssistant } = await import("./src/smart.js");
    const { readerStrokes } = await import("./src/math-reader.js");
    const line = (id, x) => ({ id, tool: "pen", color: "#1f2328", size: 3, style: "ballpoint", points: [[x, 420, 0.5], [x + 20, 470, 0.5]] });
    const dot = { id: "d1", tool: "pen", color: "#1f2328", size: 3, style: "ballpoint", points: [[735, 470, 0.5]] };
    const strokes = [line("d0", 700), dot, line("d2", 745), line("d3", 790)];
    connectAssistant({ ready: () => true, read: async () => ({ lines: ["45x = 9"], unsure: false }) });
    (await import("./src/doc.js")).addStrokes(strokes);
    (await import("./src/ink.js")).selectInk(strokes.map((s) => s.id));
    return {
      lost: ["45x = 9", "4.5x = 9", "4 \\cdot 5x = 9", "45\\pi = 9"].map((l) => lostDots(strokes, [l])),
      none: lostDots([strokes[0], strokes[2]], ["45x = 9"]),
      drawn: readerStrokes(strokes)[1].points.length, // one point would be painted as nothing
    };
  });
  assert.deepEqual(dots, { lost: [1, 0, 0, 1], none: 0, drawn: 2 });
  await page.locator("#lassoBar button.tb-smart", { hasText: "Solve" }).click();
  await check.waitFor();
  assert.match(await check.textContent(), /decimal point/);
  await check.locator("textarea").fill("4.5x = 9");
  await check.getByRole("button", { name: "Use this" }).click();
  await page.waitForFunction(() => /x = 2/.test(document.querySelector("#toast")?.textContent ?? ""));
  await page.evaluate(async () => {
    (await import("./src/smart.js")).connectAssistant({ ready: () => true, read: async () => ({ lines: ["x + 1 = 7"], unsure: true, note: "" }) });
  });

  // Cancelling the check changes nothing.
  const before = (await cards("math")).length;
  await page.evaluate(async () => {
    const doc = await import("./src/doc.js");
    const ink = await import("./src/ink.js");
    doc.addStrokes([{ id: "w4", tool: "pen", color: "#1f2328", size: 3, style: "ballpoint", points: [[900, 300, 0.5], [960, 340, 0.5]] }]);
    ink.selectInk(["w4"]);
  });
  await page.locator("#lassoBar button.tb-smart", { hasText: "Solve" }).click();
  await check.waitFor();
  await check.getByRole("button", { name: "Cancel" }).click();
  await page.waitForTimeout(300);
  assert.equal((await cards("math")).length, before);

  // A card somebody wrote on is paper: its own formula is not solved along with the writing.
  const asked2 = await page.evaluate(async () => {
    const doc = await import("./src/doc.js");
    const ink = await import("./src/ink.js");
    const { gather } = await import("./src/smart.js");
    const card = (id, x) => doc.addObject({ id, type: "note", x, y: 3000, w: 300, h: 200, text: "x^2 + y^2 = 9" }).id;
    const [paper, beside] = [card("paper", 3000), card("beside", 3400)];
    doc.addStrokes([{ id: "w5", tool: "pen", color: "#1f2328", size: 3, style: "ballpoint", points: [[3100, 3100, 0.5], [3160, 3140, 0.5]] }]);
    const typed = (ids) => { ink.selectInk(["w5"], ids); return gather().typed; };
    return [typed([paper]), typed([beside])];
  });
  assert.deepEqual(asked2, [[], ["x^2 + y^2 = 9"]]);

  // On a phone the answer comes into sight, clear of the bars.
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  await phone.goto(site.origin + "/app/");
  await until(phone, async () => (await import("./src/doc.js")).state.board);
  await phone.evaluate(async () => {
    const doc = await import("./src/doc.js");
    await doc.openBoard((await doc.createBoard("Phone")).id);
    const card = doc.addObject({ type: "note", x: 40, y: 90, w: 220, h: 110, text: "x^2 - 5x + 6 = 0" });
    (await import("./src/objects.js")).select([card.id]);
  });
  await phone.locator("#objectToolbar button.tb-smart", { hasText: "Solve" }).tap();
  await phone.locator(".obj-math").waitFor();
  await phone.waitForTimeout(600);
  const [answer, history, tray] = [await phone.locator(".obj-math").boundingBox(), await phone.locator(".history-bar").boundingBox(), await phone.locator("#objectToolbar").boundingBox()];
  assert.ok(answer.x >= 0 && answer.x + answer.width <= 390 && answer.y >= 60, JSON.stringify(answer));
  assert.ok(answer.y + answer.height <= Math.min(history.y, tray.y) + 1, JSON.stringify([answer, history, tray]));
  await phone.close();

  assert.deepEqual(errors, []);
  console.log("PASS select-to-solve and select-to-plot on typed cards and handwriting, with the reading checked first");
} finally {
  await browser.close();
  await site.close();
}
