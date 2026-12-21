const SVG = "http://www.w3.org/2000/svg";

function svgElement(tag, attributes = {}) {
  const element = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  return element;
}

function branchPath(parent, child) {
  const px = parent.x + parent.w / 2, py = parent.y + parent.h / 2;
  const cx = child.x + child.w / 2, cy = child.y + child.h / 2;
  if (Math.abs(cx - px) / (parent.w + child.w) >= Math.abs(cy - py) / (parent.h + child.h)) {
    const direction = Math.sign(cx - px);
    const start = px + direction * parent.w / 2, end = cx - direction * child.w / 2;
    const middle = (start + end) / 2;
    return `M ${start} ${py} C ${middle} ${py}, ${middle} ${cy}, ${end} ${cy}`;
  }
  const direction = Math.sign(cy - py);
  const start = py + direction * parent.h / 2, end = cy - direction * child.h / 2;
  const middle = (start + end) / 2;
  return `M ${px} ${start} C ${px} ${middle}, ${cx} ${middle}, ${cx} ${end}`;
}

export function renderOutlinePreview(container, nodes) {
  container.replaceChildren();
  if (!nodes.length) return;

  const left = Math.min(...nodes.map((node) => node.x));
  const top = Math.min(...nodes.map((node) => node.y));
  const width = Math.max(...nodes.map((node) => node.x + node.w)) - left;
  const height = Math.max(...nodes.map((node) => node.y + node.h)) - top;
  const padding = Math.max(12, Math.max(width, height) * 0.045);
  const root = nodes.find((node) => node.parent == null);
  const svg = svgElement("svg", {
    viewBox: `${left - padding} ${top - padding} ${width + 2 * padding} ${height + 2 * padding}`,
    role: "img",
    "aria-label": `Mind map preview with ${nodes.length} ${nodes.length === 1 ? "topic" : "topics"}${root?.text ? `, centered on ${root.text}` : ""}`,
  });
  const branches = svgElement("g", { class: "outline-preview-branches" });
  const topics = svgElement("g");
  for (const node of nodes) {
    const parent = nodes[node.parent];
    if (parent) branches.append(svgElement("path", { d: branchPath(parent, node), "vector-effect": "non-scaling-stroke" }));

    const topic = svgElement("g", { class: node.parent == null ? "outline-preview-root" : "outline-preview-topic" });
    const caption = svgElement("title");
    caption.textContent = node.text;
    const radius = Math.min(node.h * 0.24, 12);
    const lineWidth = Math.min(node.w * 0.68, Math.max(node.w * 0.24, node.text.length * node.h * 0.15));
    topic.append(
      caption,
      svgElement("rect", { x: node.x, y: node.y, width: node.w, height: node.h, rx: radius, "vector-effect": "non-scaling-stroke" }),
      svgElement("path", {
        d: `M ${node.x + (node.w - lineWidth) / 2} ${node.y + node.h / 2} h ${lineWidth}`,
        "vector-effect": "non-scaling-stroke",
      }),
    );
    topics.append(topic);
  }
  svg.append(branches, topics);
  container.replaceChildren(svg);
}
