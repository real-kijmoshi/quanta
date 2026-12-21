import { el, toast } from "./core.js";
import { addObjectBatch, objectList, state } from "./doc.js";
import { closeModal, createDialog, openModal } from "./dialog.js";
import { goToFrame } from "./frames.js";
import { flashcardData } from "./notes-model.js";
import { contentBounds } from "./view.js";

export function pasteCards() {
  const box = createDialog({ title: "Paste flashcards" });
  const boardId = state.board.id;
  const source = el("textarea", { class: "folder-input", rows: 7, maxlength: 120000,
    "aria-label": "Questions and answers", placeholder: "One :: Uno\nTwo :: Dos" });
  const status = el("p", { role: "status", class: "hint" });
  const preview = el("ol", { class: "flashcard-preview" });
  let entries = [];
  function parse() {
    entries = [];
    const seen = new Set(objectList().filter(o => o.props?.studyCard).map(o => {
      const { question, answer } = flashcardData(o);
      return JSON.stringify([question, answer]);
    }));
    let duplicates = 0;
    const invalid = [];
    source.value.split(/\r?\n/).forEach((line, i) => {
      if (!line.trim()) return;
      const parts = line.split(line.includes("\t") ? "\t" : "::").map(part => part.trim());
      const [question, answer] = parts;
      if (parts.length !== 2 || !question || !answer || question.length > 1000 || answer.length > 6000) {
        invalid.push(i + 1);
        return;
      }
      const key = JSON.stringify(parts);
      if (seen.has(key)) { duplicates++; return; }
      seen.add(key);
      entries.push({ question, answer });
    });
    submit.disabled = !entries.length || invalid.length > 0 || entries.length > 100;
    status.textContent = invalid.length ? "Check rows " + invalid.slice(0, 8).join(", ") + ". Each needs one question and one answer."
      : entries.length > 100 ? "Paste up to 100 cards at a time."
      : entries.length + " new · " + duplicates + " duplicates skipped";
    preview.replaceChildren(...entries.slice(0, 5).map(({ question, answer }) =>
      el("li", {}, [el("strong", { text: question }), el("span", { text: answer })])));
  }
  const submit = el("button", { type: "button", text: "Add cards", class: "solid-btn", onclick: () => {
    if (state.board?.id !== boardId) return closeModal(box);
    parse();
    if (submit.disabled) return;
    const origin = contentBounds();
    const x = origin?.x ?? 0, top = origin ? origin.b + 120 : 0;
    let page, first;
    addObjectBatch(add => {
      entries.forEach(({ question, answer }, i) => {
        if (i % 6 === 0) {
          page = add({ type: "frame", x, y: top + Math.floor(i / 6) * 984, w: 740, h: 900,
            text: "Flashcards " + (i + 1) + "–" + Math.min(entries.length, i + 6), props: { page: true, paper: "none" } });
          first ??= page;
        }
        add({ type: "note", x: page.x + 40 + (i % 2) * 340, y: page.y + 60 + Math.floor(i % 6 / 2) * 270,
          w: 320, h: 245, text: `**${question}**\n\n${answer}`, props: { color: "plain", studyCard: { question, answer } } });
      });
    });
    closeModal(box);
    if (!first) return;
    goToFrame(first);
    toast("Added " + entries.length + " flashcards. Choose Start quiz to practice.");
  } });
  box.append(el("p", { text: "Paste two spreadsheet columns, or write one question :: answer per line. Cards go on new pages in groups of six." }), source, status, preview, submit);
  source.addEventListener("input", parse);
  parse();
  openModal(box, { focus: source });
}
