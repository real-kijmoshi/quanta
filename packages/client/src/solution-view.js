// A solved card read the way people study it: what was asked, the answer, and behind one
// tap the steps in plain words, a similar problem to try, and the tutor when one is connected.
import { el } from "./core.js";
import { createDialog, openModal, closeModal } from "./dialog.js";
import { escapeHtml, tex } from "./rich.js";
import { solveText } from "./solve.js";
import { answerTex, checkAnswer, explain, problemTex, similar, solutionOf } from "./solution.js";

let tutor = { ready: () => false, ask: null };
/** smart.js says how to reach an assistant, when there is one. */
export function connectTutor(hooks) {
  tutor = hooks;
}

/** Words with $maths$ in them. */
const words = (text) => String(text).split("$").map((part, i) => (i % 2 ? tex(part) : escapeHtml(part))).join("");
const math = (source, className) => el("div", { class: className, html: tex(source, true) });
const answers = (solution, most = Infinity) => [
  ...solution.answers.slice(0, most).map((answer) => el("span", { class: "sol-value", html: tex(answerTex(answer)) })),
  ...(solution.answers.length > most ? [el("span", { class: "sol-more", text: `+${solution.answers.length - most} more` })] : []),
];

/** Fill a math card's view with its solution. False when the card is not a solved one. */
export function renderSolutionCard(view, text) {
  const solution = solutionOf(text);
  view.classList.toggle("solved", Boolean(solution));
  if (!solution) return false;
  const { label } = explain(solution);
  const button = (name, caption, tab) => el("button", { class: name, type: "button", text: caption, onclick: (event) => { event.stopPropagation(); openSolution(solution, tab); } });
  view.replaceChildren(
    el("div", { class: "sol-label", text: label }),
    ...problemTex(solution.problem).map((line) => math(line, "sol-problem")),
    el("div", { class: "sol-answer" }, answers(solution, 3)),
    el("div", { class: "sol-actions" }, [button("sol-open", "Show steps", "steps"), similar(label) ? button("sol-try", "Try one", "practice") : null]),
  );
  return true;
}

function stepList(steps) {
  return el("ol", { class: "sol-steps" }, steps.map((s) => el("li", {}, [
    el("p", { class: "sol-say", html: words(s.say) }),
    s.tex ? math(s.tex, "sol-math") : null,
    s.why ? el("details", { class: "sol-why" }, [el("summary", { text: "Why?" }), el("p", { html: words(s.why) })]) : null,
  ])));
}

function tutorRow(dialog, solution) {
  if (!tutor.ready()) return null;
  const ask = (caption, prompt) => el("button", { class: "ghost-btn small", type: "button", text: caption, onclick: () => { closeModal(dialog); tutor.ask(prompt, solution.problem); } });
  return el("div", { class: "sol-tutor" }, [
    el("span", { class: "sol-label", text: "Ask the tutor" }),
    ask("Explain it more simply", `Explain how to solve this in very simple words, one step at a time:\n${solution.problem}`),
    ask("Why does this work?", `Explain the idea behind the method used to solve this, with one everyday example:\n${solution.problem}`),
    ask("Check my working", `I am solving this:\n${solution.problem}\nCheck my own working on the board line by line. Tell me where the first mistake is, if there is one. Do not give the answer.`),
  ]);
}

function practicePane(label) {
  const pane = el("div", { class: "sol-practice" });
  const next = () => {
    const practice = similar(label);
    const worked = solutionOf(solveText(practice.problem).lines.join("\n"));
    const hints = worked ? explain(worked).steps.slice(1) : [];
    let shown = 0;
    const input = el("input", { class: "folder-input", type: "text", autocomplete: "off", autocapitalize: "off", spellcheck: "false", "aria-label": "Your answer", placeholder: "Your answer" });
    const said = el("p", { class: "sol-feedback", role: "status" });
    const list = el("div", {});
    const hint = el("button", { class: "ghost-btn", type: "button", text: "Hint", onclick: () => {
      shown += 1;
      list.replaceChildren(stepList(hints.slice(0, shown)));
      hint.textContent = "Next step";
      hint.hidden = shown >= hints.length;
    } });
    hint.hidden = !hints.length;
    const form = el("form", { class: "sol-answer-row" }, [input, el("button", { class: "solid-btn", type: "submit", text: "Check" })]);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const right = checkAnswer(practice, input.value);
      said.dataset.right = String(right);
      said.textContent = right === null ? "I could not read that. Type a number or an expression." : right ? "Correct. Nicely done." : "Not yet. Check your working, or take a hint.";
    });
    pane.replaceChildren(
      el("p", { class: "sol-say", text: practice.ask }),
      ...problemTex(practice.problem).map((line) => math(line, "sol-problem")),
      form, said, list,
      el("div", { class: "sol-actions" }, [hint, el("button", { class: "ghost-btn", type: "button", text: "Another one", onclick: next })]),
    );
  };
  next();
  return pane;
}

export function openSolution(solution, tab = "steps") {
  const { label, steps } = explain(solution);
  const dialog = createDialog({ title: label, className: "narrow sol-sheet" });
  const body = el("div", { class: "sol-body" });
  const stepsPane = () => el("div", {}, [
    ...problemTex(solution.problem).map((line) => math(line, "sol-problem")),
    stepList(steps),
    el("div", { class: "sol-answer" }, answers(solution)),
    tutorRow(dialog, solution),
  ]);
  let practice = null; // kept, so a look back at the steps does not change the question
  const tabs = similar(label) ? [["steps", "Steps"], ["practice", "Try one"]] : [];
  const buttons = tabs.map(([name, caption]) => el("button", { type: "button", text: caption, onclick: () => show(name) }));
  const show = (name) => {
    buttons.forEach((button, i) => button.setAttribute("aria-pressed", String(tabs[i][0] === name)));
    body.replaceChildren(name === "practice" ? (practice ??= practicePane(label)) : stepsPane());
  };
  if (tabs.length) dialog.append(el("div", { class: "sol-tabs" }, buttons));
  dialog.append(body);
  show(tabs.length ? tab : "steps");
  openModal(dialog, { focus: tab === "practice" ? "input" : ".panel-close" });
}
