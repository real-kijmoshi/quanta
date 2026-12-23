// Select it and it works, in the built static site: the Solve and Plot buttons on typed
// formulas, on handwriting (the reader is stubbed here), and on a doubtful reading.
import assert from "node:assert/strict";
import { launchBrowser, startStaticServer } from "./harness.mjs";

const browser = await launchBrowser();
const site = await startStaticServer();
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.stack));
  page.setDefaultTimeout(12000);
  await page.goto(site.origin + "/app/");
  await page.waitForFunction(async () => (await import("./src/doc.js")).state.board);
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
  await page.waitForFunction(async () => (await import("./src/doc.js")).objectList().some((o) => o.type === "math"));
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
  await page.waitForFunction(async () => (await import("./src/doc.js")).objectList().some((o) => o.type === "plot"));
  const [plot] = await cards("plot");
  assert.match(plot.text, /f\(x\) = x\^2 - 5x \+ 6/);
  assert.match(plot.text, /\(2, 0\)/);
  assert.ok((await page.locator(`[data-id="${plot.id}"] .plot-curve`).count()) >= 1);

  // A circle is a curve in x and y, drawn as one.
  await addCard("note", "x^2 + y^2 = 9", 100, 500);
  await toolbarButton("Plot").click();
  await page.waitForFunction(async () => (await import("./src/doc.js")).objectList().filter((o) => o.type === "plot").length === 2);
  const circle = (await cards("plot")).find((p) => p.text.includes("y^2"));
  assert.match(circle.text, /x: -5\.\.5/);
  await page.waitForSelector(`[data-id="${circle.id}"] path.plot-curve[d^="M"]`);

  // Prose is not offered a graph.
  await addCard("note", "Buy milk and eggs tomorrow", 600, 500);
  assert.equal(await toolbarButton("Solve").count(), 0);

  // This build ships no recognition model: handwriting says so plainly and changes nothing.
  const mathBefore = (await cards("math")).length;
  await page.evaluate(async () => {
    const doc = await import("./src/doc.js");
    const ink = await import("./src/ink.js");
    (await import("./src/objects.js")).select([]);
    doc.addStrokes([{ id: "w0", tool: "pen", color: "#1f2328", size: 3, style: "ballpoint", points: [[700, 600, 0.5], [740, 640, 0.5], [780, 600, 0.5]] }]);
    ink.selectInk(["w0"]);
  });
  await page.locator("#lassoBar button.tb-smart", { hasText: "Solve" }).click();
  await page.waitForFunction(() => /cannot read handwriting yet/.test(document.querySelector("#toast")?.textContent ?? ""), null, { timeout: 15000 });
  assert.equal((await cards("math")).length, mathBefore);
  await page.evaluate(async () => (await import("./src/doc.js")).removeStrokes?.(["w0"]));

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
  await page.waitForFunction(async () => (await import("./src/doc.js")).objectList().filter((o) => o.type === "math").length === 2);
  const handwritten = (await cards("math")).find((card) => card.text.includes("2x + 3 = 11"));
  assert.match(handwritten.text, /x = \(11 - 3\)\/2/);
  assert.equal(await page.evaluate(() => window.__reads), 1);
  assert.match(await page.locator("#toast").textContent(), /Read “2x \+ 3 = 11”\. x = 4/);

  // Plot reads nothing again: the reading is remembered for the same ink.
  await page.evaluate(async () => (await import("./src/ink.js")).selectInk(["w1", "w2"]));
  await page.locator("#lassoBar button.tb-smart", { hasText: "Plot" }).click();
  await page.waitForFunction(async () => (await import("./src/doc.js")).objectList().filter((o) => o.type === "plot").length === 3);
  assert.equal(await page.evaluate(() => window.__reads), 1);

  // A doubtful reading is shown first, and the person's fix is what gets solved.
  await page.evaluate(async () => {
    const smart = await import("./src/smart.js");
    smart.connectAssistant({ ready: () => true, read: async () => ({ lines: ["x + 1 = 7"], unsure: true, note: "The 7 could be a 1." }) });
    const doc = await import("./src/doc.js");
    const ink = await import("./src/ink.js");
    doc.addStrokes([{ id: "w3", tool: "pen", color: "#1f2328", size: 3, style: "ballpoint", points: [[700, 300, 0.5], [760, 340, 0.5], [820, 300, 0.5]] }]);
    ink.selectInk(["w3"]);
  });
  await page.locator("#lassoBar button.tb-smart", { hasText: "Solve" }).click();
  const check = page.locator("dialog.smart-confirm");
  await check.waitFor().catch(async (error) => { throw new Error(`${error.message}\ntoast: ${await page.locator("#toast").textContent()}\npage errors: ${errors.join("\n")}`); });
  assert.match(await check.textContent(), /The 7 could be a 1/);
  await check.locator("textarea").fill("x + 1 = 3");
  await check.getByRole("button", { name: "Use this" }).click();
  await page.waitForFunction(async () => (await import("./src/doc.js")).objectList().some((o) => o.type === "math" && o.text.includes("x + 1 = 3")));
  assert.match(await page.locator("#toast").textContent(), /x = 2/);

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

  assert.deepEqual(errors, []);
  console.log("PASS select-to-solve and select-to-plot on typed cards and handwriting, with the reading checked first");
} finally {
  await browser.close();
  await site.close();
}
