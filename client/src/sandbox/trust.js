// Which code-card texts this person has written or agreed to run, per board.
// On a shared board anyone in the room can change a card, and the card's
// `author` is only what a peer said, so trust follows the exact text: typing
// in a card trusts the result, and a peer's edit leaves it untrusted until the
// person confirms. SHA-256 digests are kept, not the code (except, without
// SubtleCrypto, short code itself).
const MAX_CARDS = 2000;

async function digest(text) {
  const value = String(text ?? "");
  const subtle = globalThis.crypto?.subtle;
  // Without a secure context there is no SubtleCrypto; keep short code itself
  // rather than a weak hash a peer could collide with. Longer code asks each time.
  if (!subtle) return value.length <= 20000 ? `text:${value}` : null;
  const bytes = await subtle.digest("SHA-256", new TextEncoder().encode(value));
  return `sha256:${[...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** storage: something with getItem/setItem (localStorage), key: where to keep it. */
export function createTrust(storage, key) {
  const read = () => {
    try {
      const saved = JSON.parse(storage?.getItem(key) ?? "null");
      return { cards: saved?.cards ?? {}, shared: saved?.shared ?? {} };
    } catch {
      return { cards: {}, shared: {} };
    }
  };
  const write = (data) => {
    const ids = Object.keys(data.cards);
    // Oldest first, as inserted; forgetting one only means asking again.
    for (const id of ids.slice(0, Math.max(0, ids.length - MAX_CARDS))) delete data.cards[id];
    try { storage?.setItem(key, JSON.stringify(data)); } catch { /* full or blocked: ask again next time */ }
  };
  // Writes queue behind one another so a run right after typing sees the typing.
  let queue = Promise.resolve();
  const later = (fn) => (queue = queue.then(fn, fn));

  return {
    /** The person wrote this text (or agreed to run it) on this card. */
    trust: (boardId, cardId, text) => later(async () => {
      const hash = await digest(text);
      const data = read();
      const card = `${boardId}/${cardId}`;
      delete data.cards[card];
      if (hash) data.cards[card] = hash;
      write(data);
    }),
    trusted: (boardId, cardId, text) => later(async () => {
      const hash = await digest(text);
      return Boolean(hash) && read().cards[`${boardId}/${cardId}`] === hash;
    }),
    /** A board other people have written to: its cards need confirmation. */
    markShared: (boardId) => {
      const data = read();
      if (data.shared[boardId]) return;
      data.shared[boardId] = Date.now();
      write(data);
    },
    isShared: (boardId) => Boolean(read().shared[boardId]),
  };
}
