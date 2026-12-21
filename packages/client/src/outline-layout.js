const MAX_NODES = 100;
const CARD_WIDTH = 260;
const CARD_HEIGHT = 100;
const COLUMN_GAP = 80;
const ROW_GAP = 32;

/** Parse a plain-text outline and place its nodes from left to right. */
export function outlineLayout(source) {
  const nodes = [];
  const levels = [];
  const lines = String(source ?? "").split(/\r\n?|\n/);
  let indentStyle;
  let indentWidth;
  for (const [lineIndex, line] of lines.entries()) {
    if (!line.trim()) continue;
    const indent = /^[ \t]*/.exec(line)[0];
    const text = line.slice(indent.length).trimEnd().replace(/^(?:[-*+]|\d+[.)])(?:[ \t]+|$)/, "").trim();
    if (!text) throw new Error(`Line ${lineIndex + 1} needs text after its bullet.`);
    if (nodes.length === MAX_NODES) throw new Error(`An outline can contain at most ${MAX_NODES} nodes.`);

    let depth = 0;
    if (indent) {
      const style = indent[0];
      if (!nodes.length || / \t|\t /.test(indent) || (indentStyle && indentStyle !== style)) {
        throw new Error(`Inconsistent indentation on line ${lineIndex + 1}.`);
      }
      indentStyle ??= style;
      indentWidth ??= style === "\t" ? 1 : indent.length;
      depth = indent.length / indentWidth;
      if (!Number.isInteger(depth) || depth > levels.length) {
        throw new Error(`Inconsistent indentation on line ${lineIndex + 1}.`);
      }
    }

    const parent = depth ? levels[depth - 1] : null;
    const index = nodes.length;
    nodes.push({
      text,
      x: depth * (CARD_WIDTH + COLUMN_GAP),
      y: 0,
      w: CARD_WIDTH,
      h: CARD_HEIGHT,
      parent,
    });
    levels[depth] = index;
    levels.length = depth + 1;
  }
  if (!nodes.length) throw new Error("Enter at least one outline item.");

  const children = nodes.map(() => []);
  const roots = [];
  for (const [index, node] of nodes.entries()) {
    if (node.parent === null) roots.push(index);
    else children[node.parent].push(index);
  }

  let nextRow = 0;
  function place(index) {
    const branch = children[index];
    if (!branch.length) {
      nodes[index].y = nextRow;
      nextRow += CARD_HEIGHT + ROW_GAP;
      return;
    }
    branch.forEach(place);
    nodes[index].y = (nodes[branch[0]].y + nodes[branch.at(-1)].y) / 2;
  }
  roots.forEach(place);
  return nodes;
}
