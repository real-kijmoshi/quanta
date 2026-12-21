export function flashcardData(card) {
  const [first = "", ...rest] = (card.text || "").trim().split("\n");
  return { question: first.replace(/^\*\*|\*\*$/g, "").replace(/^#+\s*/, ""), answer: rest.join("\n").trim() };
}
