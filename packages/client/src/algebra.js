// Algebra on the math parser's syntax trees: print a tree back as source the
// cards can read, differentiate it symbolically, and read polynomials out of it.
// No eval; everything here works on the trees from math.js.
import { CONSTANTS, evaluate, formatNumber } from "./math.js";

// ------------------------------------------------------------------ builders
// These fold constants as they go, so derivatives come out short.

export const num = (v) => ({ t: "num", v });
const isNum = (n, v) => n.t === "num" && (v === undefined || n.v === v);
const strip = (n) => (n.t === "paren" ? strip(n.a) : n);
const isNeg = (n) => n.t === "neg" || (n.t === "num" && n.v < 0);
const negate = (n) => (n.t === "neg" ? n.a : n.t === "num" ? num(-n.v) : { t: "neg", a: n });

export function add(a, b) {
  a = strip(a);
  b = strip(b);
  if (isNum(a, 0)) return b;
  if (isNum(b, 0)) return a;
  if (a.t === "num" && b.t === "num") return num(a.v + b.v);
  if (isNeg(b)) return sub(a, negate(b));
  return { t: "bin", op: "+", a, b };
}

export function sub(a, b) {
  a = strip(a);
  b = strip(b);
  if (isNum(b, 0)) return a;
  if (isNum(a, 0)) return negate(b);
  if (a.t === "num" && b.t === "num") return num(a.v - b.v);
  if (isNeg(b)) return add(a, negate(b));
  return { t: "bin", op: "-", a, b };
}

export function mul(a, b) {
  a = strip(a);
  b = strip(b);
  if (isNum(a, 0) || isNum(b, 0)) return num(0);
  if (isNum(a, 1)) return b;
  if (isNum(b, 1)) return a;
  if (isNum(a, -1)) return negate(b);
  if (isNum(b, -1)) return negate(a);
  if (a.t === "num" && b.t === "num") return num(a.v * b.v);
  if (a.t === "neg") return negate(mul(a.a, b));
  if (b.t === "neg") return negate(mul(a, b.a));
  // A coefficient on the right goes to the left: 2x, not x*2.
  if (b.t === "num" && a.t !== "num") return mul(b, a);
  // 2 * (3x) is 6x.
  if (a.t === "num" && b.t === "bin" && b.op === "*" && b.a.t === "num") return mul(num(a.v * b.a.v), b.b);
  return { t: "bin", op: "*", a, b, implicit: true };
}

export function div(a, b) {
  a = strip(a);
  b = strip(b);
  if (isNum(b, 1)) return a;
  if (isNum(a, 0)) return num(0);
  if (a.t === "num" && b.t === "num" && b.v !== 0) {
    const q = a.v / b.v;
    if (Number.isInteger(q) || Math.abs(q * 1e6 - Math.round(q * 1e6)) < 1e-9) return num(q);
  }
  if (a.t === "neg") return negate(div(a.a, b));
  return { t: "bin", op: "/", a, b };
}

export function pow(a, b) {
  a = strip(a);
  b = strip(b);
  if (isNum(b, 0)) return num(1);
  if (isNum(b, 1)) return a;
  if (a.t === "num" && b.t === "num") {
    const v = a.v ** b.v;
    if (Number.isFinite(v)) return num(v);
  }
  return { t: "bin", op: "^", a, b };
}

export const call = (name, ...args) => ({ t: "call", name, args });

// ------------------------------------------------------------------- printing

const PREC = { "+": 1, "-": 1, "*": 2, "/": 2, "%": 2, "^": 4 };
const ATOM = 10;

function precedence(n) {
  if (n.t === "bin") return PREC[n.op];
  if (n.t === "neg") return 2.5;
  if (n.t === "num" && n.v < 0) return 2.5;
  return ATOM;
}

function numberSource(v) {
  if (!Number.isFinite(v)) return v > 0 ? "inf" : "-inf";
  const text = String(Number(v.toPrecision(12)));
  return text.includes("e") ? formatNumber(v).replace("×", "*") : text;
}

/** A tree as source text that parses back to the same value. */
export function toSource(node, outer = 0) {
  const own = precedence(node);
  const wrap = (text) => (own < outer ? `(${text})` : text);
  switch (node.t) {
    case "num":
      return wrap(node.raw && node.v >= 0 ? node.raw : numberSource(node.v));
    case "var":
      return node.name;
    case "paren": {
      // Keep only the brackets that the neighbours need.
      const inner = strip(node.a);
      return precedence(inner) >= outer && !(inner.t === "bin" && inner.op === "^" && outer >= ATOM) ? toSource(inner, outer) : `(${toSource(inner)})`;
    }
    case "neg":
      return wrap(`-${toSource(node.a, 3)}`);
    case "degree":
      return `${toSource(node.a, ATOM)}°`;
    case "fact":
      return `${toSource(node.a, ATOM)}!`;
    case "vector":
      return `[${node.items.map((item) => toSource(item)).join(", ")}]`;
    case "tuple":
      return `(${node.items.map((item) => toSource(item)).join(", ")})`;
    case "call":
      return `${node.name}(${node.args.map((arg) => toSource(arg)).join(", ")})`;
    case "bin": {
      const { op } = node;
      if (op === "^") return wrap(`${toSource(node.a, ATOM)}^${node.b.t === "num" && node.b.v >= 0 ? toSource(node.b) : node.b.t === "var" ? toSource(node.b) : `(${toSource(node.b)})`}`);
      if (op === "*") {
        const a = strip(node.a);
        const b = strip(node.b);
        const left = toSource(a, 2);
        // 2x, 3sin(x), 2(x+1): a number in front needs no sign.
        if (a.t === "num" && a.v >= 0 && (b.t === "var" || b.t === "call" || b.t === "paren" || (b.t === "bin" && (b.op === "^" || b.op === "*") && leadsWithName(b)))) {
          return wrap(`${left}${b.t === "bin" && b.op === "+" ? `(${toSource(b)})` : toSource(b, 2)}`);
        }
        // x^2 cos(x): a name or a call after something needs no sign.
        if (isNameLike(b) && !(a.t === "num")) return wrap(`${left} ${toSource(b, 2.2)}`);
        return wrap(`${left} * ${toSource(b, 2.2)}`);
      }
      if (op === "/") return wrap(`${toSource(node.a, 2)}/${toSource(node.b, ATOM)}`);
      if (op === "%") return wrap(`${toSource(node.a, 2)} % ${toSource(node.b, 2.2)}`);
      return wrap(`${toSource(node.a, 1)} ${op} ${toSource(node.b, op === "-" ? 1.2 : 1)}`);
    }
    default:
      throw new Error("Cannot print that");
  }
}

function isNameLike(n) {
  n = strip(n);
  return n.t === "var" || n.t === "call" || (n.t === "bin" && n.op === "^" && isNameLike(n.a));
}

function leadsWithName(n) {
  const raw = n.t === "bin" ? n.a : n;
  if (raw.t === "paren") return true;
  const first = strip(raw);
  return first.t === "var" || first.t === "call" || first.t === "paren" || (first.t === "bin" && first.op !== "+" && first.op !== "-" && leadsWithName(first));
}

// ------------------------------------------------------------ differentiation

export function dependsOn(node, name) {
  if (!node) return false;
  if (node.t === "var") return node.name === name;
  if (node.t === "call") return node.args.some((arg) => dependsOn(arg, name));
  return ["a", "b"].some((key) => node[key] && dependsOn(node[key], name)) || (node.items ?? []).some((item) => dependsOn(item, name));
}

const DERIVATIVES = {
  sin: (u) => call("cos", u),
  cos: (u) => negate(call("sin", u)),
  tan: (u) => div(num(1), pow(call("cos", u), num(2))),
  sec: (u) => mul(call("sec", u), call("tan", u)),
  csc: (u) => negate(mul(call("csc", u), call("cot", u))),
  cot: (u) => negate(div(num(1), pow(call("sin", u), num(2)))),
  exp: (u) => call("exp", u),
  ln: (u) => div(num(1), u),
  log: (u) => div(num(1), mul(u, num(Math.LN10))),
  log10: (u) => div(num(1), mul(u, num(Math.LN10))),
  log2: (u) => div(num(1), mul(u, num(Math.LN2))),
  sqrt: (u) => div(num(1), mul(num(2), call("sqrt", u))),
  cbrt: (u) => div(num(1), mul(num(3), pow(call("cbrt", u), num(2)))),
  abs: (u) => div(u, call("abs", u)),
  asin: (u) => div(num(1), call("sqrt", sub(num(1), pow(u, num(2))))),
  acos: (u) => negate(div(num(1), call("sqrt", sub(num(1), pow(u, num(2)))))),
  atan: (u) => div(num(1), add(num(1), pow(u, num(2)))),
  sinh: (u) => call("cosh", u),
  cosh: (u) => call("sinh", u),
  tanh: (u) => div(num(1), pow(call("cosh", u), num(2))),
};
DERIVATIVES.arcsin = DERIVATIVES.asin;
DERIVATIVES.arccos = DERIVATIVES.acos;
DERIVATIVES.arctan = DERIVATIVES.atan;

/** d/dv of a tree, folded. Throws for what it does not know, such as a user's own function. */
export function diff(node, v) {
  node = strip(node);
  if (!dependsOn(node, v)) return num(0);
  switch (node.t) {
    case "var":
      return num(1);
    case "neg":
      return negate(diff(node.a, v));
    case "bin": {
      const { a, b } = node;
      if (node.op === "+") return add(diff(a, v), diff(b, v));
      if (node.op === "-") return sub(diff(a, v), diff(b, v));
      if (node.op === "*") return add(mul(diff(a, v), b), mul(a, diff(b, v)));
      if (node.op === "/") {
        if (!dependsOn(b, v)) return div(diff(a, v), b);
        return div(sub(mul(diff(a, v), b), mul(a, diff(b, v))), pow(b, num(2)));
      }
      if (node.op === "^") {
        if (!dependsOn(b, v)) return mul(mul(b, pow(a, sub(b, num(1)))), diff(a, v));
        if (!dependsOn(a, v)) return mul(mul(node, call("ln", a)), diff(b, v));
        return mul(node, add(mul(diff(b, v), call("ln", a)), div(mul(b, diff(a, v)), a)));
      }
      throw new Error("Cannot differentiate that");
    }
    case "call": {
      const rule = DERIVATIVES[node.name];
      if (!rule || node.args.length !== 1) throw new Error(`Cannot differentiate ${node.name}`);
      const [u] = node.args;
      return mul(rule(strip(u)), diff(u, v));
    }
    default:
      throw new Error("Cannot differentiate that");
  }
}

// ----------------------------------------------------------------- polynomials

const trim = (poly) => {
  const out = [...poly];
  while (out.length > 1 && Math.abs(out.at(-1)) < 1e-12) out.pop();
  return out;
};
const polyAdd = (p, q, sign = 1) => Array.from({ length: Math.max(p.length, q.length) }, (_, i) => (p[i] ?? 0) + sign * (q[i] ?? 0));
const polyMul = (p, q) => {
  const out = Array(p.length + q.length - 1).fill(0);
  p.forEach((a, i) => q.forEach((b, j) => { out[i + j] += a * b; }));
  return out;
};

/**
 * The coefficients of a tree as a polynomial in `v`, lowest power first, or null when it is
 * not one. Other names count as numbers when `scope` has them.
 */
export function polyOf(node, v, scope) {
  node = strip(node);
  const constant = (tree = node) => {
    try {
      const value = evaluate(tree, scope);
      return typeof value === "number" && Number.isFinite(value) ? [value] : null;
    } catch {
      return null;
    }
  };
  if (!dependsOn(node, v)) return constant();
  switch (node.t) {
    case "var":
      return [0, 1];
    case "neg": {
      const p = polyOf(node.a, v, scope);
      return p && p.map((c) => -c);
    }
    case "bin": {
      const p = polyOf(node.a, v, scope);
      const q = polyOf(node.b, v, scope);
      if (node.op === "^") {
        const exponent = dependsOn(node.b, v) ? null : constant(node.b);
        if (!p || !exponent || !Number.isInteger(exponent[0]) || exponent[0] < 0 || exponent[0] > 12) return null;
        let out = [1];
        for (let i = 0; i < exponent[0]; i += 1) out = polyMul(out, p);
        return trim(out);
      }
      if (!p || !q) return null;
      if (node.op === "+") return trim(polyAdd(p, q));
      if (node.op === "-") return trim(polyAdd(p, q, -1));
      if (node.op === "*") return trim(polyMul(p, q));
      if (node.op === "/" && q.length === 1 && Math.abs(q[0]) > 1e-300) return trim(p.map((c) => c / q[0]));
      return null;
    }
    default:
      return null;
  }
}

/** p/q for a value that is one (q up to 60), else null. */
export function fraction(value) {
  if (!Number.isFinite(value)) return null;
  for (let q = 1; q <= 60; q += 1) {
    const p = Math.round(value * q);
    if (Math.abs(value - p / q) < 1e-9 * Math.max(1, Math.abs(value))) return [p, q];
  }
  return null;
}

/** A polynomial as a tree, highest power first: 2x^2 - 3x + 1. Fractions stay fractions: x^3/3. */
export function polyTree(coefficients, v = "x") {
  let out = null;
  for (let power = coefficients.length - 1; power >= 0; power -= 1) {
    const c = coefficients[power];
    if (Math.abs(c) < 1e-12) continue;
    const variable = power === 0 ? null : power === 1 ? { t: "var", name: v } : pow({ t: "var", name: v }, num(power));
    const ratio = Number.isInteger(c) ? null : fraction(Math.abs(c));
    let term;
    if (ratio && ratio[1] > 1) term = div(variable ? mul(num(ratio[0]), variable) : num(ratio[0]), num(ratio[1]));
    else term = variable ? mul(num(Math.abs(c)), variable) : num(Math.abs(c));
    out = out === null ? (c < 0 ? negate(term) : term) : c < 0 ? sub(out, term) : add(out, term);
  }
  return out ?? num(0);
}

// ----------------------------------------------------------------- integration

/** What a line such as 3x^2 - sin(2x) + e^x integrates to, or null when it is not that simple. */
export function antiderivative(node, v, scope) {
  node = strip(node);
  if (!dependsOn(node, v)) return mul(node, { t: "var", name: v });
  const poly = polyOf(node, v, scope);
  if (poly) return polyTree(poly.map((c, power) => c / (power + 1)).reduce((out, c, i) => { out[i + 1] = c; return out; }, [0]), v);
  if (node.t === "neg") {
    const inner = antiderivative(node.a, v, scope);
    return inner && negate(inner);
  }
  if (node.t === "bin" && (node.op === "+" || node.op === "-")) {
    const a = antiderivative(node.a, v, scope);
    const b = antiderivative(node.b, v, scope);
    return a && b && (node.op === "+" ? add(a, b) : sub(a, b));
  }
  if (node.t === "bin" && node.op === "*") {
    if (!dependsOn(node.a, v)) {
      const inner = antiderivative(node.b, v, scope);
      return inner && mul(node.a, inner);
    }
    if (!dependsOn(node.b, v)) {
      const inner = antiderivative(node.a, v, scope);
      return inner && mul(node.b, inner);
    }
    return null;
  }
  if (node.t === "bin" && node.op === "/") {
    if (!dependsOn(node.b, v)) {
      const inner = antiderivative(node.a, v, scope);
      return inner && div(inner, node.b);
    }
    // c / (a x + b) integrates to c / a ln|a x + b|.
    const bottom = polyOf(node.b, v, scope);
    const top = polyOf(node.a, v, scope);
    if (top?.length === 1 && bottom?.length === 2) return mul(num(top[0] / bottom[1]), call("ln", call("abs", node.b)));
    return null;
  }
  if (node.t === "bin" && node.op === "^" && !dependsOn(node.b, v)) {
    // (a x + b)^n integrates to (a x + b)^(n+1) / (a (n+1)).
    const base = polyOf(node.a, v, scope);
    const exponent = polyOf(node.b, v, scope)?.[0];
    if (base?.length === 2 && exponent !== undefined && exponent !== -1) return div(pow(node.a, num(exponent + 1)), mul(num(base[1]), num(exponent + 1)));
    if (base?.length === 2 && exponent === -1) return div(call("ln", call("abs", node.a)), num(base[1]));
    return null;
  }
  if (node.t === "bin" && node.op === "^" && !dependsOn(node.a, v) && node.a.t === "var" && node.a.name === "e") {
    return antiderivative(call("exp", node.b), v, scope);
  }
  if (node.t === "call" && node.args.length === 1) {
    const linear = polyOf(node.args[0], v, scope);
    if (linear?.length !== 2) return null;
    const k = linear[1];
    const u = node.args[0];
    const by = (tree) => div(tree, num(k));
    switch (node.name) {
      case "sin": return by(negate(call("cos", u)));
      case "cos": return by(call("sin", u));
      case "exp": return by(call("exp", u));
      case "sinh": return by(call("cosh", u));
      case "cosh": return by(call("sinh", u));
      case "sqrt": return by(div(mul(num(2), pow(u, num(1.5))), num(3)));
      case "tan": return by(negate(call("ln", call("abs", call("cos", u)))));
      default: return null;
    }
  }
  return null;
}

/** Whether a name stands for a number the engine already knows (pi, e, g, ...). */
export const isConstant = (name) => Object.hasOwn(CONSTANTS, name);
