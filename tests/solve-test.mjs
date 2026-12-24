// "Select it and it solves": the engine behind the Solve and Plot buttons.
import assert from 'node:assert/strict';
import { diff, toSource, antiderivative, polyOf } from '../packages/client/src/algebra.js';
import { evaluate, evaluateCard, makeScope, parse } from '../packages/client/src/math.js';
import { buildPlot, renderPlot } from '../packages/client/src/plot.js';
import { checkAnswer, explain, similar, solutionOf } from '../packages/client/src/solution.js';
import { findRoots, looksMathy, normalize, parseReading, plotText, readable, solveText, splitStatements, suggest } from '../packages/client/src/solve.js';

const near = (a, b, tolerance = 1e-6) => assert.ok(Math.abs(a - b) <= tolerance * Math.max(1, Math.abs(b)), `${a} is not ${b}`);

// What a card shows must evaluate without errors: the answer is live, not a picture.
const cardErrors = (lines) => evaluateCard(lines.join('\n')).filter((line) => line.kind === 'error');
const valueOf = (lines, name) => {
  const hit = evaluateCard(lines.join('\n')).find((line) => line.name === name && line.value !== undefined);
  assert.ok(hit, `no value for ${name} in\n${lines.join('\n')}`);
  return hit.value;
};

// ---------------------------------------------------------------- reading text
assert.equal(normalize('\\frac{x}{2} + 1 = 5'), '((x)/(2)) + 1 = 5');
assert.equal(normalize('x² − 5x + 6 = 0'), 'x^2 - 5x + 6 = 0');
assert.equal(normalize('$\\sqrt{x+1} \\cdot 3$'), 'sqrt(x+1) * 3');
assert.equal(normalize('2^{n+1}'), '2^(n+1)');
assert.equal(normalize('x^{2}-5x+6=0'), 'x^2-5x+6=0');
assert.equal(normalize('x^{2}3'), 'x^(2)3'); // not x^23
assert.equal(normalize('Solve for x: 3x = 9'), '3x = 9');
assert.equal(normalize('integrate(f, 0, 1)'), 'integrate(f, 0, 1)', 'a call is not a request');
assert.equal(normalize('2π r'), '2pi r');
assert.deepEqual(splitStatements('x + y = 3, x - y = 1'), ['x + y = 3', 'x - y = 1']);
assert.deepEqual(splitStatements('f(a, b) = a + b\n(1, 2)'), ['f(a, b) = a + b', '(1, 2)']);

// ---------------------------------------------------------------------- solving
{
  const linear = solveText('2x + 3 = 11');
  assert.ok(linear.ok);
  assert.deepEqual(linear.answers, ['x = 4']);
  assert.equal(cardErrors(linear.lines).length, 0);
  near(valueOf(linear.lines, 'x'), 4);
}
{
  const fraction = solveText('\\frac{x}{2} + 1 = 5');
  assert.deepEqual(fraction.answers, ['x = 8']);
  near(valueOf(fraction.lines, 'x'), 8);
}
{
  const quadratic = solveText('x^2 - 5x + 6 = 0');
  assert.deepEqual(quadratic.answers, ['x1 = 2', 'x2 = 3']);
  assert.equal(cardErrors(quadratic.lines).length, 0);
  near(valueOf(quadratic.lines, 'x1'), 2);
  near(valueOf(quadratic.lines, 'x2'), 3);
  // Leading coefficient below zero keeps the roots in order.
  assert.deepEqual(solveText('-x^2 + 4 = 0').answers, ['x1 = -2', 'x2 = 2']);
  assert.deepEqual(solveText('x^2 = 2x - 1').answers, ['x = 1'], 'a double root is one answer');
  assert.match(solveText('x^2 + 1 = 0').answers[0], /^no real x/);
}
{
  const trig = solveText('sin(x) = 0.5');
  assert.ok(trig.ok);
  near(valueOf(trig.lines, 'x4'), Math.PI / 6, 1e-4);
  assert.equal(cardErrors(trig.lines).length, 0);
  const exponential = solveText('e^x = 5');
  near(valueOf(exponential.lines, 'x'), Math.log(5), 1e-6);
  const cubic = solveText('x^3 - 2x = 0');
  assert.equal(cubic.answers.length, 3);
  assert.equal(cardErrors(cubic.lines).length, 0);
  assert.equal(solveText('1/x = 0').answers[0], 'no solution found', 'a pole is not a root');
}
{
  const value = solveText('3(4+5)^2/9');
  assert.deepEqual(value.answers, ['= 27']);
  assert.deepEqual(solveText('1/3 + 1/4').answers, ['= 7/12']);
  assert.deepEqual(solveText('2 + 2 = 5').answers, ['false']);
  assert.deepEqual(solveText('2 + 2 = 4').answers, ['true']);
}
{
  const system = solveText('x + y = 3, x - y = 1');
  assert.deepEqual(system.answers, ['x = 2', 'y = 1']);
  assert.equal(cardErrors(system.lines).length, 0);
  near(valueOf(system.lines, 'x'), 2);
  near(valueOf(system.lines, 'y'), 1);
  const three = solveText('x + y + z = 6\n2y + 5z = -4\n2x + 5y - z = 27');
  assert.deepEqual(three.answers, ['x = 5', 'y = 3', 'z = -2']);
  assert.match(solveText('x + y = 1\nx + y = 2').answers[0], /no single solution/);
  assert.equal(solveText('x^2 + y = 3\nx - y = 1').ok, false, 'curved systems go to the assistant');
}
{
  assert.deepEqual(solveText('x^2 - 4 < 0').answers, ['-2 < x < 2']);
  assert.deepEqual(solveText('x^2 - 4 > 0').answers, ['x < -2 or x > 2']);
  assert.deepEqual(solveText('2x + 1 <= 7').answers, ['x ≤ 3']);
}
{
  const calc = solveText('d/dx x^2 sin x');
  assert.equal(calc.kind, 'derivative');
  assert.equal(calc.answers[0], "f'(x) = 2x sin(x) + x^2 cos(x)");
  assert.equal(cardErrors(calc.lines).length, 0);
  const latex = solveText('\\frac{d}{dx} (3x^2 + 2x)');
  assert.equal(latex.answers[0], "f'(x) = 6x + 2");
  const integral = solveText('\\int_0^1 x^2 dx');
  assert.deepEqual(integral.answers, ['A = 1/3']);
  near(valueOf(integral.lines, 'A'), 1 / 3);
  assert.equal(solveText('∫ 3x^2 + 2 dx').answers[0], 'F(x) = x^3 + 2x + C');
  const numeric = solveText('∫_0^1 x sin(x) dx');
  assert.ok(numeric.ok);
  near(Number(numeric.answers[0].split('= ')[1]), Math.sin(1) - Math.cos(1), 1e-5);
}
{
  const f = solveText('f(x) = x^2 - 4');
  assert.equal(f.kind, 'function');
  assert.deepEqual(f.answers.slice(0, 3), ["f'(x) = 2x", 'zero x1 = -2', 'zero x2 = 2']);
  const withParameter = solveText('y = a sin(x)');
  assert.ok(withParameter.lines.includes('a = 1'), 'a parameter is given a value so the line runs');
  assert.equal(cardErrors(withParameter.lines).length, 0);
  // Definitions set the scene for the line that asks.
  const scene = solveText('a = 3\n2x + a = 11');
  assert.deepEqual(scene.answers, ['x = 4']);
  assert.equal(solveText('x^2 + y^2 = 9').kind, 'relation');
  assert.equal(solveText('1 +* 2').ok, false);
  assert.equal(solveText('').ok, false);
}

// --------------------------------------------------------------------- plotting
{
  const circle = plotText('x^2 + y^2 = 9');
  assert.ok(circle.ok);
  assert.equal(circle.implicit, 1);
  const model = buildPlot(circle.text);
  assert.equal(model.errors.length, 0);
  assert.equal(model.curves[0].kind, 'implicit');
  const drawn = renderPlot(model, 360, 360);
  assert.ok(/class="plot-curve" d="M/.test(drawn.svg), 'the circle is drawn');

  const equation = plotText('2x + 3 = 11');
  assert.match(equation.text, /f\(x\) = 2x \+ 3/);
  assert.match(equation.text, /\(4, 11\)/, 'the solution is marked where the sides meet');

  const parameter = plotText('y = a sin(b x)');
  assert.deepEqual(parameter.text.split('\n').slice(0, 2), ['a = 1', 'b = 1']);
  const sliders = buildPlot(parameter.text);
  assert.deepEqual(sliders.params.map((p) => p.name), ['a', 'b']);

  const calculus = plotText('d/dx x^3');
  assert.match(calculus.text, /f'\(x\) = 3x\^2/);
  assert.equal(plotText('3 + 4').ok, false);
  assert.match(plotText('3 + 4').error, /number/);
  assert.equal(plotText('x = y^2/4').implicit, 1);
}
{
  // The plot card itself understands curves in x and y.
  const model = buildPlot('x = y^2\ny = x');
  assert.deepEqual(model.curves.map((c) => c.kind), ['implicit', 'expr']);
}

// ---------------------------------------------------------------------- algebra
{
  const check = (source, name = 'x') => {
    const tree = parse(source);
    const d = diff(tree, name);
    const printed = toSource(d);
    // The printed derivative must parse and agree with a numeric slope.
    const again = parse(printed);
    for (const at of [0.3, 1.1, 2.4]) {
      const scope = makeScope();
      scope.vars[name] = at;
      const h = 1e-5;
      const [lo, hi] = [at - h, at + h].map((value) => { const s = makeScope(); s.vars[name] = value; return evaluate(tree, s); });
      near(evaluate(again, scope), (hi - lo) / (2 * h), 1e-5);
    }
  };
  for (const source of ['x^3 - 2x + 1', 'sin(x) cos(x)', 'exp(2x)/x', 'sqrt(x^2 + 1)', 'x^x', '2^x', 'ln(x) x^2', 'tan(x)', 'atan(3x)', '(x + 1)/(x^2 + 1)', '-x^2', 'cosh(x) - sinh(2x)']) check(source);
  assert.equal(toSource(diff(parse('x^2'), 'x')), '2x');
  assert.equal(toSource(diff(parse('5'), 'x')), '0');
  assert.throws(() => diff(parse('foo(x)'), 'x'));

  assert.deepEqual(polyOf(parse('(x + 1)^2 - x^2'), 'x', makeScope()), [1, 2]);
  assert.equal(polyOf(parse('sin(x)'), 'x', makeScope()), null);
  assert.equal(toSource(antiderivative(parse('x^2'), 'x', makeScope())), 'x^3/3');
  assert.equal(toSource(antiderivative(parse('cos(2x)'), 'x', makeScope())), 'sin(2x)/2');
  assert.equal(antiderivative(parse('x sin(x)'), 'x', makeScope()), null, 'by-parts integrals are left to numbers');
  // Printing keeps what the brackets meant.
  for (const source of ['(a + b) * c', 'a - (b - c)', 'a / (b * c)', '-(x + 1)^2', '(a^b)^c', 'a^(b^c)', '2(x + 1)']) {
    const scope = makeScope();
    for (const [i, n] of ['a', 'b', 'c', 'x'].entries()) scope.vars[n] = 1.3 + i * 0.7;
    near(evaluate(parse(toSource(parse(source))), scope), evaluate(parse(source), scope), 1e-12);
  }
}

// ------------------------------------------------------------------------ roots
{
  assert.equal(findRoots((x) => x * x - 1).length, 2);
  assert.equal(findRoots((x) => (x - 1) ** 2).length, 1, 'a curve that only touches zero');
  assert.equal(findRoots((x) => Math.tan(x), -1.5, 1.5).length, 1);
  assert.equal(findRoots((x) => 1 / x).length, 0);
}

// ---------------------------------------------------------------- what to offer
assert.ok(looksMathy('2x + 3 = 11'));
assert.ok(looksMathy('f(x) = sin(x)'));
assert.ok(!looksMathy('Buy milk and eggs tomorrow'));
assert.ok(!looksMathy(''));
assert.deepEqual(suggest('3 + 4'), { solve: true, plot: false, kinds: ['value'] });
assert.equal(suggest('y = x^2').plot, true);
assert.equal(suggest('2 +* 2').plot, false);

// ------------------------------------------------------- what the reader answers
assert.deepEqual(parseReading('{"lines": ["2x + 3 = 11"], "unsure": false, "note": ""}'), { lines: ['2x + 3 = 11'], unsure: false, note: '' });
assert.deepEqual(parseReading('```json\n{"lines":["x^2 = 4","x = 2"],"unsure":true,"note":"the 4 may be a 9"}\n```').lines, ['x^2 = 4', 'x = 2']);
assert.equal(parseReading('Sure! {"lines":["y = 3x"],"unsure":false} Hope that helps').lines[0], 'y = 3x');
// What a formula reader really returned for handwritten lines, run through to an answer.
for (const [read, answer] of [
  ['2 x + 3 = 1 \\, 1', /x = 4/],
  ['\\times ^ { 2 } - 5 x + 6 = 0', /x1 = 2, x2 = 3|x1 = 2/],
  ['3 x - 7 = 2 x + 5', /x = 12/],
  ['( x + 1 ) / 2 = 4', /x = 7/],
  ['1 2 + 3 0 = 4 2', /true|42/],
  ['\\frac { x + 1 } { 2 } = 4', /x = 7/],
  ['x ^ { 2 } + y ^ { 2 } = 9', /curve/],
  ['2 x ^ { 2 } + 3 x - 5 = 0', /x1 = -5\/2, x2 = 1/],
  ['\\int _ { 0 } ^ { 1 } x ^ { 2 } d x', /1\/3/],
  ['3 . 5 x = 7', /x = 2/],
]) {
  const { lines } = parseReading(JSON.stringify({ lines: [read], unsure: true }));
  assert.equal(lines.length, 1, read);
  const solved = solveText(lines[0]);
  assert.ok(solved.ok, `${read} -> ${lines[0]}: ${solved.error}`);
  assert.match(solved.answers.join(", ") + " " + solved.lines.join("\n"), answer, `${read} -> ${lines[0]}`);
}
assert.equal(parseReading('{"lines":["1 2 + 3 0"]}').lines[0], '12 + 30');
assert.equal(parseReading(JSON.stringify({ lines: ['\\[x-y=2\\]'] })).lines[0], 'x-y=2');
assert.equal(parseReading(JSON.stringify({ lines: ['y = \\times ^ { 2 } - 9'] })).lines[0], 'y = x^{2} - 9');
assert.deepEqual(parseReading('2x + 1 = 7\n- x^2 = 9').lines, ['2x + 1 = 7', 'x^2 = 9'], 'plain lines are accepted');
assert.equal(parseReading('I cannot read the handwriting in this picture.').unsure, true);
assert.deepEqual(parseReading('{"lines": [], "unsure": true, "note": "nothing to read"}').lines, []);
assert.equal(parseReading('').unsure, true);
assert.equal(parseReading('{"lines": ' + JSON.stringify(Array(40).fill('1+1')) + '}').lines.length, 12);

// The unknown's side goes first, whichever side it was written on, and signs are worked out.
for (const [written, line] of [["2 + 2 = x", "x = 4"], ["3 = 2x", "x = 3/2"], ["7 - 3x = 1", "x = (7 - 1)/3"], ["-x = 4", "x = -4"], ["2/3 = x", "x = 2/3"], ["2x + 3 = 11", "x = (11 - 3)/2"]]) {
  assert.equal(solveText(written).lines.at(-1), line, written);
}

// What was read is shown to be checked in plain notation, and still means the same.
for (const [read, shown] of [
  ['y = \\frac { 1 } { x } + 3', 'y = 1/x + 3'], ['y = | 2 x |', 'y = |2x|'], ['\\frac { x + 1 } { 2 } = 3', '(x + 1)/2 = 3'], ['y = \\frac { 1 } { 2 x }', 'y = 1/(2x)'],
  ['1 0 x ^ { 2 } - 7 5 x - 8 = \\frac { 1 0 } { 5 } x', '10x^2 - 75x - 8 = (10/5) x'], ['2 ^ { x + 1 } = 8', '2^(x + 1) = 8'],
]) {
  const [line] = parseReading(JSON.stringify({ lines: [read] })).lines;
  assert.equal(readable(line), shown);
  assert.deepEqual(solveText(readable(line)).answers, solveText(line).answers, shown);
}

// ------------------------------------------------------------ the solution view
{
  assert.deepEqual(solveText('2+2=x').lines, ['# 2 + 2 = x', 'x = 4'], 'no (-4)/(-1)');
  const worked = solutionOf(solveText('5x - 2 = 3x + 8').lines.join('\n'));
  assert.equal(explain(worked).label, 'Linear equation');
  assert.match(explain(worked).steps.at(-2).tex, /= 5$/);
  assert.equal(solutionOf('# 2x = 4\nx = 3'), null, 'an edited card is shown as written');
  assert.equal(solutionOf('a = 3'), null);
  // Every practice problem can be worked, and its own answer is accepted.
  for (const label of ['Linear equation', 'Quadratic equation', 'Calculation', 'Derivative']) {
    for (let i = 0; i < 200; i += 1) {
      const practice = similar(label);
      const again = solutionOf(solveText(practice.problem).lines.join('\n'));
      assert.ok(again, practice.problem);
      assert.equal(explain(again).label, label, practice.problem);
      assert.equal(checkAnswer(practice, practice.formula ?? practice.values.join(', ')), true, practice.problem);
      assert.equal(checkAnswer(practice, '12345'), false, practice.problem);
    }
  }
  assert.equal(checkAnswer({ values: [4] }, 'x = 4'), true);
  assert.equal(checkAnswer({ values: [4] }, ''), null);
}

console.log('solve tests passed');
