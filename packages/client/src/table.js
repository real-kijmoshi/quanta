// Table cards: rows and columns with stable ids inside props. Cells are keyed
// by row and column id, so adding, removing, resizing or pasting never depends
// on an array position that a concurrent edit may have shifted.
import { el } from "./core.js";

let serial = 0;
export const tableId = (prefix = "tb") =>
  `${prefix}_${Date.now().toString(36)}${(serial++).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

const clone = (value) => structuredClone(value);
export const MIN_COLUMN_WIDTH = 56;
const DEFAULT_COLUMN_WIDTH = 160;

export function normalizeTable(props = {}) {
  const next = clone(props ?? {});
  next.header = next.header !== false;
  next.columns = (Array.isArray(next.columns) ? next.columns : []).map((column) => ({
    ...column,
    id: column.id || tableId("col"),
    title: typeof column.title === "string" ? column.title : String(column.title ?? ""),
    width: Math.max(MIN_COLUMN_WIDTH, Number.isFinite(column.width) ? column.width : DEFAULT_COLUMN_WIDTH),
  }));
  const columnIds = next.columns.map((column) => column.id);
  next.rows = (Array.isArray(next.rows) ? next.rows : []).map((row) => {
    const cells = {};
    for (const colId of columnIds) cells[colId] = typeof row.cells?.[colId] === "string" ? row.cells[colId] : String(row.cells?.[colId] ?? "");
    return { id: row.id || tableId("row"), cells };
  });
  return next;
}

export function defaultTableProps() {
  const columns = [
    { id: "col_topic", title: "Topic", width: 160 },
    { id: "col_notes", title: "Notes", width: 180 },
    { id: "col_next", title: "Next step", width: 160 },
  ];
  return normalizeTable({
    header: true,
    columns,
    rows: [
      { id: "row_1", cells: {} },
      { id: "row_2", cells: {} },
      { id: "row_3", cells: {} },
    ],
  });
}

export function tableText(props) {
  const table = normalizeTable(props);
  const lines = [table.columns.map((column) => column.title || "Column").join("\t")];
  for (const row of table.rows) lines.push(table.columns.map((column) => row.cells[column.id] ?? "").join("\t"));
  return lines.join("\n");
}

export function addRow(props, afterRowId = null) {
  const table = normalizeTable(props);
  const id = tableId("row");
  const cells = Object.fromEntries(table.columns.map((column) => [column.id, ""]));
  const row = { id, cells };
  const at = afterRowId ? table.rows.findIndex((item) => item.id === afterRowId) : -1;
  if (at >= 0) table.rows.splice(at + 1, 0, row);
  else table.rows.push(row);
  return { props: table, id };
}

export function removeRow(props, rowId) {
  const table = normalizeTable(props);
  table.rows = table.rows.filter((row) => row.id !== rowId);
  return table;
}

export function addColumn(props, afterColId = null, title = null) {
  const table = normalizeTable(props);
  const id = tableId("col");
  const column = {
    id,
    title: title ?? `Column ${table.columns.length + 1}`,
    width: DEFAULT_COLUMN_WIDTH,
  };
  const at = afterColId ? table.columns.findIndex((item) => item.id === afterColId) : -1;
  if (at >= 0) table.columns.splice(at + 1, 0, column);
  else table.columns.push(column);
  for (const row of table.rows) row.cells[id] = "";
  return { props: table, id };
}

export function removeColumn(props, colId) {
  const table = normalizeTable(props);
  table.columns = table.columns.filter((column) => column.id !== colId);
  for (const row of table.rows) delete row.cells[colId];
  return table;
}

export function resizeColumn(props, colId, width) {
  const table = normalizeTable(props);
  const column = table.columns.find((item) => item.id === colId);
  if (column) column.width = Math.round(Math.max(MIN_COLUMN_WIDTH, Math.min(900, Number(width) || MIN_COLUMN_WIDTH)));
  return table;
}

export function setColumnTitle(props, colId, title) {
  const table = normalizeTable(props);
  const column = table.columns.find((item) => item.id === colId);
  if (column) column.title = String(title ?? "");
  return table;
}

export function setCell(props, rowId, colId, text) {
  const table = normalizeTable(props);
  const row = table.rows.find((item) => item.id === rowId);
  if (row && table.columns.some((column) => column.id === colId)) row.cells[colId] = String(text ?? "");
  return table;
}

export function toggleHeader(props) {
  const table = normalizeTable(props);
  table.header = !table.header;
  return table;
}

/** Parse spreadsheet text (tab-separated, or quoted CSV) into a cell grid. */
export function parseTableText(text, delimiter) {
  const source = String(text ?? "");
  if (!source.length) return [];
  const sep = delimiter ?? (source.includes("\t") ? "\t" : source.includes(",") ? "," : "\t");
  if (!source.includes(sep) && !/[\r\n]/.test(source)) return [[source]];
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (quoted) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i += 1;
        } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"' && field === "") {
      quoted = true;
      continue;
    }
    if (ch === sep) {
      row.push(field);
      field = "";
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && source[i + 1] === "\n") i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      continue;
    }
    field += ch;
  }
  // Ignore the empty line a trailing newline leaves behind.
  if (field.length || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/**
 * Fill cells from a parsed grid. `rowIndex` -1 targets the header row (when
 * present), otherwise it is the first data row; columns grow as needed.
 */
export function pasteCells(props, grid, rowIndex = 0, colIndex = 0) {
  const table = normalizeTable(props);
  const rows = (grid ?? []).map((row) => row.map((cell) => String(cell ?? "")));
  if (!rows.length) return table;
  const startCol = Math.max(0, Math.trunc(colIndex) || 0);
  const startRow = Math.max(-1, Math.trunc(rowIndex) || 0);
  const width = Math.max(...rows.map((row) => row.length));
  while (table.columns.length < startCol + width) {
    const id = tableId("col");
    table.columns.push({ id, title: `Column ${table.columns.length + 1}`, width: DEFAULT_COLUMN_WIDTH });
    for (const row of table.rows) row.cells[id] = "";
  }
  let firstDataRow = startRow;
  let gridStart = 0;
  if (startRow === -1) {
    const headerRow = rows[0] ?? [];
    for (let c = 0; c < headerRow.length; c += 1) {
      const column = table.columns[startCol + c];
      if (column) column.title = headerRow[c];
    }
    firstDataRow = 0;
    gridStart = 1;
  }
  const dataRows = rows.slice(gridStart);
  while (table.rows.length < firstDataRow + dataRows.length) {
    const id = tableId("row");
    table.rows.push({ id, cells: Object.fromEntries(table.columns.map((column) => [column.id, ""])) });
  }
  for (let r = 0; r < dataRows.length; r += 1) {
    const row = table.rows[firstDataRow + r];
    if (!row) continue;
    for (let c = 0; c < dataRows[r].length; c += 1) {
      const column = table.columns[startCol + c];
      if (column) row.cells[column.id] = dataRows[r][c];
    }
  }
  return table;
}

// ------------------------------------------------------------------- card UI

export function tableCard(api) {
  const save = (id, props, opts) => api.updateProps(id, props, tableText(props), opts);
  const current = (node) => api.object(node.dataset.id);
  const editable = () => api.canEdit?.() !== false;

  const savedValue = (obj, { rowId, colId }) => (rowId
    ? obj?.props?.rows?.find((row) => row.id === rowId)?.cells?.[colId]
    : obj?.props?.columns?.find((column) => column.id === colId)?.title) ?? "";

  const commitInput = (node, input, value) => {
    const obj = current(node);
    if (!obj) return false;
    const { rowId, colId } = input.dataset;
    if (savedValue(obj, input.dataset) === value) return false;
    const next = rowId ? setCell(obj.props, rowId, colId, value) : setColumnTitle(obj.props, colId, value);
    save(obj.id, next);
    return true;
  };

  const editableInputs = (node) => [...node.querySelectorAll(".tb-head-input, .tb-cell-input")];

  const moveFocus = (node, input, direction) => {
    const key = input.dataset.key;
    const list = editableInputs(node);
    const index = list.findIndex((item) => item.dataset.key === key);
    let next = list[Math.max(0, index + direction)];
    if (!next) {
      // At the end of the sheet Tab adds a row and lands on its first cell.
      const obj = current(node);
      if (!obj) return;
      const made = addRow(obj.props);
      save(obj.id, made.props);
      next = node.querySelector(`.tb-cell-input[data-row-id="${made.id}"]`);
    }
    next?.focus();
    next?.select?.();
  };

  const build = (node) => {
    node.addEventListener("pointerdown", (event) => {
      if (event.target.closest(".tb-scroll, .tb-top button, .tb-top input, input, button, .tb-col-tool")) event.stopPropagation();
    });
    node.addEventListener("focusin", () => node.classList.add("editing"));
    node.addEventListener("focusout", () => {
      if (!node.contains(document.activeElement)) node.classList.remove("editing");
    });
    node.addEventListener("dblclick", (event) => {
      if (event.target.closest("input, button")) event.stopPropagation();
    });
    node.addEventListener("wheel", (event) => {
      const scroll = event.target.closest(".tb-scroll");
      if (scroll && (scroll.scrollHeight > scroll.clientHeight || scroll.scrollWidth > scroll.clientWidth)) event.stopPropagation();
    });

    node.addEventListener("click", (event) => {
      const button = event.target.closest("[data-tact]");
      if (!button) return;
      if (!editable()) return;
      const obj = current(node);
      if (!obj) return;
      const act = button.dataset.tact;
      if (act === "add-row") save(obj.id, addRow(obj.props).props);
      else if (act === "add-col") save(obj.id, addColumn(obj.props).props);
      else if (act === "toggle-header") save(obj.id, toggleHeader(obj.props));
      else if (act === "remove-row") save(obj.id, removeRow(obj.props, button.dataset.row));
      else if (act === "remove-col") save(obj.id, removeColumn(obj.props, button.dataset.col));
      else if (act === "resize-col-left" || act === "resize-col-right") {
        const column = obj.props?.columns?.find((item) => item.id === button.dataset.col);
        if (column) save(obj.id, resizeColumn(obj.props, column.id, column.width + (act === "resize-col-left" ? -20 : 20)));
      }
    });

    node.addEventListener("change", (event) => {
      const input = event.target.closest("input");
      if (!input || !editable()) return;
      commitInput(node, input, input.value);
    });

    node.addEventListener("keydown", (event) => {
      const input = event.target.closest("input");
      if (!input || input.readOnly || !editable()) return;
      if (event.key === "Tab") {
        event.preventDefault();
        // Commit before the DOM re-renders so focus can move to the fresh cell.
        commitInput(node, input, input.value);
        moveFocus(node, input, event.shiftKey ? -1 : 1);
      } else if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        // Enter commits and leaves the cell. The re-render normally restores focus
        // to the fresh field; this flag tells render to release focus instead, so
        // Ctrl+Z reaches board undo rather than the focused text input.
        node._exitFocus = true;
        const changed = commitInput(node, input, input.value);
        if (!changed) node._exitFocus = false;
        input.blur();
      } else if (event.key === "Escape") {
        event.preventDefault();
        // Back to what is saved, so leaving the cell changes nothing.
        input.value = savedValue(current(node), input.dataset);
        input.blur();
      }
    });

    node.addEventListener("paste", (event) => {
      const input = event.target.closest("input");
      if (!input || !editable()) return;
      const text = event.clipboardData?.getData("text/plain") ?? "";
      if (!text || (!text.includes("\t") && !text.includes("\n"))) return;
      const grid = parseTableText(text);
      if (grid.length > 1 || (grid[0]?.length ?? 0) > 1) {
        event.preventDefault();
        const obj = current(node);
        if (!obj) return;
        const rowIndex = Number(input.dataset.rowIndex);
        const colIndex = Number(input.dataset.colIndex);
        const dataRow = Number.isFinite(rowIndex) ? rowIndex : 0;
        save(obj.id, pasteCells(obj.props, grid, dataRow, Math.max(0, colIndex || 0)));
      }
    });

    const startResize = (event) => {
      const handle = event.target.closest(".tb-resize");
      if (!handle) return;
      if (!editable()) return;
      event.preventDefault();
      event.stopPropagation();
      const obj = current(node);
      const column = obj?.props?.columns?.find((item) => item.id === handle.dataset.col);
      if (!obj || !column) return;
      const startX = event.clientX;
      const startWidth = column.width;
      api.beginGesture();
      const move = (moveEvent) => {
        const live = current(node);
        if (!live) return;
        const width = Math.max(MIN_COLUMN_WIDTH, startWidth + (moveEvent.clientX - startX) / Math.max(0.1, api.zoom?.() ?? 1));
        save(live.id, resizeColumn(live.props, column.id, width), { history: false });
      };
      const done = () => {
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", done);
        window.removeEventListener("pointercancel", done);
        api.endGesture();
      };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", done);
      window.addEventListener("pointercancel", done);
    };
    node.addEventListener("pointerdown", startResize);
  };

  const render = (node, obj) => {
    const table = normalizeTable(obj.props);
    const active = document.activeElement;
    const activeKey = active && node.contains(active) ? active.dataset?.key : null;
    const activeValue = activeKey && "value" in active ? active.value : null;
    const selection = activeKey && typeof active.selectionStart === "number" ? [active.selectionStart, active.selectionEnd] : null;
    let committed = null;
    if (activeKey && node._lastObj) {
      if (active.dataset.rowId) {
        committed = node._lastObj.props?.rows?.find((row) => row.id === active.dataset.rowId)?.cells?.[active.dataset.colId] ?? "";
      } else if (active.dataset.colId) {
        committed = node._lastObj.props?.columns?.find((column) => column.id === active.dataset.colId)?.title ?? "";
      }
    }
    const dirty = activeValue != null && activeValue !== committed;
    const canEditNow = editable();
    const template = `${ROW_NUM_WIDTH}px ${table.columns.map((column) => `${column.width}px`).join(" ")}`;
    const actions = canEditNow ? el("div", { class: "tb-actions" }, [
      el("button", { type: "button", "data-tact": "add-row", text: "+ Row", "aria-label": "Add row" }),
      el("button", { type: "button", "data-tact": "add-col", text: "+ Column", "aria-label": "Add column" }),
      el("button", { type: "button", class: `tb-toggle${table.header ? " on" : ""}`, "data-tact": "toggle-header", "aria-pressed": String(table.header), text: "Header", title: "Show or hide the header row" }),
    ]) : null;

    const tools = canEditNow ? el(
      "div",
      { class: "tb-row tb-col-tools", style: `grid-template-columns:${template}` },
      [
        el("span", { class: "tb-corner", "aria-hidden": "true" }),
        ...table.columns.map((column) =>
          el("div", { class: "tb-col-tool", dataset: { col: column.id } }, [
            el("button", { type: "button", class: "tb-tool", "data-tact": "resize-col-left", "data-col": column.id, title: "Narrower column", "aria-label": `Narrow ${column.title || "column"}`, text: "‹" }),
            el("button", { type: "button", class: "tb-resize", "data-col": column.id, title: "Drag to resize · arrow keys", "aria-label": `Resize ${column.title || "column"}`, text: "↔" }),
            el("button", { type: "button", class: "tb-tool", "data-tact": "resize-col-right", "data-col": column.id, title: "Wider column", "aria-label": `Widen ${column.title || "column"}`, text: "›" }),
            el("button", { type: "button", class: "tb-tool tb-danger", "data-tact": "remove-col", "data-col": column.id, title: "Remove column", "aria-label": `Remove ${column.title || "column"}`, text: "×" }),
          ]),
        ),
      ],
    ) : null;

    const rows = [];
    if (table.header) {
      rows.push(
        el("div", { class: "tb-row tb-header", style: `grid-template-columns:${template}` }, [
          el("span", { class: "tb-corner", "aria-hidden": "true", text: "#" }),
          ...table.columns.map((column, colIndex) => {
            const input = el("input", {
              class: "tb-head-input",
              value: column.title,
              placeholder: "Heading",
              maxlength: "120",
              spellcheck: "true",
              "aria-label": `Column ${colIndex + 1} heading`,
              readonly: !canEditNow || undefined,
              dataset: { key: `head-${column.id}`, colId: column.id, colIndex: String(colIndex), rowIndex: "-1" },
            });
            input.value = column.title;
            return el("div", { class: "tb-cell tb-th" }, [input]);
          }),
        ]),
      );
    }
    if (tools) rows.push(tools);
    table.rows.forEach((row, rowIndex) => {
      rows.push(
        el("div", { class: "tb-row tb-data", style: `grid-template-columns:${template}` }, [
          el("div", { class: "tb-rownum" }, [
            el("span", { text: String(rowIndex + 1) }),
            ...(canEditNow ? [el("button", { type: "button", class: "tb-tool tb-danger", "data-tact": "remove-row", "data-row": row.id, title: "Remove row", "aria-label": `Remove row ${rowIndex + 1}`, text: "×" })] : []),
          ]),
          ...table.columns.map((column, colIndex) => {
            const value = row.cells[column.id] ?? "";
            const input = el("input", {
              class: "tb-cell-input",
              value,
              spellcheck: "true",
              "aria-label": `Row ${rowIndex + 1}, ${column.title || `column ${colIndex + 1}`}`,
              readonly: !canEditNow || undefined,
              dataset: { key: `cell-${row.id}-${column.id}`, rowId: row.id, colId: column.id, rowIndex: String(rowIndex), colIndex: String(colIndex) },
            });
            input.value = value;
            return el("div", { class: "tb-cell" }, [input]);
          }),
        ]),
      );
    });

    node.replaceChildren(el("div", { class: "tb-scroll" }, rows), ...(actions ? [actions] : []));
    node._lastObj = obj;
    if (node._exitFocus) {
      node._exitFocus = false;
      if (node.contains(document.activeElement)) document.activeElement.blur();
    } else if (activeKey) {
      const restored = node.querySelector(`[data-key="${activeKey}"]`);
      if (restored) {
        if (dirty && activeValue != null && "value" in restored) restored.value = activeValue;
        restored.focus?.();
        if (selection && typeof restored.setSelectionRange === "function") {
          try { restored.setSelectionRange(selection[0], selection[1]); } catch { /* not a text input */ }
        }
      }
    }
  };

  const edit = (node) => {
    const target = node.querySelector(".tb-cell-input") ?? node.querySelector(".tb-head-input") ?? node.querySelector("input");
    target?.focus();
    target?.select?.();
  };

  return { build, render, edit };
}

const ROW_NUM_WIDTH = 34;
