// One rule for colour and symbols across the CLI.
// NO_COLOR counts when it is set to anything but an empty string (no-color.org).
export const noColor = (env = process.env) => Boolean(env.NO_COLOR) || env.TERM === "dumb";
export const useColor = (stream = process.stdout, env = process.env) => Boolean(stream.isTTY) && !noColor(env);

const UNICODE = { brand: "◆", ok: "✓", fail: "✗", arrow: "→", more: "…" };
const ASCII = { brand: "*", ok: "[ok]", fail: "[x]", arrow: "->", more: "..." };
/** Terminals get symbols; pipes and log files get plain ASCII. */
export const glyphs = (stream = process.stdout) => stream.isTTY ? UNICODE : ASCII;
