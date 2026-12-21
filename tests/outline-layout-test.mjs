import assert from "node:assert/strict";
import { test } from "node:test";
import { outlineLayout } from "../packages/client/src/outline-layout.js";

test("lays out an outline forest with centered parents and no overlapping cards", () => {
  const cards = outlineLayout("1. Root\r\n  - First\r\n    + Detail\r\n  * Second\r\n\r\nAnother root");
  assert.deepEqual(cards.map(({ text, parent }) => [text, parent]), [
    ["Root", null], ["First", 0], ["Detail", 1], ["Second", 0], ["Another root", null],
  ]);
  assert.equal(cards[0].y, (cards[1].y + cards[3].y) / 2);
  assert.equal(cards[1].y, cards[2].y);
  assert.equal(cards[0].x, cards[4].x);
  assert.ok(cards[2].x > cards[1].x && cards[1].x > cards[0].x);
  for (const [index, a] of cards.entries()) {
    for (const b of cards.slice(index + 1)) {
      assert.ok(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y);
    }
  }
});

test("supports tabs and ignores blank lines with whitespace", () => {
  const cards = outlineLayout("A\n\tB\n \t \n\t\tC\n\tD");
  assert.deepEqual(cards.map(({ parent }) => parent), [null, 0, 1, 0]);
});

test("rejects orphaned, mixed, uneven and skipped indentation", () => {
  for (const [source, line] of [
    ["  orphan", 1],
    ["A\n \tB", 2],
    ["A\n\tB\n  C", 3],
    ["A\n  B\n   C", 3],
    ["A\n  B\n      C", 3],
    ["A\n\t\tB", 2],
  ]) {
    assert.throws(() => outlineLayout(source), new RegExp(`Inconsistent indentation on line ${line}`));
  }
});

test("rejects empty outlines, empty bullets and outlines over 100 items", () => {
  assert.throws(() => outlineLayout("  \n\t"), /at least one/);
  assert.throws(() => outlineLayout("A\n  - "), /Line 2 needs text/);
  const items = Array.from({ length: 100 }, (_, index) => `Item ${index}`).join("\n");
  assert.equal(outlineLayout(items).length, 100);
  assert.throws(() => outlineLayout(items + "\nOne more"), /at most 100/);
});
