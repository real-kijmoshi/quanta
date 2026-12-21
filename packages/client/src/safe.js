// Values stored on a card come from anyone with an edit link, through the API as well as
// the app. They pass here before they become part of SVG markup or a link.

const COLOR = /^(?:#[0-9a-f]{3,8}|[a-z]{3,24}|var\(--[a-z0-9-]+\)|(?:rgb|hsl)a?\([\d.,%/ ]+\))$/i;

/** A CSS colour, or the fallback for anything else. */
export const safeColor = (value, fallback) => (typeof value === "string" && COLOR.test(value) ? value : fallback);

/** A number within reason, or the fallback. */
export const safeNumber = (value, fallback, max = 200) => (typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(0, value)) : fallback);
