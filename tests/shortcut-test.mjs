// Shortcut names follow the computer: Ctrl on Windows and Linux, ⌘ on a Mac.
import assert from "node:assert/strict";
import { shortcut } from "../packages/client/src/core.js";

const names = {
  "Ctrl K": "⌘K",
  "Ctrl ,": "⌘,",
  "Ctrl ⇧ N": "⇧⌘N",
  "New board (Ctrl+Shift+N)": "New board (⇧⌘N)",
  "Ctrl+Z / Ctrl+Shift+Z": "⌘Z / ⇧⌘Z",
  "Ctrl+Enter": "⌘↵",
  "Ctrl ↵": "⌘↵",
  "Ctrl (while dragging)": "⌘ (while dragging)",
  "Switch board · tap B again to cycle, release Ctrl to open": "Switch board · tap B again to cycle, release ⌘ to open",
  "Fit board (Shift+1)": "Fit board (Shift+1)",
};
for (const [text, onMac] of Object.entries(names)) {
  assert.equal(shortcut(text, true), onMac);
  assert.equal(shortcut(text, false), text);
}
console.log("shortcut names ok");
