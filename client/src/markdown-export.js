const textOf = (value) => String(value ?? "").replace(/\r\n?/g, "\n");
const escapeHtml = (text) => text.replace(/</g, "&lt;");
const headingText = (text) => escapeHtml(textOf(text).replace(/\s+/g, " ").trim())
  .replace(/[\\`*_{}\[\]#~!>]/g, "\\$&");

function codeBlock(source, language = "") {
  const ticks = source.match(/`+/g) ?? [];
  const fence = "`".repeat(ticks.reduce((length, run) => Math.max(length, run.length + 1), 3));
  const tag = /^[a-z0-9_+-]+$/i.test(language) ? language : "";
  return `${fence}${tag}\n${source}${source.endsWith("\n") ? "" : "\n"}${fence}`;
}

function markdownLine(line, depth) {
  const source = line.replace(/^ {0,3}(#{1,6})[ \t]+/, (_, marks) =>
    "#".repeat(Math.min(6, marks.length + depth - 1)) + " ");
  // Keep the HTTP(S) links Quanta renders. Treat other brackets as text, except
  // for task markers. Images and reference definitions must not load assets.
  return source.replace(/!\[|\[([^\[\]\\]+)\]\((https?:\/\/[^\s()<>\\]+)\)|\[(?!(?: |x|X)\]\s)|</gi,
    (match, label, url) => {
      if (url) return `[${escapeHtml(label)}](${url})`;
      if (match === "![") return "!&#91;";
      return match === "<" ? "&lt;" : "&#91;";
    });
}

function richText(source, depth) {
  const output = [];
  const lines = source.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const fence = /^\s*(`{3,})([^`]*)$/.exec(lines[index]);
    if (!fence) {
      output.push(markdownLine(lines[index], depth).replace(/^( {0,3})(~{3,})/, "$1\\$2"));
      continue;
    }
    const body = [];
    index += 1;
    const close = new RegExp("^\\s*`{" + fence[1].length + ",}\\s*$");
    while (index < lines.length && !close.test(lines[index])) {
      body.push(lines[index++]);
    }
    output.push("", codeBlock(body.join("\n"), fence[2].trim()), "");
  }
  return output.join("\n").trim();
}

function contains(frame, item) {
  return frame.w > 0 && frame.h > 0 && item.w >= 0 && item.h >= 0
    && item.x >= frame.x && item.y >= frame.y
    && item.x + item.w <= frame.x + frame.w && item.y + item.h <= frame.y + frame.h
    && (item.type !== "frame" || frame.w > item.w || frame.h > item.h);
}

/** Export the readable contents of a board without requiring a browser or assets. */
export function boardMarkdown(board) {
  const items = Object.values(board?.objects ?? {}).filter(Boolean).sort((a, b) =>
    (a.y ?? 0) - (b.y ?? 0) || (a.x ?? 0) - (b.x ?? 0) || String(a.id).localeCompare(String(b.id)));
  const frames = items.filter((item) => item.type === "frame")
    .sort((a, b) => a.w * a.h - b.w * b.h);
  const groups = new Map();
  for (const item of items) {
    const parent = frames.find((frame) => contains(frame, item));
    if (!groups.has(parent)) groups.set(parent, []);
    groups.get(parent).push(item);
  }

  const blocks = [`# ${headingText(board?.name) || "Untitled board"}`];
  function writeGroup(parent, depth) {
    for (const item of groups.get(parent) ?? []) {
      const source = textOf(item.text);
      if (item.type === "frame") {
        const name = headingText(source) || (item.props?.page ? "Page" : "Frame");
        blocks.push(`${"#".repeat(Math.min(depth, 6))} ${name}`);
        if (item.props?.pdfText) blocks.push(headingText(item.props.pdfText));
        writeGroup(item, depth + 1);
      } else if (source.trim()) {
        if (item.type === "text" || item.type === "note") blocks.push(richText(source, depth));
        if (item.type === "code") blocks.push(codeBlock(source, item.props?.lang ?? "javascript"));
        if (item.type === "math") blocks.push(`$$\n${source.trim().replace(/<(?=[a-z!/?])/gi, "\\lt{}")}\n$$`);
      }
    }
  }

  writeGroup(undefined, 2);
  return blocks.join("\n\n") + "\n";
}
