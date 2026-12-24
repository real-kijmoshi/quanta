// What the solution view says about a solved card: the problem, the answer, the steps in
// plain words, and similar problems to practise on. No model and no network: the same
// parser and engine as the cards, so every number here is calculated, not guessed.
import { evaluate, expressionTex, makeScope, numberTex, parse, parseLine, lineTex } from "./math.js";
import { antiderivative, diff, fraction, num, polyOf, toSource } from "./algebra.js";
import { nice, normalize, solveText, splitStatements } from "./solve.js";

/**
 * The problem behind a card Solve made, or null. A card somebody has since changed
 * no longer matches what solving its title gives, and is shown as the plain card.
 */
export function solutionOf(text) {
  const lines = String(text ?? "").split("\n");
  const titles = [];
  while (lines[titles.length]?.startsWith("# ")) titles.push(lines[titles.length].slice(2));
  if (!titles.length) return null;
  const problem = titles.join("\n");
  const result = solveText(problem);
  return result.ok && result.lines.join("\n") === text && result.answers.length ? { problem, ...result } : null;
}

// ---------------------------------------------------------------- typesetting

const scopeless = makeScope();

export function valueTex(v) {
  const ratio = Number.isInteger(v) ? null : fraction(v);
  if (ratio && ratio[1] > 1) return `${ratio[0] < 0 ? "-" : ""}\\frac{${Math.abs(ratio[0])}}{${ratio[1]}}`;
  return numberTex(Number(v.toPrecision(7)));
}

const sourceTex = (source) => expressionTex(parse(source));

/** `x = 4`, `f'(x) = 2x`, `x < 3` or a sentence, typeset where it can be. */
export function answerTex(answer) {
  const zero = /^zero (.+)$/.exec(answer);
  if (zero) return `\\text{zero } ${answerTex(zero[1])}`;
  const parts = String(answer).split(/\s*(=|≤|≥|<|>)\s*/);
  const signs = { "≤": "\\le", "≥": "\\ge" };
  try {
    if (parts.length < 2) throw new Error("words");
    return parts.map((part, i) => (i % 2 ? signs[part] ?? part : part ? sourceTex(part.replace(/ \+ C$/, "")) + (/ \+ C$/.test(part) ? " + C" : "") : "")).join(" ").trim();
  } catch {
    return `\\text{${String(answer).replace(/[\\{}$&#^_%~]/g, "")}}`;
  }
}

/** A problem as written, typeset: one line for each statement. */
export function problemTex(problem) {
  return splitStatements(problem).map((statement) => {
    const text = normalize(statement);
    const integral = /^∫\s*(?:_\s*(\([^)]*\)|[^\s^]+)\s*\^\s*(\([^)]*\)|[^\s]+))?\s*(.+?)\s*d([a-zA-Z])$/.exec(text);
    try {
      if (integral) {
        const [, from, to, body, v] = integral;
        return `\\int${from ? `_{${sourceTex(from)}}^{${sourceTex(to)}}` : ""} ${sourceTex(body)}\\,d${v}`;
      }
      const derivative = /^∂([a-zA-Z])\s*(.+)$/.exec(text);
      if (derivative) return `\\frac{d}{d${derivative[1]}}\\left(${sourceTex(derivative[2])}\\right)`;
      return /[=<>≤≥]/.test(text) ? answerTex(text) : sourceTex(text);
    } catch {
      return `\\text{${statement.replace(/[\\{}$&#^_%~]/g, "")}}`;
    }
  });
}

const signed = (v) => (v < 0 ? `- ${valueTex(-v)}` : `+ ${valueTex(v)}`);
const times = (c, v) => (c === 1 ? v : c === -1 ? `-${v}` : `${valueTex(c)}${v}`);
const bracketed = (v) => (v < 0 ? `\\left(${valueTex(v)}\\right)` : valueTex(v));

/** `b x + c`, written the way a person would. */
function linearTex(b, c, v) {
  if (!b) return valueTex(c);
  return c ? `${times(b, v)} ${signed(c)}` : times(b, v);
}

const bare = (tex) => tex.replace(/\s|\\,|\\cdot|[{}]/g, "");
const same = (a, b) => bare(a) === bare(b);

// ---------------------------------------------------------------------- steps

const step = (say, tex = "", why = "") => ({ say, tex, why });

function equationSteps(problem) {
  const [left, right] = normalize(problem).split("=");
  const [lhs, rhs] = [parse(left), parse(right)];
  const names = [...new Set((`${left} ${right}`.match(/(?<![A-Za-z])[a-df-hj-zA-Z](?![A-Za-z(])/g) ?? []))];
  const v = names.length === 1 ? names[0] : null;
  if (!v) return null;
  const L = polyOf(lhs, v, scopeless);
  const R = polyOf(rhs, v, scopeless);
  if (!L || !R) return null;
  const at = (p, i) => p[i] ?? 0;
  const degree = Math.max(...[2, 1, 0].filter((i) => Math.abs(at(L, i) - at(R, i)) > 1e-12), -1);
  const written = `${expressionTex(lhs)} = ${expressionTex(rhs)}`;
  const steps = [step("Start with the equation", written)];
  if (Math.max(L.length, R.length) > 3) return null;

  if (degree === 1 && !at(L, 2) && !at(R, 2)) {
    let [b0, c0, b1, c1] = [at(L, 1), at(L, 0), at(R, 1), at(R, 0)];
    const tidy = `${linearTex(b0, c0, v)} = ${linearTex(b1, c1, v)}`;
    if (!same(tidy, written)) steps.push(step("Work out each side", tidy, "Add up the numbers and collect the matching terms. Each side stays equal to what it was."));
    if (!b0) {
      [b0, c0, b1, c1] = [b1, c1, b0, c0];
      steps.push(step(`Swap the sides so ${v} is on the left`, `${linearTex(b0, c0, v)} = ${linearTex(b1, c1, v)}`, "If two things are equal, it does not matter which one you write first."));
    }
    if (b1) {
      steps.push(step(`Move the ${v} terms to one side`, `${linearTex(b0 - b1, c0, v)} = ${valueTex(c1)}`, `${b1 > 0 ? "Subtract" : "Add"} $${times(Math.abs(b1), v)}$ on both sides. Doing the same to both sides keeps the equation true.`));
    }
    const a = b0 - b1;
    if (c0) steps.push(step(c0 > 0 ? `Subtract ${nice(c0)} from both sides` : `Add ${nice(-c0)} to both sides`, `${times(a, v)} = ${valueTex(c1 - c0)}`, "This leaves the term with the unknown on its own."));
    if (a !== 1) steps.push(step(`Divide both sides by ${nice(a)}`, `${v} = \\frac{${valueTex(c1 - c0)}}{${valueTex(a)}} = ${valueTex((c1 - c0) / a)}`, `$${v}$ is multiplied by $${valueTex(a)}$, and dividing undoes that.`));
    const x = (c1 - c0) / a;
    const inner = makeScope();
    inner.vars[v] = x;
    const value = evaluate(lhs, inner);
    steps.push(step("Check it", `${v} = ${valueTex(x)} \\;\\Rightarrow\\; ${valueTex(value)} = ${valueTex(evaluate(rhs, inner))}`, "Put the answer back into the first equation. Both sides should match."));
    return { label: "Linear equation", steps };
  }

  if (degree === 2) {
    const [a, b, c] = [2, 1, 0].map((i) => at(L, i) - at(R, i));
    const standard = `${times(a, `${v}^2`)}${b ? ` ${b < 0 ? "-" : "+"} ${times(Math.abs(b), v)}` : ""}${c ? ` ${signed(c)}` : ""} = 0`;
    if (!same(standard, written)) steps.push(step("Bring everything to one side", standard, "A quadratic is easiest to solve when one side is zero."));
    const D = b * b - 4 * a * c;
    steps.push(step("Read off a, b and c", `a = ${valueTex(a)},\\quad b = ${valueTex(b)},\\quad c = ${valueTex(c)}`));
    steps.push(step("Work out the discriminant", `D = b^2 - 4ac = ${valueTex(D)}`, "Its sign tells how many real answers there are: two if positive, one if zero, none if negative."));
    if (D < -1e-12) steps.push(step("There is no real answer", "D < 0", "No real number has a negative square."));
    else {
      const root = Math.sqrt(Math.max(0, D));
      steps.push(step("Use the quadratic formula", `${v} = \\frac{-b \\pm \\sqrt{D}}{2a} = \\frac{${valueTex(-b)} \\pm \\sqrt{${valueTex(D)}}}{${valueTex(2 * a)}}`));
      const roots = [...new Set([(-b - root) / (2 * a), (-b + root) / (2 * a)])].sort((p, q) => p - q);
      steps.push(step(roots.length > 1 ? "Both answers" : "The answer", roots.map((r, i) => `${v}${roots.length > 1 ? `_${i + 1}` : ""} = ${valueTex(r)}`).join(",\\quad ")));
    }
    return { label: "Quadratic equation", steps };
  }
  return null;
}

const VERBS = { "+": "Add", "-": "Subtract", "*": "Multiply", "/": "Divide", "^": "Work out the power", "%": "Take the remainder" };
const WHY = {
  "*": "Multiplication and division come before addition and subtraction.",
  "/": "Multiplication and division come before addition and subtraction.",
  "^": "Powers come before multiplication and division.",
};

const isNumber = (node) => node.t === "num" || (node.t === "neg" && isNumber(node.a)) || (node.t === "paren" && isNumber(node.a));

/** Work out one operation, deepest and leftmost first. Null when nothing is left. */
function reduce(node) {
  for (const key of ["a", "b"]) {
    if (!node[key]) continue;
    const done = reduce(node[key]);
    if (!done) continue;
    // Brackets round a single positive number have done their work.
    if (node.t === "paren" && done.node.v >= 0) return done;
    return { ...done, node: { ...node, [key]: done.node } };
  }
  for (const [i, arg] of (node.args ?? []).entries()) {
    const done = reduce(arg);
    if (done) return { ...done, node: { ...node, args: node.args.map((a, k) => (k === i ? done.node : a)) } };
  }
  const ready = (node.t === "bin" && isNumber(node.a) && isNumber(node.b)) || (node.t === "call" && node.args.every(isNumber)) || node.t === "fact" || node.t === "degree";
  if (!ready) return null;
  const value = evaluate(node, scopeless);
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const verb = node.t === "bin" ? VERBS[node.op] : node.t === "call" ? `Work out ${node.name}` : "Work out";
  return { node: num(value), verb, part: expressionTex(node), value, why: WHY[node.op] ?? "" };
}

function valueSteps(problem) {
  let tree = parse(normalize(problem));
  const steps = [step("Start with the expression", expressionTex(tree))];
  for (let i = 0; i < 24; i += 1) {
    const done = reduce(tree);
    if (!done) break;
    tree = done.node;
    steps.push(step(`${done.verb}: ${done.part} = ${valueTex(done.value)}`, expressionTex(tree), done.why));
  }
  // The verb line is typeset too.
  for (const s of steps) s.say = s.say.replace(/: (.*)$/, ": $$$1$$");
  return { label: "Calculation", steps };
}

function derivativeSteps(problem) {
  const match = /^∂([a-zA-Z])\s*(.+)$/.exec(normalize(problem));
  if (!match) return null;
  const [, v, source] = match;
  const body = parse(source);
  const terms = [];
  const split = (node, sign) => {
    if (node.t === "bin" && (node.op === "+" || node.op === "-")) {
      split(node.a, sign);
      split(node.b, node.op === "-" ? -sign : sign);
    } else terms.push({ node, sign });
  };
  split(body, 1);
  const steps = [step("Start with the function", `f(${v}) = ${expressionTex(body)}`)];
  if (terms.length > 1) {
    for (const { node, sign } of terms) {
      steps.push(step(`Differentiate the term $${sign < 0 ? "-" : ""}${expressionTex(node)}$`, `\\frac{d}{d${v}} = ${sign < 0 ? "-" : ""}${expressionTex(diff(node, v))}`, "A sum is differentiated one term at a time."));
    }
  }
  steps.push(step("The derivative", `f'(${v}) = ${expressionTex(diff(body, v))}`, `For a power, bring the exponent down and lower it by one: $\\frac{d}{d${v}}${v}^n = n${v}^{n-1}$.`));
  return { label: "Derivative", steps };
}

function integralSteps(problem) {
  const match = /^∫\s*(?:_\s*(\([^)]*\)|[^\s^]+)\s*\^\s*(\([^)]*\)|[^\s]+))?\s*(.+?)\s*d([a-zA-Z])$/.exec(normalize(problem));
  if (!match) return null;
  const [, from, to, source, v] = match;
  const F = antiderivative(parse(source), v, scopeless);
  if (!F) return null;
  const steps = [
    step("Start with the integral", problemTex(problem)[0]),
    step("Find an antiderivative", `F(${v}) = ${expressionTex(F)}`, "An antiderivative is a function whose derivative is the one inside the integral."),
  ];
  if (!from) steps.push(step("Add the constant", `${expressionTex(F)} + C`, "Any constant differentiates to zero, so it could have been there."));
  else {
    const at = (bound) => {
      const inner = makeScope();
      inner.vars[v] = evaluate(parse(bound), scopeless);
      return evaluate(F, inner);
    };
    const [hi, lo] = [at(to), at(from)];
    steps.push(step("Put in the limits", `F\\left(${sourceTex(to)}\\right) - F\\left(${sourceTex(from)}\\right) = ${valueTex(hi)} - ${bracketed(lo)}`, "Top limit minus bottom limit."));
    steps.push(step("Subtract", valueTex(hi - lo)));
  }
  return { label: "Integral", steps };
}

const LABELS = { equation: "Equation", system: "System of equations", inequality: "Inequality", function: "Function", check: "True or false", assign: "Values", expression: "Expression", relation: "Curve" };

/** The lines of the card itself, for what has no worked explanation of its own. */
function cardSteps(solution) {
  const steps = [];
  let say = "";
  for (const raw of solution.lines.slice(splitStatements(solution.problem).length)) {
    if (raw.startsWith("# ")) {
      say = raw.slice(2);
      continue;
    }
    let tex;
    try { tex = lineTex(parseLine(raw)); } catch { continue; }
    steps.push(step(say || (steps.length ? "Then" : "Set it up"), tex));
    say = "";
  }
  if (say) steps.push(step(say));
  return steps;
}

/** { label, steps: [{ say, tex, why }] }. `say` and `why` may hold $inline maths$. */
export function explain(solution) {
  const byKind = { equation: equationSteps, value: valueSteps, derivative: derivativeSteps, integral: integralSteps }[solution.kind];
  let worked = null;
  try { worked = splitStatements(solution.problem).length === 1 ? byKind?.(solution.problem) : null; } catch { /* the card's own lines will do */ }
  return worked ?? { label: LABELS[solution.kind] ?? "Solution", steps: cardSteps(solution) };
}

// ------------------------------------------------------------------- practice

const pick = (random, lo, hi) => lo + Math.floor(random() * (hi - lo + 1));
const nonzero = (random, lo, hi) => pick(random, lo, hi) || 1;
const plus = (v) => (v < 0 ? `- ${-v}` : `+ ${v}`);
const co = (a) => (a === 1 ? "" : a === -1 ? "-" : String(a));

const MAKERS = {
  "Linear equation": (random) => {
    const [a, x, b] = [pick(random, 2, 9), nonzero(random, -9, 9), nonzero(random, -12, 12)];
    return { problem: `${a}x ${plus(b)} = ${a * x + b}`, ask: "What is x?", values: [x] };
  },
  "Quadratic equation": (random) => {
    const [p, q] = [nonzero(random, -6, 6), nonzero(random, -6, 6)];
    const [b, c] = [-(p + q), p * q];
    return { problem: `x^2${b ? ` ${b < 0 ? "-" : "+"} ${co(Math.abs(b))}x` : ""} ${plus(c)} = 0`, ask: p === q ? "What is x?" : "Give both values of x, like 2, -3", values: [...new Set([p, q])] };
  },
  Calculation: (random) => {
    const [a, b, c] = [pick(random, 2, 12), pick(random, 2, 9), pick(random, 2, 9)];
    const problem = random() < 0.5 ? `${a} + ${b} * ${c}` : `(${a} + ${b}) * ${c}`;
    return { problem, ask: "What does this come to?", values: [evaluate(parse(problem), scopeless)] };
  },
  Derivative: (random) => {
    const [a, n, b] = [pick(random, 2, 6), pick(random, 2, 4), pick(random, 2, 9)];
    const body = `${a}x^${n} + ${b}x`;
    return { problem: `d/dx ${body}`, ask: "What is the derivative?", formula: toSource(diff(parse(body), "x")) };
  },
};

/** A new problem of the same kind, or null for kinds with none. */
export function similar(label, random = Math.random) {
  return MAKERS[label]?.(random) ?? null;
}

const close = (a, b) => Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(b));

/** Whether what was typed is the answer: true, false, or null when it could not be read. */
export function checkAnswer(practice, typed) {
  const parts = String(typed).split(/,|;|\bor\b|\band\b/).map((part) => part.replace(/^[^=]*=/, "").trim()).filter(Boolean);
  if (!parts.length) return null;
  try {
    if (practice.formula) {
      if (parts.length !== 1) return false;
      const [theirs, ours] = [parse(normalize(parts[0])), parse(practice.formula)];
      return [-1.7, 0.4, 1.3, 2.9].every((x) => {
        const scope = makeScope();
        scope.vars.x = x;
        return close(evaluate(theirs, scope), evaluate(ours, scope));
      });
    }
    const given = parts.map((part) => evaluate(parse(normalize(part)), scopeless));
    if (given.some((v) => typeof v !== "number")) return null;
    return given.every((v) => practice.values.some((w) => close(v, w))) && practice.values.every((w) => given.some((v) => close(v, w)));
  } catch {
    return null;
  }
}
