import assert from "node:assert/strict";
import { test } from "node:test";
import { boardMarkdown } from "../client/src/markdown-export.js";

function object(id, type, text, x, y, w = 50, h = 20, props = {}) {
  return [id, { id, type, text, x, y, w, h, props }];
}

test("exports board content in spatial order under the smallest enclosing frame", () => {
  const board = {
    name: "Physics #1",
    objects: Object.fromEntries([
      object("later", "text", "Conclusion", 0, 500),
      object("formula", "math", "E = mc^2", 30, 75),
      object("image", "image", "image label", 30, 90, 50, 20, { src: "data:image/png;base64,abc" }),
      object("inner", "frame", "Relativity", 20, 50, 170, 140),
      object("outer", "frame", "Lesson one", 0, 30, 250, 280),
      object("intro", "note", "# Introduction\n**Read this** [reference](https://example.com/)", 0, 0),
    ]),
    strokes: { points: [1, 2, 3] },
  };
  assert.equal(boardMarkdown(board), [
    "# Physics \\#1", "## Introduction\n**Read this** [reference](https://example.com/)",
    "## Lesson one", "### Relativity", "$$\nE = mc^2\n$$", "Conclusion",
  ].join("\n\n") + "\n");
});

test("keeps literal code inside a sufficiently long fence and neutralizes raw rich text HTML", () => {
  const objects = Object.fromEntries([
    object("note", "note", '<script>alert(1)</script>\n![asset](https://example.com/a.png)\n[unsafe](javascript:alert(1))\n- [x] Done\n```html\n<p>literal</p>', 0, 0),
    object("code", "code", '<p>literal</p>\n```\nprint(1)', 0, 80, 50, 20, { lang: "python" }),
  ]);
  assert.equal(boardMarkdown({ objects }), [
    "# Untitled board",
    "&lt;script>alert(1)&lt;/script>\n!&#91;asset](https://example.com/a.png)\n&#91;unsafe](javascript:alert(1))\n- [x] Done\n\n```html\n<p>literal</p>\n```",
    "````python\n<p>literal</p>\n```\nprint(1)\n````",
  ].join("\n\n") + "\n");
});

test("supports unnamed empty boards and coincident frames", () => {
  assert.equal(boardMarkdown({}), "# Untitled board\n");
  const objects = Object.fromEntries([
    object("a", "frame", "", 0, 0, 100, 100, { page: true, pdfText: "Worksheet text" }),
    object("b", "frame", "Overlay", 0, 0, 100, 100),
    object("note", "note", "Study this", 0, 0),
  ]);
  assert.equal(boardMarkdown({ objects }), "# Untitled board\n\n## Page\n\nWorksheet text\n\nStudy this\n\n## Overlay\n");
});

test("keeps literal math and preserves a shorter fence inside rich code", () => {
  const objects = Object.fromEntries([
    object("math", "math", "a<b", 0, 0),
    object("note", "note", "````text\r\n```\r\nStill code\r\n````", 0, 50),
  ]);
  assert.equal(boardMarkdown({ objects }), "# Untitled board\n\n$$\na\\lt{}b\n$$\n\n````text\n```\nStill code\n````\n");
});
