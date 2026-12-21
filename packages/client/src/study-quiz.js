import { el, emit } from "./core.js";
import { objectList } from "./doc.js";
import { closeModal, createDialog, openModal } from "./dialog.js";
import { flashcardData } from "./notes-model.js";

const normalize = (text) => text.trim().replace(/\s+/g, " ").toLowerCase();

function shuffled(items) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function readQuestions() {
  const prompts = new Map(), answers = new Map();
  for (const card of objectList()) {
    if (!card.props?.studyCard) continue;
    const { question, answer } = flashcardData(card);
    const questionKey = normalize(question), answerKey = normalize(answer);
    if (!questionKey || !answerKey) continue;
    if (!prompts.has(questionKey)) prompts.set(questionKey, { question, answers: new Map() });
    prompts.get(questionKey).answers.set(answerKey, answer);
    answers.set(answerKey, answer);
  }
  return [...prompts.values()].filter((prompt) => prompt.answers.size < answers.size).map((prompt) => ({
    ...prompt,
    choices: () => shuffled([
      prompt.answers.values().next().value,
      ...shuffled([...answers].filter(([key]) => !prompt.answers.has(key))).slice(0, 3).map(([, text]) => text),
    ]),
  }));
}

const button = (text, onclick, className = "solid-btn") =>
  el("button", { type: "button", class: className, text, onclick });

export function openStudyQuiz() {
  const questions = readQuestions();
  const dialog = createDialog({ title: "Study quiz", className: "study-quiz" });
  const body = el("div", { class: "study-quiz-body" });
  const done = () => button("Done", () => closeModal(dialog), "ghost-btn");
  dialog.append(body);

  if (!questions.length) {
    body.append(
      el("h3", { text: "More flashcards needed" }),
      el("p", { text: "Create at least two flashcards with different questions and answers in this notebook. Use Writing & learning tools → Study flashcards to add them." }),
      button("Paste flashcards", () => { closeModal(dialog); emit("notes:paste-cards"); }),
      done(),
    );
    openModal(dialog, { focus: ".study-quiz-body button" });
    return;
  }

  let queue, index, missed, shortcuts;
  function start(items) {
    queue = shuffled(items);
    index = 0;
    missed = [];
    renderQuestion();
  }

  function renderScore() {
    shortcuts = [];
    const heading = el("h3", { tabindex: "-1", text: "Quiz complete" });
    const actions = el("div", { class: "study-quiz-actions" }, [
      missed.length ? button("Retry missed questions", () => start(missed)) : null,
      button("Start again", () => start(questions), "ghost-btn"),
      done(),
    ]);
    body.replaceChildren(heading, el("p", { text: `${queue.length - missed.length} of ${queue.length} correct.` }), actions);
    heading.focus();
  }

  function renderQuestion() {
    const prompt = queue[index];
    const step = `Question ${index + 1} of ${queue.length}`;
    const question = el("h3", { class: "study-quiz-question", tabindex: "-1", text: prompt.question });
    const feedback = el("p", { class: "study-quiz-feedback", role: "status" });
    const choices = prompt.choices();
    const options = choices.map((answer, position) => {
      const choice = button("", () => select(answer), "study-quiz-choice");
      choice.setAttribute("aria-keyshortcuts", String(position + 1));
      choice.append(el("span", { class: "study-quiz-number", text: position + 1 }), el("span", { text: answer }));
      return choice;
    });

    function select(answer) {
      if (!shortcuts.length) return;
      shortcuts = [];
      const correct = prompt.answers.has(normalize(answer));
      if (!correct) missed.push(prompt);
      for (const [position, choice] of options.entries()) {
        choice.disabled = true;
        const candidate = choices[position];
        if (prompt.answers.has(normalize(candidate))) choice.dataset.result = "correct";
        else if (candidate === answer) choice.dataset.result = "incorrect";
      }
      feedback.dataset.result = correct ? "correct" : "incorrect";
      feedback.textContent = correct ? "Correct." : `Incorrect. Correct answer: ${prompt.answers.values().next().value}`;
      const next = button(index + 1 === queue.length ? "See results" : "Next question", () => {
        index++;
        if (index === queue.length) renderScore();
        else renderQuestion();
      });
      body.append(el("div", { class: "study-quiz-actions" }, next));
      next.focus();
    }

    shortcuts = options;
    body.replaceChildren(
      el("p", { class: "study-quiz-step", text: step }),
      el("progress", { value: index + 1, max: queue.length, "aria-label": step }),
      question,
      el("div", { class: "study-quiz-options" }, options),
      feedback,
    );
    question.focus();
  }

  dialog.addEventListener("keydown", (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.repeat || !/^[1-4]$/.test(event.key)) return;
    const choice = shortcuts[Number(event.key) - 1];
    if (!choice) return;
    event.preventDefault();
    choice.click();
  });

  start(questions);
  openModal(dialog, { focus: ".study-quiz-question" });
}
