// "Select it and it solves": turns what somebody wrote (typed, or read from
// handwriting by an assistant) into a worked answer for a math card, or into
// the source of a plot card. Everything here is the same parser and engine the
// cards use, so the answer on the board stays live and editable.
//
//   solveText("2x + 3 = 11")       → { lines: ["# 2x + 3 = 11", "x = (11 - 3)/2"], answers: ["x = 4"], ... }
//   plotText("y = a sin(x)")       → { text: "y = a sin(x)\na = 1", ... }
import { evaluate, formatNumber, freeNames, isBuiltinFunction, makeScope, parse, stripComment } from "./math.js";
import { antiderivative, dependsOn, diff, fraction, isConstant, num, polyOf, sub, toSource } from "./algebra.js";

const NAME = String.raw`[\p{L}_][\p{L}\p{N}_']*`;
const FN_DEF = new RegExp(String.raw`^(${NAME})\s*\(\s*(${NAME}(?:\s*,\s*${NAME})*)?\s*\)\s*=(?!=)\s*(.+)$`, "u");
const MATH_CONSTANTS = new Set(["pi", "tau", "e", "phi", "inf"]);
const SUPERSCRIPTS = { "⁰": "0", "¹": "1", "²": "2", "³": "3", "⁴": "4", "⁵": "5", "⁶": "6", "⁷": "7", "⁸": "8", "⁹": "9", "⁻": "-", "⁺": "+" };
const D_DX = "\u2202";

// ------------------------------------------------------------- reading text

/** Handwriting or LaTeX in, plain engine syntax out: `\frac{1}{2}x²` becomes `((1)/(2))x^2`. */
export function normalize(input) {
  let s = String(input ?? "");
  s = s.replace(/\$+/g, " ").replace(/\\[[\]()]/g, " ").replace(/\\(?:left|right|bigl|bigr|big|Big|displaystyle|quad|qquad|mathrm|text|operatorname)\b\s*/g, "").replace(/\\[,;! ]/g, " ");
  s = s.replace(/\\d?frac\s*\{\s*d\s*\}\s*\{\s*d\s*([a-zA-Z])\s*\}/g, `${D_DX}$1 `).replace(/\bd\s*\/\s*d([a-zA-Z])\b/g, `${D_DX}$1 `);
  s = s.replace(/\\(?:cdot|times|ast)\b/g, "*").replace(/\\div\b/g, "/").replace(/\\circ\b|\^\s*\{\s*\\circ\s*\}/g, "°").replace(/\\infty\b/g, "inf").replace(/\\int(?![A-Za-z])/g, "∫");
  for (let i = 0; i < 8; i += 1) {
    const before = s;
    s = s.replace(/\\d?frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, "(($1)/($2))");
    s = s.replace(/\\sqrt\s*\[([^\]{}]*)\]\s*\{([^{}]*)\}/g, "(($2)^(1/($1)))");
    s = s.replace(/\\sqrt\s*\{([^{}]*)\}/g, "sqrt($1)");
    // x^{2} is x^2, unless what follows would run into the exponent.
    s = s.replace(/\^\s*\{\s*(\d+|[a-zA-Z])\s*\}(?![\w.(])/g, "^$1").replace(/\^\s*\{([^{}]*)\}/g, "^($1)");
    s = s.replace(/_\s*\{([^{}]*)\}/g, (_, sub) => (/^\w+$/.test(sub) ? `_${sub}` : `_(${sub})`));
    if (s === before) break;
  }
  s = s.replace(/\\sqrt\s*([\w.]+)/g, "sqrt($1)").replace(/\\([A-Za-z]+)/g, (_, word) => (word === "pi" ? "pi" : word));
  s = s.replace(/[{}]/g, (c) => (c === "{" ? "(" : ")"));
  s = s.replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹]+/g, (run) => `^${[...run].map((c) => SUPERSCRIPTS[c]).join("")}`);
  s = s.replace(/[−–—‒]/g, "-").replace(/[×·⋅∙✕]/g, "*").replace(/÷/g, "/").replace(/π/g, "pi").replace(/∞/g, "inf").replace(/[′’‘]/g, "'").replace(/[“”]/g, '"').replace(/[：]/g, ":");
  s = s.replace(/≠|≈/g, (c) => c).replace(/\s+/g, " ");
  // "Solve for x:" and the like are a request, not math.
  s = s.replace(/^\s*(?:please\s+)?(?:solve|find|evaluate|calculate|compute|simplify|plot|graph|sketch|draw|differentiate|integrate)\b(?!\s*\()\s*(?:for\s+\w\s*)?[:,]?\s*/i, "");
  s = s.replace(/[?.]+\s*$/, "").trim();
  return s;
}

function topLevel(text, pick) {
  const out = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if ("([".includes(c)) depth += 1;
    else if (")]".includes(c)) depth -= 1;
    else if (depth === 0 && pick(c, i)) {
      out.push(text.slice(from, i));
      from = i + 1;
    }
  }
  out.push(text.slice(from));
  return out.map((part) => part.trim()).filter(Boolean);
}

/** One statement per line, `;` or top-level comma: "x + y = 3, x - y = 1". */
export function splitStatements(text) {
  return String(text ?? "")
    .split(/\n|;/)
    .flatMap((line) => topLevel(line, (c) => c === ","))
    .map((line) => line.trim())
    .filter(Boolean);
}

// ------------------------------------------------------------ small helpers

const fmt = (v) => {
  const text = String(Number(v.toPrecision(12)));
  return text.includes("e") ? formatNumber(v).replace(/e(-?\d+)$/, "e$1") : text;
};
/** The same number, as a fraction when its decimals do not end: 2/3, not 0.666666666667. */
const exact = (v) => {
  const text = fmt(v);
  const ratio = text.length > 9 ? fraction(v) : null;
  return ratio && close(ratio[0] / ratio[1], v, 1e-12) ? `${ratio[0]}/${ratio[1]}` : text;
};
const lit = (v) => (v < 0 ? `(${fmt(v)})` : fmt(v));
const close = (a, b, tolerance = 1e-9) => Math.abs(a - b) <= tolerance * Math.max(1, Math.abs(a), Math.abs(b));

/** A value in words people write: 4, 1/2, 1.41421. */
export function nice(v) {
  if (!Number.isFinite(v)) return formatNumber(v);
  if (Number.isInteger(v)) return String(v);
  const ratio = fraction(v);
  if (ratio && ratio[1] > 1) return `${ratio[0]}/${ratio[1]}`;
  return String(Number(v.toPrecision(7)));
}

/** `a - b` written out with signs that read well: 11 - 3, 11 + 3, -3. */
function minusText(p, q, show = fmt) {
  if (q === 0) return show(p);
  if (p === 0) return q < 0 ? show(-q) : `-${show(q)}`;
  return q < 0 ? `${show(p)} + ${show(-q)}` : `${show(p)} - ${show(q)}`;
}
const group = (text) => (/[\s/]/.test(text) ? `(${text})` : text);

function unknownsOf(trees, scope) {
  const names = new Set();
  for (const tree of trees) for (const name of freeNames(tree)) if (!name.endsWith("()")) names.add(name);
  const open = [...names].filter((name) => !(name in scope.vars) && !MATH_CONSTANTS.has(name) && !(isConstant(name)));
  const chosen = open.length ? open : [...names].filter((name) => !(name in scope.vars) && isConstant(name) && !MATH_CONSTANTS.has(name));
  const order = "xyztuvwnmabcdfghijklpqrs";
  return chosen.sort((a, b) => (order.indexOf(a) + 1 || 99) - (order.indexOf(b) + 1 || 99) || a.localeCompare(b));
}

const callable = (tree, scope, v) => {
  const inner = makeScope(scope);
  return (x) => {
    inner.vars[v] = x;
    const value = evaluate(tree, inner);
    return typeof value === "number" ? value : NaN;
  };
};

// ------------------------------------------------------------ numeric roots

function bisect(f, a, b, fa) {
  let lo = a;
  let hi = b;
  let flo = fa;
  for (let i = 0; i < 200; i += 1) {
    const mid = (lo + hi) / 2;
    const fm = f(mid);
    if (fm === 0 || (hi - lo) / 2 < 1e-14 * Math.max(1, Math.abs(mid))) return mid;
    if ((flo < 0) === (fm < 0)) {
      lo = mid;
      flo = fm;
    } else hi = mid;
  }
  return (lo + hi) / 2;
}

/** Where f crosses or touches zero between lo and hi: [{ x, bracket }]. Poles are not roots. */
export function findRoots(f, lo = -10, hi = 10, steps = 2000) {
  const xs = [];
  const ys = [];
  let scale = 0;
  for (let i = 0; i <= steps; i += 1) {
    const x = lo + ((hi - lo) * i) / steps;
    let y;
    try { y = f(x); } catch { y = NaN; }
    xs.push(x);
    ys.push(Number.isFinite(y) ? y : NaN);
    if (Number.isFinite(y)) scale = Math.max(scale, Math.abs(y));
  }
  const roots = [];
  const push = (x, bracket) => {
    if (!roots.some((r) => Math.abs(r.x - x) < 1e-7 * Math.max(1, Math.abs(x)))) roots.push({ x: Math.abs(x) < 1e-12 ? 0 : x, bracket });
  };
  for (let i = 0; i < steps; i += 1) {
    const [y0, y1] = [ys[i], ys[i + 1]];
    if (Number.isNaN(y0) || Number.isNaN(y1)) continue;
    if (y0 === 0) push(xs[i], null);
    else if (y1 !== 0 && (y0 < 0) !== (y1 < 0)) {
      const x = bisect(f, xs[i], xs[i + 1], y0);
      const residue = Math.abs(f(x));
      if (residue <= 1e-7 * Math.max(1, Math.abs(y0), Math.abs(y1)) || residue < 1e-9) push(x, [xs[i], xs[i + 1]]);
    } else if (i > 0 && !Number.isNaN(ys[i - 1])) {
      // A root where the curve only touches zero: |f| has a dip to nothing.
      const [a, b, c] = [Math.abs(ys[i - 1]), Math.abs(y0), Math.abs(y1)];
      if (b < a && b <= c && b < 1e-2 * Math.max(1, scale)) {
        let [l, h] = [xs[i - 1], xs[i + 1]];
        for (let k = 0; k < 120; k += 1) {
          const m1 = l + (h - l) / 3;
          const m2 = h - (h - l) / 3;
          if (Math.abs(f(m1)) < Math.abs(f(m2))) h = m2;
          else l = m1;
        }
        const x = (l + h) / 2;
        if (Math.abs(f(x)) < 1e-9 * Math.max(1, scale)) push(x, null);
      }
    }
  }
  if (Math.abs(ys[steps]) === 0) push(xs[steps], null);
  return roots.sort((p, q) => p.x - q.x);
}

function rootsNear(f) {
  const first = findRoots(f, -10, 10, 2000);
  return first.length ? { roots: first, window: [-10, 10] } : { roots: findRoots(f, -1000, 1000, 4000), window: [-1000, 1000] };
}

// ------------------------------------------------------------ the statements

/** Interpret one statement: what it is, and the trees to work on. */
function analyse(raw, scope) {
  const original = stripComment(String(raw)).code.trim();
  let text = normalize(original);
  if (!text) return { kind: "empty" };
  const out = { original, text };
  if (text.includes("∫")) {
    const match = /^∫\s*(?:_\s*(\([^)]*\)|[^\s^]+)\s*\^\s*(\([^)]*\)|[^\s]+))?\s*(.+?)\s*d([a-zA-Z])$/.exec(text);
    if (!match) throw new Error("Could not read that integral");
    const bound = (value) => (value.startsWith("(") && value.endsWith(")") ? value.slice(1, -1) : value);
    return { ...out, kind: "integral", variable: match[4], body: parse(match[3]), from: match[1] ? parse(bound(match[1])) : null, to: match[2] ? parse(bound(match[2])) : null };
  }
  if (text.includes(D_DX)) {
    const match = new RegExp(`^${D_DX}([a-zA-Z])\\s*(.+)$`).exec(text);
    if (!match) throw new Error("Could not read that derivative");
    return { ...out, kind: "derivative", variable: match[1], body: parse(match[2]) };
  }
  const relation = /(<=|>=|≤|≥|<|>)/.exec(text);
  if (relation) {
    const [left, right] = text.split(relation[1]);
    if (!left?.trim() || !right?.trim() || /[<>≤≥]/.test(right)) throw new Error("Could not read that inequality");
    const op = { "<=": "≤", ">=": "≥" }[relation[1]] ?? relation[1];
    return { ...out, kind: "inequality", op, lhs: parse(left), rhs: parse(right) };
  }
  text = text.replace(/==/g, "=");
  const def = FN_DEF.exec(text);
  // `sin(x) = 0.5` is an equation, and so is `f(x) = 0` once f is defined.
  if (def && !isBuiltinFunction(def[1]) && !(def[1] in scope.fns)) {
    const params = (def[2] ?? "").split(",").map((p) => p.trim()).filter(Boolean);
    return { ...out, kind: "def", name: def[1], params, body: parse(def[3]), source: text };
  }
  const sides = topLevel(text, (c) => c === "=");
  if (sides.length > 2) throw new Error("More than one = sign in a line");
  if (sides.length === 2) {
    const lhs = parse(sides[0]);
    const rhs = parse(sides[1]);
    const names = unknownsOf([lhs, rhs], scope);
    // `a = 3` gives a name a value. `y = x^2` is a curve. `x^2 = 4` is an equation.
    if (lhs.t === "var" && !dependsOn(rhs, lhs.name)) {
      const others = unknownsOf([rhs], scope);
      if (!others.length) return { ...out, kind: "assign", name: lhs.name, rhs };
      return { ...out, kind: "curve", name: lhs.name, rhs, lhs, names, source: text };
    }
    return { ...out, kind: "equation", lhs, rhs, names, source: text };
  }
  const tree = parse(text);
  return { ...out, kind: "value", tree, names: unknownsOf([tree], scope), source: text };
}

const title = (text) => `# ${text.replace(/\s+/g, " ").replace(new RegExp(`${D_DX}([a-zA-Z])\\s*`, "g"), "d/d$1 ")}`;

function prettyText(info) {
  try {
    if (info.kind === "equation") return `${toSource(info.lhs)} = ${toSource(info.rhs)}`;
    if (info.kind === "inequality") return `${toSource(info.lhs)} ${info.op} ${toSource(info.rhs)}`;
    if (info.kind === "value") return toSource(info.tree);
  } catch { /* the text as written is still right */ }
  return info.text;
}

function define(scope, info, lines) {
  if (info.kind === "assign") {
    scope.vars[info.name] = evaluate(info.rhs, scope);
    lines.push(`${info.name} = ${toSource(info.rhs)}`);
  } else if (info.kind === "def") {
    scope.fns[info.name] = { params: info.params, body: info.body };
    lines.push(info.source);
  }
}

// ---------------------------------------------------------------- equations

function rootAnswers(name, values) {
  return values.map((value, index) => `${values.length > 1 ? `${name}${index + 1}` : name} = ${nice(value)}`);
}

/** Lines that solve lhs = rhs for one unknown, and the roots they find. */
function solveOne(lhs, rhs, v, scope, lines, state) {
  const left = polyOf(lhs, v, scope);
  const right = polyOf(rhs, v, scope);
  const poly = left && right ? left.map((c, i) => c - (right[i] ?? 0)).concat(right.slice(left.length).map((c) => -c)) : null;
  const trimmed = poly ? (() => { const p = [...poly]; while (p.length > 1 && Math.abs(p.at(-1)) < 1e-12) p.pop(); return p; })() : null;
  const degree = trimmed ? trimmed.length - 1 : -1;

  if (degree === 0) {
    lines.push(Math.abs(trimmed[0]) < 1e-12 ? `# true for every ${v}` : `# no ${v} makes this true`);
    state.answers.push(Math.abs(trimmed[0]) < 1e-12 ? `every ${v}` : "no solution");
    return [];
  }
  if (degree === 1) {
    const [c0, b0] = [left[0] ?? 0, left[1] ?? 0];
    const [c1, b1] = [right[0] ?? 0, right[1] ?? 0];
    // The side with more of the unknown goes first, so 2 + 2 = x is x = 4 and not x = -4/-1.
    const flip = b0 < b1;
    const top = flip ? minusText(c0, c1, exact) : minusText(c1, c0, exact);
    const bottom = flip ? minusText(b1, b0, nice) : minusText(b0, b1, nice);
    const value = (c1 - c0) / (b0 - b1);
    lines.push(`${v} = ${bottom === "1" ? top : `${group(top)}/${group(bottom)}`}`);
    state.answers.push(`${v} = ${nice(value)}`);
    return [value];
  }
  if (degree === 2) {
    const [c, b, a] = trimmed;
    const names = ["a", "b", "c"].some((n) => n in scope.vars) ? ["A", "B", "C"] : ["a", "b", "c"];
    const [na, nb, nc] = names;
    lines.push(`${na} = ${fmt(a)}`, `${nb} = ${fmt(b)}`, `${nc} = ${fmt(c)}`, `D = ${nb}^2 - 4${na} ${nc}`);
    const D = b * b - 4 * a * c;
    if (D < -1e-12) {
      lines.push("# D is negative, so there is no real solution");
      const [re, im] = [-b / (2 * a), Math.sqrt(-D) / (2 * Math.abs(a))];
      state.answers.push(`no real ${v} (complex: ${nice(re)} ± ${nice(im)}i)`);
      return [];
    }
    if (Math.abs(D) <= 1e-12) {
      lines.push(`${v} = -${nb}/(2${na})`);
      state.answers.push(`${v} = ${nice(-b / (2 * a))}`);
      return [-b / (2 * a)];
    }
    const [lowSign, highSign] = a > 0 ? ["-", "+"] : ["+", "-"];
    lines.push(`${v}1 = (-${nb} ${lowSign} sqrt(D))/(2${na})`, `${v}2 = (-${nb} ${highSign} sqrt(D))/(2${na})`);
    const values = [(-b - Math.sign(a) * Math.sqrt(D)) / (2 * a), (-b + Math.sign(a) * Math.sqrt(D)) / (2 * a)];
    state.answers.push(...rootAnswers(v, values));
    return values;
  }
  // Anything else: find the crossings numerically and let `solve` repeat them on the card.
  const fTree = rhs.t === "num" && rhs.v === 0 ? lhs : sub(lhs, rhs);
  const f = callable(fTree, scope, v);
  const { roots, window } = rootsNear(f);
  lines.push(`f(${v}) = ${toSource(fTree)}`);
  if (!roots.length) {
    lines.push(`# no solution found between ${window[0]} and ${window[1]}`);
    state.answers.push("no solution found");
    return [];
  }
  const shown = roots.slice(0, 8);
  shown.forEach((root, index) => {
    const name = shown.length > 1 ? `${v}${index + 1}` : v;
    const bracket = root.bracket && root.bracket.map((n) => Number(n.toPrecision(6)));
    lines.push(`${name} = ${bracket ? `solve(f, ${bracket[0]}, ${bracket[1]})` : `solve(f, ${fmt(Number(root.x.toPrecision(8)))})`}`);
  });
  if (roots.length > shown.length) lines.push(`# the first ${shown.length} of ${roots.length} between ${window[0]} and ${window[1]}`);
  else if (window[0] === -10 && /\b(?:sin|cos|tan)\b/.test(toSource(fTree))) lines.push(`# the solutions between -10 and 10; they repeat`);
  state.answers.push(...rootAnswers(v, shown.map((r) => r.x)));
  return shown.map((r) => r.x);
}

/** Where a tree equals zero: exactly for polynomials up to degree 2, by scanning otherwise. */
function zerosOf(tree, v, scope) {
  const poly = polyOf(tree, v, scope);
  if (poly && poly.length <= 3) return solveOne(tree, num(0), v, scope, [], { answers: [] });
  return rootsNear(callable(tree, scope, v)).roots.map((r) => r.x);
}

function solveInequality(info, scope, lines, state) {
  const names = unknownsOf([info.lhs, info.rhs], scope);
  if (names.length !== 1) throw new Error("Needs exactly one unknown");
  const v = names[0];
  const fTree = sub(info.lhs, info.rhs);
  const f = callable(fTree, scope, v);
  const roots = zerosOf(info.lhs.t === "num" ? info.rhs : fTree, v, scope);
  const sorted = [...roots].sort((a, b) => a - b);
  lines.push(`f(${v}) = ${toSource(fTree)}`);
  sorted.slice(0, 8).forEach((root, i) => lines.push(`${v}${sorted.length > 1 ? i + 1 : ""} = solve(f, ${fmt(Number(root.toPrecision(8)))})`));
  const cuts = [-Infinity, ...sorted, Infinity];
  const wants = (y) => ({ "<": y < 0, "≤": y <= 0, ">": y > 0, "≥": y >= 0 })[info.op];
  const parts = [];
  for (let i = 0; i < cuts.length - 1; i += 1) {
    const [lo, hi] = [cuts[i], cuts[i + 1]];
    const probe = Number.isFinite(lo) && Number.isFinite(hi) ? (lo + hi) / 2 : Number.isFinite(lo) ? lo + 1 : Number.isFinite(hi) ? hi - 1 : 0;
    const y = f(probe);
    if (!Number.isFinite(y) || !wants(y)) continue;
    const orEqual = info.op === "≤" || info.op === "≥";
    const [open, shut] = orEqual ? ["≤", "≤"] : ["<", "<"];
    if (!Number.isFinite(lo)) parts.push(`${v} ${shut} ${nice(hi)}`);
    else if (!Number.isFinite(hi)) parts.push(`${v} ${orEqual ? "≥" : ">"} ${nice(lo)}`);
    else parts.push(`${nice(lo)} ${open} ${v} ${shut} ${nice(hi)}`);
  }
  // `≥` also holds at the roots themselves, between regions that do not touch.
  if ((info.op === "≤" || info.op === "≥") && !parts.length) sorted.forEach((root) => parts.push(`${v} = ${nice(root)}`));
  const answer = parts.length ? parts.join(" or ") : "no solution";
  lines.push(`# ${answer}`);
  state.answers.push(answer);
  return sorted;
}

// ------------------------------------------------------------------- systems

function solveSystem(equations, names, scope, lines, state) {
  const n = names.length;
  const fs = equations.map((eq) => {
    const tree = sub(eq.lhs, eq.rhs);
    const inner = makeScope(scope);
    return (point) => {
      names.forEach((name, i) => { inner.vars[name] = point[i]; });
      return evaluate(tree, inner);
    };
  });
  const zero = Array(n).fill(0);
  const rhs = fs.map((f) => -f(zero));
  const A = fs.map((f) => names.map((_, j) => f(names.map((__, k) => (k === j ? 1 : 0))) + rhs[fs.indexOf(f)] ));
  // Linear means the same slope at a different point, too.
  const probe = names.map((_, i) => 1.7 + i * 0.9);
  const linear = fs.every((f, r) => close(f(probe), A[r].reduce((s, c, j) => s + c * probe[j], 0) - rhs[r], 1e-7));
  if (!linear) throw new Error("Only systems of straight-line equations are solved here. The assistant can do others.");
  const M = A.map((row, i) => [...row, rhs[i]]);
  for (let col = 0; col < n; col += 1) {
    let pivot = col;
    for (let r = col + 1; r < n; r += 1) if (Math.abs(M[r][col]) > Math.abs(M[pivot][col])) pivot = r;
    if (Math.abs(M[pivot][col]) < 1e-12) {
      lines.push("# these equations do not pin down one answer (no solution, or infinitely many)");
      state.answers.push("no single solution");
      return null;
    }
    [M[col], M[pivot]] = [M[pivot], M[col]];
    for (let r = 0; r < n; r += 1) {
      if (r === col) continue;
      const factor = M[r][col] / M[col][col];
      for (let c = col; c <= n; c += 1) M[r][c] -= factor * M[col][c];
    }
  }
  const values = M.map((row, i) => row[n] / row[i]);
  if (n === 2) {
    const [[a1, b1], [a2, b2]] = A;
    const [c1, c2] = rhs;
    const [u, w] = names;
    lines.push(`D = ${lit(a1)}*${lit(b2)} - ${lit(a2)}*${lit(b1)}`, `${u} = (${lit(c1)}*${lit(b2)} - ${lit(c2)}*${lit(b1)})/D`, `${w} = (${lit(a1)}*${lit(c2)} - ${lit(a2)}*${lit(c1)})/D`);
  } else {
    names.forEach((name, i) => lines.push(`${name} = ${fmt(Number(values[i].toPrecision(12)))}`));
    lines.push("# solved by elimination");
  }
  names.forEach((name, i) => state.answers.push(`${name} = ${nice(values[i])}`));
  return values;
}

// ------------------------------------------------------------------- the card

/**
 * Work out what was written. `mode` is "solve" or "auto". Returns
 * { ok, kind, lines, answers, plot, error? }: `lines` are the lines of a math card.
 */
export function solveText(input, mode = "solve") {
  const statements = splitStatements(input);
  if (!statements.length) return { ok: false, kind: "empty", lines: [], answers: [], error: "There is nothing to solve here." };
  const scope = makeScope();
  const lines = [];
  const state = { answers: [] };
  const work = [];
  let kind = "value";
  let plot = false;

  try {
    // Definitions only matter when something else is asked: then they are set up first.
    const probe = makeScope();
    const kinds = statements.map((raw) => {
      const info = analyse(raw, probe);
      if (info.kind === "assign") probe.vars[info.name] = evaluate(info.rhs, probe);
      if (info.kind === "def") probe.fns[info.name] = { params: info.params, body: info.body };
      return info.kind;
    });
    const asked = kinds.some((k) => !["assign", "def", "empty"].includes(k));
    for (const raw of statements) {
      const info = analyse(raw, scope);
      if (info.kind === "empty") continue;
      if (info.kind === "assign" || (info.kind === "def" && asked)) {
        define(scope, info, lines);
        continue;
      }
      work.push(info);
    }
    if (!work.length) {
      // Only definitions: show what they give.
      const last = statements.length ? analyse(statements.at(-1), scope) : null;
      if (last?.kind === "assign") state.answers.push(`${last.name} = ${nice(scope.vars[last.name])}`);
      return { ok: true, kind: "assign", lines: [title(statements.join("; ")), ...lines], answers: state.answers, plot: false };
    }
    // Several equations with several unknowns are one system.
    const equations = work.filter((w) => w.kind === "equation");
    if (equations.length > 1 && equations.length === work.length) {
      const names = unknownsOf(equations.flatMap((eq) => [eq.lhs, eq.rhs]), scope);
      if (names.length !== equations.length) throw new Error(`${equations.length} equations and ${names.length} unknowns. A system needs as many equations as unknowns.`);
      kind = "system";
      lines.unshift(...equations.map((eq) => title(eq.text)));
      solveSystem(equations, names, scope, lines, state);
      return { ok: true, kind, lines, answers: state.answers, plot: false };
    }
    for (const info of work) {
      lines.push(title(prettyText(info)));
      if (info.kind === "value") {
        kind = "value";
        if (info.names.length) {
          // An expression with an unknown: nothing to compute until it is given a value.
          kind = "expression";
          lines.push(toSource(info.tree));
          lines.push(`# ${info.names.join(", ")} ${info.names.length > 1 ? "have" : "has"} no value yet. Plot it to see how it behaves.`);
          plot = true;
          state.answers.push("needs a value for " + info.names.join(", "));
          continue;
        }
        const value = evaluate(info.tree, scope);
        lines.push(toSource(info.tree));
        if (typeof value === "number") {
          const ratio = fraction(value);
          if (ratio && ratio[1] > 1) lines.push(`# = ${ratio[0]}/${ratio[1]} exactly`);
          state.answers.push(`= ${nice(value)}`);
        } else state.answers.push(`= ${formatNumber(value)}`);
      } else if (info.kind === "equation") {
        if (!info.names.length) {
          kind = "check";
          const [l, r] = [evaluate(info.lhs, scope), evaluate(info.rhs, scope)];
          const same = typeof l === "number" ? close(l, r, 1e-9) : false;
          lines.push(`# ${same ? "true" : "false"}: ${fmt(l)} ${same ? "=" : "≠"} ${fmt(r)}`);
          state.answers.push(same ? "true" : "false");
        } else if (info.names.length === 1) {
          kind = "equation";
          solveOne(info.lhs, info.rhs, info.names[0], scope, lines, state);
          plot = true;
        } else {
          kind = "relation";
          lines.push(`# ${info.names.length} unknowns (${info.names.join(", ")}) and one equation: this is a curve, not one answer. Plot it, or add another equation.`);
          plot = true;
          state.answers.push("a curve (plot it)");
        }
      } else if (info.kind === "inequality") {
        kind = "inequality";
        solveInequality(info, scope, lines, state);
        plot = true;
      } else if (info.kind === "derivative") {
        kind = "derivative";
        const v = info.variable;
        const d = diff(info.body, v);
        lines.push(`f(${v}) = ${toSource(info.body)}`, `f'(${v}) = ${toSource(d)}`);
        state.answers.push(`f'(${v}) = ${toSource(d)}`);
        plot = true;
      } else if (info.kind === "integral") {
        kind = "integral";
        integral(info, scope, lines, state);
        plot = true;
      } else if (info.kind === "def" || info.kind === "curve") {
        kind = "function";
        analyseFunction(info, scope, lines, state);
        plot = true;
      }
    }
  } catch (error) {
    return { ok: false, kind, lines, answers: state.answers, plot, error: error.message };
  }
  return { ok: true, kind, lines, answers: state.answers, plot };
}

function integral(info, scope, lines, state) {
  const v = info.variable;
  const F = antiderivative(info.body, v, scope);
  const bounds = info.from && info.to;
  lines.push(`f(${v}) = ${toSource(info.body)}`);
  if (F) lines.push(`F(${v}) = ${toSource(F)}${bounds ? "" : "  # + C"}`.replace("  # + C", ""));
  if (!bounds) {
    if (F) {
      lines.push("# plus a constant C");
      state.answers.push(`F(${v}) = ${toSource(F)} + C`);
    } else {
      lines.push("# no simple antiderivative here; give limits for a numeric value, or ask the assistant");
      state.answers.push("no simple antiderivative");
    }
    return;
  }
  const [a, b] = [toSource(info.from), toSource(info.to)];
  lines.push(F ? `A = F(${b}) - F(${a})` : `A = integrate(f, ${a}, ${b})`);
  const f = callable(info.body, scope, v);
  const [lo, hi] = [evaluate(info.from, scope), evaluate(info.to, scope)];
  const steps = 2000;
  let sum = f(lo) + f(hi);
  for (let i = 1; i < steps; i += 1) sum += (i % 2 ? 4 : 2) * f(lo + ((hi - lo) * i) / steps);
  state.answers.push(`A = ${nice((sum * (hi - lo)) / steps / 3)}`);
}

function analyseFunction(info, scope, lines, state) {
  const v = info.kind === "def" ? info.params[0] : unknownsOf([info.rhs], scope)[0];
  const body = info.kind === "def" ? info.body : info.rhs;
  const name = info.kind === "def" ? info.name : "f";
  if (info.kind === "def" && info.params.length !== 1) {
    lines.push(info.source);
    state.answers.push(`${info.name}(${info.params.join(", ")}) defined`);
    return;
  }
  for (const other of unknownsOf([body], scope).filter((n) => n !== v)) {
    scope.vars[other] = 1;
    lines.push(`${other} = 1  # change it`.replace("  # change it", ""));
  }
  lines.push(`${name}(${v}) = ${toSource(body)}`);
  try {
    const d = diff(body, v);
    lines.push(`${name}'(${v}) = ${toSource(d)}`);
    state.answers.push(`${name}'(${v}) = ${toSource(d)}`);
  } catch { /* a function that cannot be differentiated here is still plotted */ }
  const f = callable(body, scope, v);
  const zeros = zerosOf(body, v, scope).slice(0, 6);
  if (zeros.length) {
    lines.push("# zeros (where it crosses 0):");
    zeros.forEach((root, i) => lines.push(`${v}${i + 1} = solve(${name}, ${fmt(Number(root.toPrecision(8)))})`));
    state.answers.push(...rootAnswers(v, zeros).map((a) => `zero ${a}`));
  } else lines.push("# no real zeros");
  try {
    const y0 = f(0);
    if (Number.isFinite(y0)) lines.push(`# crosses the y axis at ${nice(y0)}`);
  } catch { /* undefined at 0 */ }
}

// ------------------------------------------------------------------- plotting

const PLOT_NAMES = ["f", "g", "h", "p", "q", "r"];

/**
 * The source of a plot card for what was written, in the plot card's own language.
 * Returns { ok, text, curves, error? }.
 */
export function plotText(input) {
  const statements = splitStatements(input);
  const scope = makeScope();
  const out = [];
  const params = new Set();
  let curves = 0;
  let implicit = 0;
  let taken = 0;
  const nameOf = () => PLOT_NAMES[taken++ % PLOT_NAMES.length] + (taken > PLOT_NAMES.length ? Math.ceil(taken / PLOT_NAMES.length) : "");
  const addParams = (names) => names.filter((n) => n !== "x" && n !== "y" && n !== "t").forEach((n) => params.add(n));
  const curve = (tree, label) => {
    const name = label ?? nameOf();
    out.push(`${name}(x) = ${toSource(tree)}`);
    curves += 1;
    return name;
  };
  const extra = [];
  try {
    for (const raw of statements) {
      const info = analyse(raw, scope);
      if (info.kind === "empty") continue;
      if (info.kind === "assign") {
        define(scope, info, []);
        out.push(`${info.name} = ${toSource(info.rhs)}`);
        continue;
      }
      if (info.kind === "def") {
        if (info.params.length === 1) {
          scope.fns[info.name] = { params: info.params, body: info.body };
          out.push(info.source);
          curves += 1;
          addParams(unknownsOf([info.body], { ...scope, vars: { ...scope.vars, [info.params[0]]: 0 } }));
        } else out.push(info.source);
        continue;
      }
      if (info.kind === "curve") {
        const names = unknownsOf([info.rhs], scope);
        if (info.name === "y" && names.includes("x") || (info.name !== "x" && names.length === 1 && names[0] === "x")) {
          out.push(info.name === "y" ? `y = ${toSource(info.rhs)}` : `${info.name}(x) = ${toSource(info.rhs)}`);
          curves += 1;
          addParams(names);
        } else if (info.name === "x" && names.includes("y")) {
          out.push(`x = ${toSource(info.rhs)}`.replace(/^x = /, `${toSource(info.lhs)} = `));
          curves += 1;
          implicit += 1;
        } else {
          out.push(`${info.name}(x) = ${toSource(info.rhs)}`);
          curves += 1;
          addParams(names);
        }
        continue;
      }
      if (info.kind === "value") {
        if (info.tree.t === "tuple" && info.tree.items.length === 2) {
          out.push(toSource(info.tree));
          curves += 1;
          addParams(info.names.filter((n) => n !== "t"));
          continue;
        }
        if (!info.names.includes("x")) throw new Error(info.names.length ? `Plots are drawn against x; “${info.text}” has no x.` : "That is just a number. Give it an x to plot.");
        curve(info.tree);
        addParams(info.names);
        continue;
      }
      if (info.kind === "equation") {
        const names = info.names;
        if (names.includes("x") && names.includes("y")) {
          out.push(`${toSource(info.lhs)} = ${toSource(info.rhs)}`);
          curves += 1;
          implicit += 1;
          addParams(names);
        } else if (names.length === 1 && names[0] === "x") {
          // Where the two sides meet are the solutions.
          const f = curve(info.lhs);
          const g = curve(info.rhs);
          const common = callable(sub(info.lhs, info.rhs), scope, "x");
          const right = callable(info.rhs, scope, "x");
          for (const root of findRoots(common, -10, 10, 2000).slice(0, 8)) extra.push(`(${fmt(Number(root.x.toPrecision(8)))}, ${fmt(Number(right(root.x).toPrecision(8)))})`);
          void f;
          void g;
        } else throw new Error("An equation needs x (and y for a curve) to be plotted.");
        continue;
      }
      if (info.kind === "derivative") {
        const d = diff(info.body, info.variable);
        curve(info.body, "f");
        out.push(`f'(x) = ${toSource(d)}`);
        curves += 1;
        continue;
      }
      if (info.kind === "integral") {
        curve(info.body, "f");
        if (info.from && info.to) {
          const [a, b] = [evaluate(info.from, scope), evaluate(info.to, scope)];
          const pad = Math.max(1, Math.abs(b - a) * 0.5);
          out.push(`x: ${fmt(a - pad)}..${fmt(b + pad)}`);
        }
        continue;
      }
      if (info.kind === "inequality") {
        const names = unknownsOf([info.lhs, info.rhs], scope);
        if (names.length !== 1 || names[0] !== "x") throw new Error("Only inequalities in x are plotted.");
        curve(info.lhs);
        curve(info.rhs);
      }
    }
  } catch (error) {
    return { ok: false, text: "", curves, error: error.message };
  }
  if (!curves) return { ok: false, text: "", curves: 0, error: "Nothing here can be plotted. Write a function such as y = x^2, or f(x) = sin(x)." };
  const have = new Set(out.filter((line) => /^[\p{L}_][\p{L}\p{N}_']*\s*=/u.test(line)).map((line) => line.split("=")[0].trim()));
  const sliders = [...params].filter((name) => !have.has(name) && !(name in scope.vars) && !isConstant(name)).map((name) => `${name} = 1`);
  if (implicit && !out.some((line) => /^[xy]:/.test(line)) && curves === implicit) {
    const reach = implicitReach(out.filter((line) => line.includes("=") && !/^[\p{L}_]\w*\s*=\s*[-\d.]+$/u.test(line)), scope);
    out.push(`x: ${-reach}..${reach}`, `y: ${-reach}..${reach}`);
  }
  return { ok: true, text: [...sliders, ...out, ...extra].join("\n"), curves, implicit, points: extra.length };
}

/** How far out a closed curve such as x^2 + y^2 = 9 reaches, rounded up to a tidy number. */
function implicitReach(lines, scope) {
  let reach = 5;
  for (const line of lines) {
    try {
      const [l, r] = topLevel(line, (c) => c === "=");
      if (!r) continue;
      const g = sub(parse(l), parse(r));
      const inner = makeScope(scope);
      const at = (x, y) => { inner.vars.x = x; inner.vars.y = y; return evaluate(g, inner); };
      let far = 0;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        let before = Math.sign(at(0, 0));
        for (let t = 0.25; t <= 200; t += 0.25) {
          const now = Math.sign(at(dx * t, dy * t));
          if (now !== before && now !== 0 && before !== 0) far = Math.max(far, t);
          if (now !== 0) before = now;
        }
      }
      if (far) reach = Math.max(reach, far * 1.4);
    } catch { /* the default stays */ }
  }
  return Number(niceCeil(reach));
}

function niceCeil(value) {
  const steps = [2, 5, 10, 20, 50, 100, 200, 500];
  return steps.find((step) => step >= value) ?? Math.ceil(value);
}

// --------------------------------------------------------------- what to do

/**
 * Does this text look like something to solve or plot? Cheap, for deciding whether to offer
 * the buttons on a typed card. Handwriting is not checked here: it has no text yet.
 */
export function looksMathy(text) {
  const normalized = normalize(String(text ?? "").split("\n").slice(0, 8).join("\n"));
  if (!normalized || normalized.length > 400) return false;
  if (/\p{L}{4,}\s+\p{L}{3,}\s+\p{L}{3,}/u.test(normalized.replace(/\b(?:sin|cos|tan|sqrt|log|ln|exp|integrate|deriv|solve)\b/g, ""))) return false;
  return /[0-9=+\-*/^√∫<>]|\b(?:sin|cos|tan|sqrt|log|ln|exp)\b/.test(normalized) && /[0-9xyztabc]/.test(normalized);
}

/** What a button should do with this text: solve it, plot it, or both are fine. */
export function suggest(text) {
  const statements = splitStatements(text);
  const scope = makeScope();
  try {
    const infos = statements.map((s) => analyse(s, scope)).filter((i) => i.kind !== "empty");
    const kinds = new Set(infos.map((i) => i.kind));
    const plottable = infos.some((i) => ["def", "curve", "derivative", "integral"].includes(i.kind) || ((i.kind === "value" || i.kind === "equation" || i.kind === "inequality") && i.names?.length > 0));
    return { solve: infos.length > 0, plot: plottable, kinds: [...kinds] };
  } catch {
    return { solve: true, plot: false, kinds: [] };
  }
}


/**
 * What the assistant answered when asked to read handwriting: { lines, unsure, note }.
 * It is asked for JSON, but a model that answers with plain lines is still understood.
 */
/** What a reader leaves in a line of maths: LaTeX spacing, digits split apart, and an x that was taken for a times sign. */
function tidyReadLine(line) {
  let out = line.replace(/\\[\[\]()]/g, " ").replace(/\\[,;:! ]|~/g, " ").replace(/\\times\s*(?=\^)/g, "x");
  while (/(\d)\s+(?=\d)/.test(out)) out = out.replace(/(\d)\s+(?=\d)/g, "$1");
  out = out
    .replace(/(\d)\s*\.\s*(?=\d)/g, "$1.")
    .replace(/\s*([_^])\s*\{\s*([^{}]*?)\s*\}/g, "$1{$2}")
    .replace(/\bd\s+([a-z])\b/g, "d$1");
  return out.replace(/\s{2,}/g, " ").trim();
}

const ATOM = String.raw`(?:\d+(?:\.\d+)?|\p{L})`;
const PART = String.raw`(?:${ATOM}|\([^()]*\))`;
const BRACKETED_ATOM = new RegExp(String.raw`(^|[^\p{L}\p{N}_)\s]\s*)\((${ATOM})\)(?![\p{L}\p{N}(])`, "gu");
// A fraction alone between plus, minus and equals signs.
const LONE_FRACTION = new RegExp(String.raw`(^|[-+=<>]\s*)\((${PART}\/${PART})\)(?=\s*(?:$|[-+=<>]))`, "gu");
/** A line that was read, in the words people write, to be checked: y = 1/x + 3 and not y = \\frac { 1 } { x } + 3. */
export function readable(line) {
  let out = normalize(line).replace(/([(|])\s+/g, "$1").replace(/\s+([)^])/g, "$1").replace(/\^\s+/g, "^");
  for (let before = ""; before !== out;) {
    before = out;
    // Brackets go where they hold one number or one letter; 1/(2c) needs its own.
    out = out.replace(BRACKETED_ATOM, "$1$2").replace(/\(\(([^()]*)\)\)/g, "($1)").replace(LONE_FRACTION, "$1$2");
  }
  return out.replace(/(\d) (?=[a-z(])/g, "$1").replace(/([\p{L}\p{N})]) \|(?=\s*(?:$|[-+*=)]))/gu, "$1|").replace(/\s{2,}/g, " ").trim();
}

export function parseReading(answer) {
  const text = String(answer ?? "").replace(/```(?:json)?/gi, "").trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  let data = null;
  if (start !== -1 && end > start) {
    try { data = JSON.parse(text.slice(start, end + 1)); } catch { /* fall through to plain lines */ }
  }
  const raw = Array.isArray(data?.lines) ? data.lines : data ? [] : text.split("\n");
  const lines = raw
    .map((line) => tidyReadLine(String(line).replace(/^\s*(?:[-*]|\d+[.)])\s+/, "").trim()))
    .filter((line) => line && !/^(?:i |the (?:handwriting|picture|image)|this |here )/i.test(line) && line.length < 300)
    .slice(0, 12);
  return { lines, unsure: Boolean(data?.unsure) || !lines.length, note: typeof data?.note === "string" ? data.note.slice(0, 300) : "" };
}
