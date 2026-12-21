import { flashcardData } from "./notes-model.js";

export function studyDeckHtml(board) {
  const cards = Object.values(board?.objects ?? {})
    .filter((object) => object.props?.studyCard)
    .sort((a, b) => (a.z ?? 0) - (b.z ?? 0))
    .map(flashcardData)
    .filter(({ question, answer }) => question.trim() && answer.trim());
  if (!cards.length) return null;

  // A raw-text script element ends at an HTML closing tag even in JSON mode.
  const data = JSON.stringify({ title: board.name?.trim() || "Flashcards", cards }).replace(/</g, "\\u003c");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Study deck</title>
<style>
  :root { color-scheme: light dark; --page: #f3f5ef; --paper: #fff; --ink: #182b25; --muted: #456157; --line: #bbc9c1; --accent: #185e4d; --on-accent: #fff; --answer: #edf5f0; }
  @media (prefers-color-scheme: dark) {
    :root { --page: #101a17; --paper: #192824; --ink: #edf4ef; --muted: #bbd0c4; --line: #496458; --accent: #a4e0c5; --on-accent: #11251c; --answer: #20372d; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; background: var(--page); color: var(--ink); font: 1rem/1.5 system-ui, sans-serif; }
  main { width: min(45rem, 100%); margin: auto; padding: clamp(1rem, 5vw, 3rem); overflow-wrap: anywhere; }
  .deck-header, .actions, .navigation { display: flex; flex-wrap: wrap; align-items: center; gap: .65rem; }
  .deck-header, .actions { justify-content: space-between; }
  h1, h2, p { margin: 0; }
  h1, h2 { line-height: 1.25; }
  h1 { font-size: clamp(1.55rem, 5vw, 2.4rem); }
  h2 { font-size: clamp(1.3rem, 4vw, 1.9rem); }
  #count, .shortcuts { color: var(--muted); font-size: .9rem; }
  #count { margin-top: 1.2rem; }
  progress { display: block; width: 100%; height: .6rem; margin: .4rem 0 1rem; accent-color: var(--accent); }
  .card { padding: clamp(1rem, 4vw, 2rem); background: var(--paper); border: 1px solid var(--line); border-radius: 1rem; }
  #question, #answer { white-space: pre-wrap; }
  #answer { margin-top: 1rem; padding: 1rem; background: var(--answer); border-radius: .6rem; }
  .actions { margin-top: 1.1rem; }
  button { min-height: 44px; padding: .5rem .85rem; background: var(--paper); color: var(--ink); border: 1px solid var(--line); border-radius: .55rem; font: inherit; font-weight: 650; cursor: pointer; }
  button:disabled { opacity: .58; cursor: default; }
  #reveal { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
  .shortcuts { margin-top: .9rem; }
  kbd { font: inherit; font-weight: 700; }
</style>
</head>
<body>
<main id="deck" hidden>
  <div class="deck-header">
    <h1 id="title"></h1>
    <button id="shuffle" type="button" aria-keyshortcuts="S">Shuffle</button>
  </div>
  <p id="count" role="status"></p>
  <progress id="progress" aria-label="Deck position"></progress>
  <section class="card" aria-labelledby="question">
    <h2 id="question" tabindex="-1"></h2>
    <div role="status"><p id="answer" hidden></p></div>
    <div class="actions">
      <button id="reveal" type="button" aria-controls="answer" aria-expanded="false" aria-keyshortcuts="R">Show answer</button>
      <div class="navigation" role="group" aria-label="Card navigation">
        <button id="previous" type="button" aria-keyshortcuts="ArrowLeft">Previous</button>
        <button id="next" type="button" aria-keyshortcuts="ArrowRight">Next</button>
      </div>
    </div>
  </section>
  <p class="shortcuts"><kbd>←</kbd> and <kbd>→</kbd> to navigate, <kbd>R</kbd> to reveal, <kbd>S</kbd> to shuffle</p>
</main>
<noscript><p>Enable JavaScript to review this offline study deck.</p></noscript>
<script id="deck-data" type="application/json">${data}</script>
<script>
  (() => {
    const byId = (id) => document.getElementById(id);
    const { title, cards } = JSON.parse(byId("deck-data").textContent);
    const question = byId("question"), answer = byId("answer"), reveal = byId("reveal");
    const previous = byId("previous"), next = byId("next"), shuffle = byId("shuffle");
    let index = 0;
    document.title = title + " · Study deck";
    byId("title").textContent = title;
    byId("progress").max = cards.length;
    shuffle.disabled = cards.length < 2;
    byId("deck").hidden = false;

    function showAnswer(open) {
      answer.hidden = !open;
      answer.textContent = open ? cards[index].answer : "";
      reveal.textContent = open ? "Hide answer" : "Show answer";
      reveal.setAttribute("aria-expanded", String(open));
    }

    function render(focusQuestion) {
      byId("count").textContent = "Card " + (index + 1) + " of " + cards.length;
      byId("progress").value = index + 1;
      question.textContent = cards[index].question;
      showAnswer(false);
      previous.disabled = index === 0;
      next.disabled = index === cards.length - 1;
      if (focusQuestion) question.focus();
    }

    previous.onclick = () => { index--; render(true); };
    next.onclick = () => { index++; render(true); };
    reveal.onclick = () => showAnswer(answer.hidden);
    shuffle.onclick = () => {
      for (let i = cards.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [cards[i], cards[j]] = [cards[j], cards[i]];
      }
      index = 0;
      render(true);
    };

    document.addEventListener("keydown", (event) => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.repeat) return;
      const button = { ArrowLeft: previous, ArrowRight: next, r: reveal, s: shuffle }[event.key];
      if (!button || button.disabled) return;
      event.preventDefault();
      button.click();
    });
    render(false);
  })();
</script>
</body>
</html>`;
}
