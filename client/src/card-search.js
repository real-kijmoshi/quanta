import { searchableObjectText } from "../../shared/content-search.js";

// Keep the index local to one palette session. A large PDF or transcript
// should not need joining and case folding on every keystroke.
export function indexCards(objects) {
  const entries = [];
  for (const obj of objects) {
    if (obj.type === "arrow" || obj.type === "frame") continue;
    const text = searchableObjectText(obj).replace(/\s+/g, " ").trim();
    if (text) entries.push({ id: obj.id, type: obj.type, text, lower: text.toLowerCase() });
  }
  return entries;
}

export function findCards(entries, words, limit = 6) {
  if (!words.length || limit <= 0) return [];
  const phrase = words.join(" ");
  const groups = [[], [], []];
  for (const entry of entries) {
    const phraseAt = entry.lower.indexOf(phrase);
    if (phraseAt < 0 && !words.every(word => entry.lower.includes(word))) continue;
    const group = groups[phraseAt === 0 ? 0 : phraseAt > 0 ? 1 : 2];
    if (group.length >= limit) continue;
    const at = phraseAt >= 0 ? phraseAt : entry.lower.indexOf(words[0]);
    const start = Math.max(0, at - 24);
    const label = (start ? "…" : "") + entry.text.slice(start, start + 120);
    group.push({ id: entry.id, type: entry.type, label });
    if (groups[0].length === limit) break;
  }
  return groups.flat().slice(0, limit);
}
