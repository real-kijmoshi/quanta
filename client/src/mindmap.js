// Mind maps built from ordinary shapes and arrows. Every node is a shape with
// props.mind = { root, parent, order, collapsed }. The tree layout is pure so
// adding nodes from the keyboard always leaves a tidy, overlap-free map.
import { branchSides, sidePoint } from "./connectors.js";

export const MIND_SIZE = { w: 160, h: 64 };

const BRANCH_INK = {
  blue: "#2747d6",
  green: "#16834f",
  yellow: "#e08a00",
  pink: "#e8417d",
  purple: "#8b3fd1",
  plain: "#3a3f45",
};

export const branchInk = (color) => BRANCH_INK[color] ?? BRANCH_INK.plain;

/** Curved branch geometry between two mind nodes, anchored at the middle of each facing side. */
export function mindArrowGeometry(from, to, colorName) {
  const [sa, sb] = branchSides(from, to);
  const a = sidePoint(from, sa, 6);
  const b = sidePoint(to, sb, 6);
  return {
    x: Math.round(Math.min(a.x, b.x)),
    y: Math.round(Math.min(a.y, b.y)),
    w: Math.max(1, Math.round(Math.abs(b.x - a.x))),
    h: Math.max(1, Math.round(Math.abs(b.y - a.y))),
    flip: { x: a.x > b.x, y: a.y > b.y },
    sa,
    sb,
    color: branchInk(colorName),
  };
}

let serial = 0;
const newId = (prefix) => `${prefix}_${Date.now().toString(36)}${(serial++).toString(36)}${Math.random().toString(36).slice(2, 5)}`;

export function isMindNode(object) {
  return Boolean(object && object.type === "shape" && object.props?.mind);
}

/** Shape objects as tidy-tree records, with the root resolved through parents. */
export function mindRecords(objects) {
  const raw = (objects ?? [])
    .filter(isMindNode)
    .map((object) => {
      const mind = object.props.mind;
      return {
        id: object.id,
        parent: mind.parent ?? null,
        order: Number.isFinite(mind.order) ? mind.order : 0,
        root: mind.root ?? null,
        w: Math.max(40, object.w ?? MIND_SIZE.w),
        h: Math.max(28, object.h ?? MIND_SIZE.h),
        collapsed: Boolean(mind.collapsed),
      };
    });
  const byId = new Map(raw.map((record) => [record.id, record]));
  for (const record of raw) {
    let root = record.root;
    const seen = new Set();
    let cursor = record;
    while (!root && cursor && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      if (!cursor.parent || !byId.has(cursor.parent)) {
        root = cursor.id;
        break;
      }
      cursor = byId.get(cursor.parent);
    }
    record.root = root || record.id;
  }
  return raw;
}

export function mindTrees(objects) {
  const groups = new Map();
  for (const record of mindRecords(objects)) {
    if (!groups.has(record.root)) groups.set(record.root, []);
    groups.get(record.root).push(record);
  }
  return groups;
}

const byOrder = (a, b) => a.order - b.order || a.id.localeCompare(b.id);

/**
 * Tidy-tree layout: columns by depth (so wider nodes never collide) and each
 * subtree centered in its own vertical band. Collapsed branches are omitted
 * from `positions` and `visible`. Returns top-left positions for each node.
 */
export function tidyTree(nodes, { hGap = 80, vGap = 24, rootGap = vGap * 2 } = {}) {
  const byId = new Map();
  for (const node of nodes ?? []) {
    byId.set(node.id, {
      id: node.id,
      parent: node.parent && node.parent !== node.id ? node.parent : null,
      order: Number.isFinite(node.order) ? node.order : 0,
      w: Math.max(20, node.w ?? MIND_SIZE.w),
      h: Math.max(16, node.h ?? MIND_SIZE.h),
      collapsed: Boolean(node.collapsed),
    });
  }
  const children = new Map();
  const roots = [];
  for (const node of byId.values()) {
    if (node.parent && byId.has(node.parent)) {
      if (!children.has(node.parent)) children.set(node.parent, []);
      children.get(node.parent).push(node);
    } else {
      roots.push(node);
    }
  }
  for (const list of children.values()) list.sort(byOrder);
  roots.sort(byOrder);

  const visible = new Set();
  const depthOf = new Map();
  const columnWidth = [];
  const visit = (node, depth) => {
    if (visible.has(node.id)) return;
    visible.add(node.id);
    depthOf.set(node.id, depth);
    columnWidth[depth] = Math.max(columnWidth[depth] ?? 0, node.w);
    if (node.collapsed) return;
    for (const child of children.get(node.id) ?? []) visit(child, depth + 1);
  };
  for (const root of roots) visit(root, 0);

  const columnX = [];
  let cursorX = 0;
  for (let depth = 0; depth < columnWidth.length; depth += 1) {
    columnX[depth] = cursorX;
    cursorX += (columnWidth[depth] ?? 0) + hGap;
  }

  const spanCache = new Map();
  const span = (node) => {
    if (spanCache.has(node.id)) return spanCache.get(node.id);
    const kids = node.collapsed ? [] : (children.get(node.id) ?? []).filter((child) => visible.has(child.id));
    let total = 0;
    for (let i = 0; i < kids.length; i += 1) {
      total += span(kids[i]);
      if (i < kids.length - 1) total += vGap;
    }
    const value = Math.max(node.h, total);
    spanCache.set(node.id, value);
    return value;
  };

  const positions = {};
  const place = (node, centerY) => {
    const depth = depthOf.get(node.id);
    positions[node.id] = { x: columnX[depth] ?? 0, y: centerY - node.h / 2 };
    if (node.collapsed) return;
    const kids = (children.get(node.id) ?? []).filter((child) => visible.has(child.id));
    if (!kids.length) return;
    let total = 0;
    for (let i = 0; i < kids.length; i += 1) total += span(kids[i]) + (i < kids.length - 1 ? vGap : 0);
    let cursorY = centerY - total / 2;
    for (const child of kids) {
      const height = span(child);
      place(child, cursorY + height / 2);
      cursorY += height + vGap;
    }
  };

  let cursorY = 0;
  for (const root of roots) {
    const height = span(root);
    place(root, cursorY + height / 2);
    cursorY += height + rootGap;
  }

  let width = 0;
  let height = 0;
  for (const [id, pos] of Object.entries(positions)) {
    const node = byId.get(id);
    width = Math.max(width, pos.x + node.w);
    height = Math.max(height, pos.y + node.h);
  }
  return { positions, visible: [...visible], width, height };
}

/** Shape ids hidden because an ancestor is collapsed. */
export function hiddenMindIds(objects) {
  const hidden = new Set();
  for (const group of mindTrees(objects).values()) {
    const visible = new Set(tidyTree(group).visible);
    for (const record of group) if (!visible.has(record.id)) hidden.add(record.id);
  }
  return hidden;
}

export function collapsedDescendantIds(objects, nodeId) {
  const records = mindRecords(objects);
  const children = new Map();
  for (const record of records) {
    if (!record.parent) continue;
    if (!children.has(record.parent)) children.set(record.parent, []);
    children.get(record.parent).push(record);
  }
  const ids = [];
  const walk = (id) => {
    for (const child of children.get(id) ?? []) {
      ids.push(child.id);
      walk(child.id);
    }
  };
  walk(nodeId);
  return ids;
}

/**
 * Controller for keyboard building and branch collapsing. `api` supplies the
 * board operations (object, objectList, addObject, updateObject, updateObjects,
 * transact, select, uid) so the logic can be exercised without a browser.
 */
export function createMindMap(api) {
  const treeGroup = (rootId) => {
    const group = mindTrees(api.objectList()).get(rootId);
    return group ?? mindRecords(api.objectList()).filter((record) => record.id === rootId);
  };

  const layout = (rootId) => {
    const nodes = treeGroup(rootId);
    if (!nodes.length) return null;
    const rootObject = api.object(rootId) ?? api.object(nodes.find((node) => !node.parent)?.id);
    if (!rootObject) return null;
    const result = tidyTree(nodes);
    const rootPos = result.positions[rootObject.id];
    if (!rootPos) return result;
    const dx = rootObject.x - rootPos.x;
    const dy = rootObject.y - rootPos.y;
    const ids = Object.keys(result.positions);
    const patches = new Map();
    const placed = new Map();
    const byId = new Map(nodes.map((node) => [node.id, node]));
    for (const id of ids) {
      const pos = result.positions[id];
      const x = Math.round(pos.x + dx);
      const y = Math.round(pos.y + dy);
      patches.set(id, { x, y });
      const node = byId.get(id);
      placed.set(id, { id, x, y, w: node?.w ?? MIND_SIZE.w, h: node?.h ?? MIND_SIZE.h });
    }
    const changed = [...ids];
    for (const obj of api.objectList()) {
      if (obj.type !== "arrow") continue;
      const fromId = obj.props?.from;
      const toId = obj.props?.to;
      const from = placed.get(fromId);
      const to = placed.get(toId);
      if (!from || !to) continue;
      const child = api.object(toId);
      const geometry = mindArrowGeometry(from, to, child?.props?.color);
      const props = {
        ...obj.props,
        from: fromId,
        to: toId,
        route: "curve",
        startHead: "none",
        endHead: "none",
        color: geometry.color,
        sa: geometry.sa,
        sb: geometry.sb,
        flip: geometry.flip,
      };
      delete props.head;
      patches.set(obj.id, { x: geometry.x, y: geometry.y, w: geometry.w, h: geometry.h, props });
      changed.push(obj.id);
    }
    api.updateObjects(changed, (current) => patches.get(current.id) ?? {}, { history: false });
    return result;
  };

  const addArrow = (from, to) => {
    const geometry = mindArrowGeometry(from, to, to.props?.color);
    return api.addObject({
      type: "arrow",
      x: geometry.x,
      y: geometry.y,
      w: geometry.w,
      h: geometry.h,
      text: "",
      props: {
        from: from.id,
        to: to.id,
        route: "curve",
        startHead: "none",
        endHead: "none",
        color: geometry.color,
        sa: geometry.sa,
        sb: geometry.sb,
        flip: geometry.flip,
      },
    });
  };

  const addNode = (parent, parentId, rootId, order, x, y) => {
    const child = api.addObject({
      type: "shape",
      x: Math.round(x),
      y: Math.round(y),
      w: MIND_SIZE.w,
      h: MIND_SIZE.h,
      text: "Idea",
      props: { kind: "rect", color: "yellow", mind: { root: rootId, parent: parentId, order, collapsed: false } },
    });
    addArrow(parent, child);
    return child;
  };

  const addChild = (parentId) => {
    const parent = api.object(parentId);
    if (!isMindNode(parent)) return null;
    const rootId = parent.props.mind.root || parentId;
    const siblings = mindRecords(api.objectList()).filter((record) => record.parent === parentId && record.root === rootId);
    const order = siblings.length ? Math.max(...siblings.map((record) => record.order)) + 1 : 0;
    let child;
    api.transact(() => {
      if (parent.props.mind.collapsed) {
        api.updateObject(parentId, { props: { ...parent.props, mind: { ...parent.props.mind, collapsed: false } } }, { history: false });
      }
      child = addNode(parent, parentId, rootId, order, parent.x + parent.w + 80, parent.y + order * (MIND_SIZE.h + 24));
      layout(rootId);
    });
    api.select([child.id]);
    return child;
  };

  const addSibling = (nodeId) => {
    const node = api.object(nodeId);
    if (!isMindNode(node)) return null;
    const mind = node.props.mind;
    if (!mind.parent) return null;
    const parentId = mind.parent;
    const parent = api.object(parentId);
    if (!isMindNode(parent)) return null;
    const rootId = mind.root || parentId;
    const siblings = mindRecords(api.objectList()).filter((record) => record.parent === parentId && record.root === rootId);
    const order = (Number.isFinite(mind.order) ? mind.order : 0) + 1;
    let child;
    api.transact(() => {
      for (const sibling of siblings) {
        if (sibling.order >= order) {
          const current = api.object(sibling.id);
          if (!current) continue;
          api.updateObject(sibling.id, { props: { ...current.props, mind: { ...current.props.mind, order: sibling.order + 1 } } }, { history: false });
        }
      }
      child = addNode(parent, parentId, rootId, order, node.x, node.y + MIND_SIZE.h + 24);
      layout(rootId);
    });
    api.select([child.id]);
    return child;
  };

  const toggle = (nodeId) => {
    const node = api.object(nodeId);
    if (!isMindNode(node)) return false;
    const rootId = node.props.mind.root || nodeId;
    const collapsed = !node.props.mind.collapsed;
    api.transact(() => {
      api.updateObject(nodeId, { props: { ...node.props, mind: { ...node.props.mind, collapsed } } }, { history: false });
      layout(rootId);
    });
    return collapsed;
  };

  const hasChildren = (nodeId) => mindRecords(api.objectList()).some((record) => record.parent === nodeId);

  const selectedMindNode = () => {
    const ids = [...(api.selection?.() ?? [])];
    if (ids.length !== 1) return null;
    const node = api.object(ids[0]);
    return isMindNode(node) ? node : null;
  };

  /** Handle Tab / Enter / Shift+Enter for the selected mind node. */
  const keyDown = (event) => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return false;
    const node = selectedMindNode();
    if (!node) return false;
    if (event.key === "Tab" && !event.shiftKey) {
      event.preventDefault();
      addChild(node.id);
      return true;
    }
    if (event.key === "Enter" && event.shiftKey) {
      event.preventDefault();
      toggle(node.id);
      return true;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      if (!node.props.mind.parent) return false;
      event.preventDefault();
      addSibling(node.id);
      return true;
    }
    return false;
  };

  return { layout, addChild, addSibling, toggle, hasChildren, keyDown, selectedMindNode, addArrow };
}

/** Move every mind tree into a tidy layout; useful for templates. */
export function layoutGroups(objects) {
  const groups = new Map();
  for (const [rootId, nodes] of mindTrees(objects)) groups.set(rootId, tidyTree(nodes));
  return groups;
}

export { newId as mindId };
