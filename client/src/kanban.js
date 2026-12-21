// Kanban cards: columns and cards live in props with stable ids so edits made
// at the same time address the same column or card instead of array positions.
import { el } from "./core.js";

export const KANBAN_COLORS = ["plain", "blue", "green", "yellow", "pink", "purple"];

let serial = 0;
export const kanbanId = (prefix = "kb") =>
  `${prefix}_${Date.now().toString(36)}${(serial++).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

const clone = (value) => structuredClone(value);

export function normalizeKanban(props = {}) {
  const next = clone(props ?? {});
  next.columns = Array.isArray(next.columns) ? next.columns : [];
  next.columns = next.columns.map((column) => {
    const col = { ...column };
    col.id ||= kanbanId("col");
    col.title = typeof col.title === "string" ? col.title : "Column";
    col.color = KANBAN_COLORS.includes(col.color) ? col.color : "plain";
    col.cards = Array.isArray(col.cards)
      ? col.cards.map((card) => ({
          ...card,
          id: card.id || kanbanId("card"),
          text: typeof card.text === "string" ? card.text : String(card.text ?? ""),
          done: Boolean(card.done),
          color: KANBAN_COLORS.includes(card.color) ? card.color : "plain",
        }))
      : [];
    return col;
  });
  return next;
}

export function defaultKanbanProps() {
  return normalizeKanban({
    columns: [
      {
        id: "col_backlog",
        title: "Backlog",
        color: "blue",
        cards: [
          { id: "card_collect", text: "Collect ideas", done: false, color: "plain" },
          { id: "card_priorities", text: "Pick the priorities", done: false, color: "plain" },
        ],
      },
      {
        id: "col_doing",
        title: "In progress",
        color: "yellow",
        cards: [{ id: "card_draft", text: "Draft the first version", done: false, color: "plain" }],
      },
      {
        id: "col_done",
        title: "Done",
        color: "green",
        cards: [{ id: "card_goal", text: "Agree on the goal", done: true, color: "plain" }],
      },
    ],
  });
}

export function kanbanText(props) {
  const board = normalizeKanban(props);
  const lines = [];
  for (const column of board.columns) {
    const done = column.cards.filter((card) => card.done).length;
    lines.push(`${column.title || "Untitled column"} (${done}/${column.cards.length} done)`);
    for (const card of column.cards) lines.push(`- [${card.done ? "x" : " "}] ${(card.text || "Untitled card").replaceAll("\n", "\n  ")}`);
  }
  return lines.join("\n");
}

export function doneCount(props) {
  const board = normalizeKanban(props);
  let done = 0;
  let total = 0;
  for (const column of board.columns) {
    for (const card of column.cards) {
      total += 1;
      if (card.done) done += 1;
    }
  }
  return { done, total };
}

export function columnDoneCount(column) {
  const cards = column?.cards ?? [];
  return { done: cards.filter((card) => card.done).length, total: cards.length };
}

const nextColor = (current) => KANBAN_COLORS[(KANBAN_COLORS.indexOf(current) + 1) % KANBAN_COLORS.length];

export function addColumn(props, title = "New column", color) {
  const board = normalizeKanban(props);
  const id = kanbanId("col");
  board.columns.push({
    id,
    title,
    color: KANBAN_COLORS.includes(color) ? color : KANBAN_COLORS[(board.columns.length + 1) % KANBAN_COLORS.length],
    cards: [],
  });
  return { props: board, id };
}

export function removeColumn(props, colId) {
  const board = normalizeKanban(props);
  board.columns = board.columns.filter((column) => column.id !== colId);
  return board;
}

export function renameColumn(props, colId, title) {
  const board = normalizeKanban(props);
  const column = board.columns.find((item) => item.id === colId);
  if (column) column.title = String(title ?? "");
  return board;
}

export function setColumnColor(props, colId, color) {
  const board = normalizeKanban(props);
  const column = board.columns.find((item) => item.id === colId);
  if (column) column.color = KANBAN_COLORS.includes(color) ? color : nextColor(column.color);
  return board;
}

export function cycleColumnColor(props, colId) {
  const board = normalizeKanban(props);
  const column = board.columns.find((item) => item.id === colId);
  if (column) column.color = nextColor(column.color);
  return board;
}

export function moveColumn(props, colId, toIndex) {
  const board = normalizeKanban(props);
  const from = board.columns.findIndex((column) => column.id === colId);
  if (from < 0) return board;
  const [column] = board.columns.splice(from, 1);
  const index = Math.max(0, Math.min(board.columns.length, Math.trunc(toIndex)));
  board.columns.splice(index, 0, column);
  return board;
}

export function addCard(props, colId, text = "") {
  const board = normalizeKanban(props);
  const column = board.columns.find((item) => item.id === colId);
  if (!column) return { props: board, id: null };
  const id = kanbanId("card");
  column.cards.push({ id, text, done: false, color: "plain" });
  return { props: board, id };
}

export function removeCard(props, cardId) {
  const board = normalizeKanban(props);
  for (const column of board.columns) column.cards = column.cards.filter((card) => card.id !== cardId);
  return board;
}

function findCard(board, cardId) {
  for (let colIndex = 0; colIndex < board.columns.length; colIndex += 1) {
    const column = board.columns[colIndex];
    const cardIndex = column.cards.findIndex((card) => card.id === cardId);
    if (cardIndex >= 0) return { colIndex, cardIndex, column, card: column.cards[cardIndex] };
  }
  return null;
}

export function locateCard(props, cardId) {
  return findCard(normalizeKanban(props), cardId);
}

export function setCardText(props, cardId, text) {
  const board = normalizeKanban(props);
  const found = findCard(board, cardId);
  if (found) found.card.text = String(text ?? "");
  return board;
}

export function toggleCardDone(props, cardId, done) {
  const board = normalizeKanban(props);
  const found = findCard(board, cardId);
  if (found) found.card.done = done === undefined ? !found.card.done : Boolean(done);
  return board;
}

export function cycleCardColor(props, cardId) {
  const board = normalizeKanban(props);
  const found = findCard(board, cardId);
  if (found) found.card.color = nextColor(found.card.color);
  return board;
}

/** Move a card by its stable id. `toIndex` is in the destination after removal. */
export function moveCard(props, cardId, toColId, toIndex = Infinity) {
  const board = normalizeKanban(props);
  const found = findCard(board, cardId);
  if (!found) return board;
  const target = board.columns.find((column) => column.id === toColId);
  if (!target) return board;
  const [card] = found.column.cards.splice(found.cardIndex, 1);
  const index = Number.isFinite(toIndex) ? Math.max(0, Math.min(target.cards.length, Math.trunc(toIndex))) : target.cards.length;
  target.cards.splice(index, 0, card);
  return board;
}

/** Move a card to the previous (-1) or next (+1) column. Returns new props, or null at an edge or for an unknown card. */
export function shiftCardColumn(props, cardId, direction) {
  const board = normalizeKanban(props);
  const found = findCard(board, cardId);
  if (!found) return null;
  const target = board.columns[found.colIndex + direction];
  if (!target) return null;
  return moveCard(board, cardId, target.id);
}

// ------------------------------------------------------------------- card UI

export function kanbanCard(api) {
  const save = (id, props, opts) => api.updateProps(id, props, kanbanText(props), opts);
  const editable = () => api.canEdit?.() !== false;

  const current = (node) => api.object(node.dataset.id);

  const commitCardText = (node, cardId, value) => {
    const obj = current(node);
    if (!obj) return;
    const before = locateCard(obj.props, cardId)?.card?.text ?? "";
    if (before === value) return;
    save(obj.id, setCardText(obj.props, cardId, value));
  };

  const commitColumnTitle = (node, colId, value) => {
    const obj = current(node);
    if (!obj) return;
    const before = obj.props?.columns?.find((column) => column.id === colId)?.title ?? "";
    if (before === value) return;
    save(obj.id, renameColumn(obj.props, colId, value));
  };

  const dropCard = (node, colId, beforeCardId, afterCardId) => {
    const obj = current(node);
    const drag = node._drag;
    if (!obj || !drag || drag.kind !== "card") return;
    const board = normalizeKanban(obj.props);
    const source = locateCard(board, drag.cardId);
    const target = board.columns.find((column) => column.id === colId);
    if (!source || !target) return;
    let index = target.cards.length;
    if (beforeCardId && beforeCardId !== drag.cardId) {
      const at = target.cards.findIndex((card) => card.id === beforeCardId);
      if (at >= 0) index = at;
    } else if (afterCardId && afterCardId !== drag.cardId) {
      const at = target.cards.findIndex((card) => card.id === afterCardId);
      if (at >= 0) index = at + 1;
    } else if (beforeCardId === drag.cardId || afterCardId === drag.cardId) {
      return;
    }
    const sameColumn = source.column.id === target.id;
    if (sameColumn && source.cardIndex < index) index -= 1;
    const afterRemoval = target.cards.length - (sameColumn ? 1 : 0);
    index = Math.max(0, Math.min(afterRemoval, index));
    save(obj.id, moveCard(obj.props, drag.cardId, colId, index));
    api.select([obj.id]);
  };

  const dropColumn = (node, targetColId, before) => {
    const obj = current(node);
    const drag = node._drag;
    if (!obj || !drag || drag.kind !== "column") return;
    const board = normalizeKanban(obj.props);
    const sourceIndex = board.columns.findIndex((column) => column.id === drag.colId);
    const targetIndex = board.columns.findIndex((column) => column.id === targetColId);
    if (sourceIndex < 0 || targetIndex < 0 || drag.colId === targetColId) return;
    let desired = before ? targetIndex : targetIndex + 1;
    if (sourceIndex < desired) desired -= 1;
    desired = Math.max(0, Math.min(board.columns.length - 1, desired));
    save(obj.id, moveColumn(obj.props, drag.colId, desired));
    api.select([obj.id]);
  };

  const grow = (area) => {
    if (!area) return;
    area.style.height = "auto";
    area.style.height = `${Math.max(32, area.scrollHeight)}px`;
  };

  // Measure all fields first: a change in between would lay out the board again for each.
  const shown = (node) => {
    const areas = [...node.querySelectorAll(".kb-card-text")];
    for (const area of areas) area.style.height = "auto";
    const heights = areas.map((area) => area.scrollHeight);
    areas.forEach((area, i) => { area.style.height = `${Math.max(32, heights[i])}px`; });
  };

  const build = (node) => {
    node.addEventListener("pointerdown", (event) => {
      if (event.target.closest(".kb-col, .kb-top button, .kb-top input, .kb-card, .kb-grip")) event.stopPropagation();
    });
    node.addEventListener("focusin", () => node.classList.add("editing"));
    node.addEventListener("focusout", () => {
      if (!node.contains(document.activeElement)) node.classList.remove("editing");
    });
    node.addEventListener("dblclick", (event) => {
      if (event.target.closest("input, textarea, button")) event.stopPropagation();
    });

    node.addEventListener("click", (event) => {
      const button = event.target.closest("[data-kact]");
      if (!button) return;
      if (!editable()) return;
      event.stopPropagation();
      const obj = current(node);
      if (!obj) return;
      const act = button.dataset.kact;
      const colId = button.dataset.col;
      if (act === "add-column") {
        const made = addColumn(obj.props);
        save(obj.id, made.props);
      } else if (act === "add-card") {
        const made = addCard(obj.props, colId, "");
        save(obj.id, made.props);
        queueMicrotask(() => {
          const area = node.querySelector(`[data-key="card-${made.id}"]`);
          area?.focus();
        });
      } else if (act === "col-remove") {
        save(obj.id, removeColumn(obj.props, colId));
      } else if (act === "col-color") {
        save(obj.id, cycleColumnColor(obj.props, colId));
      } else if (act === "col-left" || act === "col-right") {
        const index = (obj.props?.columns ?? []).findIndex((column) => column.id === colId);
        if (index >= 0) save(obj.id, moveColumn(obj.props, colId, index + (act === "col-left" ? -1 : 1)));
      } else if (act === "card-done") {
        save(obj.id, toggleCardDone(obj.props, button.dataset.card));
      } else if (act === "card-color") {
        save(obj.id, cycleCardColor(obj.props, button.dataset.card));
      } else if (act === "card-remove") {
        save(obj.id, removeCard(obj.props, button.dataset.card));
      } else if (act === "card-left" || act === "card-right") {
        const next = shiftCardColumn(obj.props, button.dataset.card, act === "card-left" ? -1 : 1);
        if (next) save(obj.id, next);
      }
    });

    node.addEventListener("change", (event) => {
      const input = event.target.closest("input, textarea");
      if (!input || !editable()) return;
      if (input.classList.contains("kb-col-title")) commitColumnTitle(node, input.dataset.col, input.value);
      else if (input.classList.contains("kb-card-text")) commitCardText(node, input.dataset.card, input.value);
    });
    node.addEventListener("input", (event) => {
      const area = event.target.closest(".kb-card-text");
      if (area) grow(area);
    });

    node.addEventListener("keydown", (event) => {
      const input = event.target.closest("input, textarea");
      if (!input || !editable()) return;
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        input.blur();
      } else if (event.key === "Escape") {
        event.preventDefault();
        // Back to what is saved, so leaving the field changes nothing.
        const props = current(node)?.props;
        input.value = (input.classList.contains("kb-col-title")
          ? props?.columns?.find((column) => column.id === input.dataset.col)?.title
          : locateCard(props, input.dataset.card)?.card?.text) ?? "";
        input.blur();
      }
    });

    node.addEventListener("dragstart", (event) => {
      if (!editable()) return;
      const grip = event.target.closest("[data-kdrag='col']");
      if (grip) {
        const colEl = grip.closest(".kb-col");
        node._drag = { kind: "column", colId: colEl?.dataset.col, objectId: node.dataset.id };
        event.dataTransfer?.setData("text/x-quanta-kcolumn", node._drag.colId ?? "");
        if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
        return;
      }
      const cardEl = event.target.closest(".kb-card");
      if (cardEl) {
        node._drag = { kind: "card", cardId: cardEl.dataset.card, objectId: node.dataset.id };
        event.dataTransfer?.setData("text/x-quanta-kcard", cardEl.dataset.card ?? "");
        if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
      }
    });
    node.addEventListener("dragend", () => {
      node._drag = null;
      for (const el of node.querySelectorAll(".drop-before, .drop-after, .kb-col.drop")) el.classList.remove("drop-before", "drop-after", "drop");
    });
    node.addEventListener("dragover", (event) => {
      if (!node._drag || node._drag.objectId !== node.dataset.id) return;
      const colEl = event.target.closest(".kb-col");
      if (!colEl) return;
      const targetCol = colEl.dataset.col;
      if (node._drag.kind === "column") {
        if (node._drag.colId === targetCol) return;
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
        const rect = colEl.getBoundingClientRect();
        const before = event.clientX < rect.left + rect.width / 2;
        for (const other of node.querySelectorAll(".kb-col.drop")) other.classList.remove("drop");
        colEl.classList.add("drop");
        colEl.dataset.dropSide = before ? "before" : "after";
        return;
      }
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
      for (const other of node.querySelectorAll(".kb-card.drop-before, .kb-card.drop-after")) other.classList.remove("drop-before", "drop-after");
      const cardEl = event.target.closest(".kb-card");
      if (cardEl && cardEl.dataset.card !== node._drag.cardId) {
        const rect = cardEl.getBoundingClientRect();
        const before = event.clientY < rect.top + rect.height / 2;
        cardEl.classList.add(before ? "drop-before" : "drop-after");
        cardEl.dataset.dropSide = before ? "before" : "after";
      } else {
        colEl.classList.add("drop");
      }
    });
    node.addEventListener("drop", (event) => {
      if (!node._drag || node._drag.objectId !== node.dataset.id) return;
      const colEl = event.target.closest(".kb-col");
      if (!colEl) return;
      event.preventDefault();
      event.stopPropagation();
      const targetCol = colEl.dataset.col;
      if (node._drag.kind === "column") {
        const before = colEl.dataset.dropSide !== "after";
        dropColumn(node, targetCol, before);
        return;
      }
      const cardEl = event.target.closest(".kb-card");
      if (cardEl?.dataset.card === node._drag.cardId) return;
      let beforeCardId = null;
      let afterCardId = null;
      if (cardEl && cardEl.dataset.card !== node._drag.cardId) {
        if (cardEl.dataset.dropSide === "after") afterCardId = cardEl.dataset.card;
        else beforeCardId = cardEl.dataset.card;
      }
      dropCard(node, targetCol, beforeCardId, afterCardId);
    });
  };

  const render = (node, obj) => {
    const board = normalizeKanban(obj.props);
    node.dataset.kb = "1";
    const active = document.activeElement;
    const activeKey = active && node.contains(active) ? active.dataset?.key : null;
    const activeValue = activeKey && "value" in active ? active.value : null;
    const selection = activeKey && typeof active.selectionStart === "number" ? [active.selectionStart, active.selectionEnd] : null;
    let committed = null;
    if (activeKey && node._lastObj) {
      if (active.classList.contains("kb-card-text")) {
        committed = locateCard(node._lastObj.props, active.dataset.card)?.card?.text ?? "";
      } else if (active.dataset.col) {
        committed = node._lastObj.props?.columns?.find((column) => column.id === active.dataset.col)?.title ?? "";
      }
    }
    const dirty = activeValue != null && activeValue !== committed;
    const total = doneCount(board);
    const canEditNow = editable();
    const top = el("header", { class: "kb-top" }, [
      el("span", { class: "kb-progress", text: `${total.done} of ${total.total} done` }),
      ...(canEditNow ? [el("button", { class: "kb-add-col", type: "button", "data-kact": "add-column", text: "+ Column", "aria-label": "Add column" })] : []),
    ]);
    const columns = el(
      "div",
      { class: "kb-cols" },
      board.columns.map((column, colIndex) => {
        const counts = columnDoneCount(column);
        const prevColumn = board.columns[colIndex - 1];
        const nextColumn = board.columns[colIndex + 1];
        const title = el("input", {
          class: "kb-col-title",
          value: column.title,
          placeholder: "Column title",
          maxlength: "80",
          spellcheck: "false",
          "aria-label": `Column title: ${column.title || "Untitled"}`,
          readonly: !canEditNow || undefined,
          dataset: { key: `col-${column.id}`, col: column.id },
        });
        const head = el("header", { class: "kb-col-head" }, [
          ...(canEditNow ? [el("span", { class: "kb-grip", draggable: "true", "data-kdrag": "col", title: "Drag to reorder column", "aria-hidden": "true", text: "⋮⋮" })] : []),
          title,
          el("span", { class: "kb-col-count", text: `${counts.done}/${counts.total}` }),
          ...(canEditNow ? [el("div", { class: "kb-col-tools" }, [
            el("button", { class: "kb-tool kb-color", type: "button", "data-kact": "col-color", "data-col": column.id, title: "Change column colour", "aria-label": `Change colour of ${column.title || "column"}`, dataset: { color: column.color } }),
            el("button", { class: "kb-tool", type: "button", "data-kact": "col-left", "data-col": column.id, title: "Move column left", "aria-label": `Move ${column.title || "column"} left`, text: "‹" }),
            el("button", { class: "kb-tool", type: "button", "data-kact": "col-right", "data-col": column.id, title: "Move column right", "aria-label": `Move ${column.title || "column"} right`, text: "›" }),
            el("button", { class: "kb-tool", type: "button", "data-kact": "col-remove", "data-col": column.id, title: "Remove column", "aria-label": `Remove ${column.title || "column"}`, text: "×" }),
          ])] : []),
        ]);
        const cards = el(
          "div",
          { class: "kb-cards" },
          column.cards.map((card) => {
            const area = el("textarea", {
              class: "kb-card-text",
              rows: "2",
              placeholder: "Card text",
              spellcheck: "true",
              "aria-label": `Card: ${card.text || "Untitled"}`,
              readonly: !canEditNow || undefined,
              dataset: { key: `card-${card.id}`, card: card.id },
            });
            area.textContent = card.text;
            area.value = card.text;
            return el("article", { class: "kb-card", draggable: canEditNow ? "true" : "false", dataset: { card: card.id, color: card.color } }, [
              canEditNow
                ? el("button", { class: `kb-check${card.done ? " on" : ""}`, type: "button", "data-kact": "card-done", "data-card": card.id, "aria-pressed": String(card.done), title: card.done ? "Mark as not done" : "Mark as done", "aria-label": `${card.done ? "Mark as not done" : "Mark as done"}: ${card.text || "Untitled"}`, text: "✓" })
                : el("span", { class: `kb-check${card.done ? " on" : ""}`, "aria-hidden": "true", text: "✓" }),
              area,
              ...(canEditNow ? [
                el("button", { class: "kb-tool kb-color", type: "button", "data-kact": "card-color", "data-card": card.id, title: "Change card colour", "aria-label": `Change colour of ${card.text || "card"}`, dataset: { color: card.color } }),
                ...(prevColumn ? [el("button", { class: "kb-tool", type: "button", "data-kact": "card-left", "data-card": card.id, title: `Move to ${prevColumn.title || "previous column"}`, "aria-label": `Move ${card.text || "card"} to ${prevColumn.title || "previous column"}`, text: "‹" })] : []),
                ...(nextColumn ? [el("button", { class: "kb-tool", type: "button", "data-kact": "card-right", "data-card": card.id, title: `Move to ${nextColumn.title || "next column"}`, "aria-label": `Move ${card.text || "card"} to ${nextColumn.title || "next column"}`, text: "›" })] : []),
                el("button", { class: "kb-tool", type: "button", "data-kact": "card-remove", "data-card": card.id, title: "Remove card", "aria-label": `Remove ${card.text || "card"}`, text: "×" }),
              ] : []),
            ]);
          }),
        );
        return el("section", { class: "kb-col", dataset: { col: column.id, color: column.color } }, [
          head,
          cards,
          ...(canEditNow ? [el("button", { class: "kb-add-card", type: "button", "data-kact": "add-card", "data-col": column.id, text: "+ Card", "aria-label": `Add card to ${column.title || "column"}` })] : []),
        ]);
      }),
    );
    node.replaceChildren(top, columns);
    node._lastObj = obj;
    if (activeKey) {
      const restored = node.querySelector(`[data-key="${activeKey}"]`);
      if (restored) {
        if (dirty && activeValue != null && "value" in restored) restored.value = activeValue;
        restored.focus?.();
        if (selection && typeof restored.setSelectionRange === "function" && typeof restored.type !== "hidden") {
          try { restored.setSelectionRange(selection[0], selection[1]); } catch { /* not a text field */ }
        }
      }
    }
    if (!node._away) shown(node);
  };

  return { build, render, shown, edit: () => {} };
}
