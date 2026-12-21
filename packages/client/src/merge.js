// Three-way merge of one card: put the change from `base` to `mine` on top of `theirs`.
// Parts only one person changed are all kept; where both changed the same part, theirs stays.
// Rows, columns and cards are matched by their id, never by position.

const plain = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

export function same(a, b) {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((item, i) => same(item, b[i]));
  if (!plain(a) || !plain(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && same(a[key], b[key]));
}

const keyed = (list) => Array.isArray(list)
  && list.every((item) => plain(item) && typeof item.id === "string")
  && new Set(list.map((item) => item.id)).size === list.length;

function mergeLists(base, mine, theirs) {
  const [inBase, inMine, inTheirs] = [base, mine, theirs].map((list) => new Map(list.map((item) => [item.id, item])));
  const shared = (list) => list.map((item) => item.id).filter((id) => inBase.has(id) && inMine.has(id) && inTheirs.has(id));
  // Their order, unless only I rearranged the list. Anything else would have two clients
  // trade their own orders forever.
  const mineOnly = same(shared(theirs), shared(base)) && !same(shared(mine), shared(base));
  const [spine, other] = mineOnly ? [mine, theirs] : [theirs, mine];
  const order = spine.map((item) => item.id);
  other.forEach((item, i) => {
    if (order.includes(item.id)) return;
    const after = other.slice(0, i).findLast((earlier) => order.includes(earlier.id));
    order.splice(after ? order.indexOf(after.id) + 1 : 0, 0, item.id);
  });
  return order.map((id) => merge(inBase.get(id), inMine.get(id), inTheirs.get(id))).filter((item) => item !== undefined);
}

function merge(base, mine, theirs) {
  if (same(mine, base)) return theirs;
  if (same(theirs, base)) return mine;
  if (plain(base) && plain(mine) && plain(theirs)) {
    const out = {};
    for (const key of new Set([...Object.keys(theirs), ...Object.keys(mine)])) {
      const value = merge(base[key], mine[key], theirs[key]);
      if (value !== undefined) out[key] = value;
    }
    return out;
  }
  if (keyed(base) && keyed(mine) && keyed(theirs)) return mergeLists(base, mine, theirs);
  return theirs;
}

/** A kanban card can move to another column while somebody edits it: keep one, with both changes. */
function settleCards(base, mine, theirs, merged) {
  const places = (props) => {
    const found = new Map();
    for (const column of props?.columns ?? []) for (const card of column.cards ?? []) found.set(card.id, { column: column.id, card });
    return found;
  };
  const [was, my, their] = [base, mine, theirs].map(places);
  const home = new Map();
  for (const column of merged.columns) {
    for (const card of column.cards ?? []) {
      const here = home.get(card.id);
      if (here === undefined || here === was.get(card.id)?.column) home.set(card.id, column.id);
    }
  }
  return {
    ...merged,
    columns: merged.columns.map((column) => ({
      ...column,
      cards: (column.cards ?? []).filter((card) => home.get(card.id) === column.id)
        .map((card) => merge(was.get(card.id)?.card, my.get(card.id)?.card, their.get(card.id)?.card) ?? card),
    })),
  };
}

const PLACE = ["x", "y", "w", "h"];

/** Merge whole cards. Position and size count as one thing, so a card never lands halfway. */
export function mergeCard(base, mine, theirs) {
  const merged = merge({ ...base, updatedAt: 0 }, { ...mine, updatedAt: 0 }, { ...theirs, updatedAt: 0 });
  const place = (card) => PLACE.map((key) => card[key]);
  const from = same(place(theirs), place(base)) ? mine : theirs;
  const out = { ...merged, updatedAt: theirs.updatedAt };
  for (const key of PLACE) if (key in from) out[key] = from[key];
  if (out.type === "kanban" && Array.isArray(out.props?.columns)) out.props = settleCards(base.props, mine.props, theirs.props, out.props);
  return out;
}
