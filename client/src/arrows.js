// Connector arrows. An arrow is stored as a bounding box plus which corner it
// starts from (`props.flip`), so generic move/resize/duplicate just work. When
// an end is attached to a card (`props.from` / `props.to`), it is re-routed to
// that card's edge whenever the card moves. `props.route` (straight, curve or
// elbow) and `props.bend` shape the path; the path maths lives in connectors.js.
import { prefs } from "./core.js";
import { object } from "./doc.js";
import { branchSides, connectorGeometry, connectorSvg, pickSides, rayEdgePoint, sidePoint, sideToward } from "./connectors.js";

export function endpoints(obj) {
  const flip = obj.props?.flip ?? {};
  const left = obj.x;
  const right = obj.x + obj.w;
  const top = obj.y;
  const bottom = obj.y + obj.h;
  return {
    a: { x: flip.x ? right : left, y: flip.y ? bottom : top },
    b: { x: flip.x ? left : right, y: flip.y ? top : bottom },
  };
}

export function fromEndpoints(a, b) {
  return {
    x: Math.round(Math.min(a.x, b.x)),
    y: Math.round(Math.min(a.y, b.y)),
    w: Math.max(1, Math.round(Math.abs(b.x - a.x))),
    h: Math.max(1, Math.round(Math.abs(b.y - a.y))),
    flip: { x: a.x > b.x, y: a.y > b.y },
  };
}

/** Recompute an attached arrow's geometry; returns a patch or null. */
export function routeArrow(arrow) {
  const from = arrow.props?.from ? object(arrow.props.from) : null;
  const to = arrow.props?.to ? object(arrow.props.to) : null;
  if (!from && !to) return null;
  const route = arrow.props?.route ?? "straight";
  const ends = endpoints(arrow);
  let a = ends.a;
  let b = ends.b;
  let sa = null;
  let sb = null;
  if (route === "straight") {
    const kind = (o) => (o.type === "shape" ? o.props?.kind : null);
    const centre = (o) => ({ x: o.x + o.w / 2, y: o.y + o.h / 2 });
    if (from && to) {
      a = rayEdgePoint(from, centre(to), 6, kind(from));
      b = rayEdgePoint(to, centre(from), 6, kind(to));
    } else if (from) a = rayEdgePoint(from, b, 6, kind(from));
    else b = rayEdgePoint(to, a, 6, kind(to));
  } else if (from && to) {
    [sa, sb] = from.props?.mind && to.props?.mind ? branchSides(from, to) : pickSides(from, to);
    a = sidePoint(from, sa);
    b = sidePoint(to, sb);
  } else if (from) {
    sa = sideToward(from, b);
    a = sidePoint(from, sa);
  } else {
    sb = sideToward(to, a);
    b = sidePoint(to, sb);
  }
  const box = fromEndpoints(a, b);
  const same =
    box.x === arrow.x && box.y === arrow.y && box.w === arrow.w && box.h === arrow.h &&
    box.flip.x === Boolean(arrow.props?.flip?.x) && box.flip.y === Boolean(arrow.props?.flip?.y) &&
    (arrow.props?.sa ?? null) === sa && (arrow.props?.sb ?? null) === sb;
  if (same) return null;
  const props = { ...arrow.props, flip: box.flip };
  if (sa) props.sa = sa;
  else delete props.sa;
  if (sb) props.sb = sb;
  else delete props.sb;
  return { x: box.x, y: box.y, w: box.w, h: box.h, props };
}

/** Path, label position and head angles for an arrow, from the arrow alone. */
export function arrowGeometry(obj) {
  const { a, b } = endpoints(obj);
  const props = obj.props ?? {};
  const geometry = connectorGeometry(a, b, { route: props.route, sa: props.sa ?? null, sb: props.sb ?? null, bend: props.bend ?? 0 });
  return { a, b, geometry };
}

/** SVG markup for an arrow inside its own box (with padding for the head);
 *  `paint` maps the saved colour to the one drawn under the current theme. */
export function arrowSvg(obj, pad, paint = (color) => color) {
  const { a, b, geometry } = arrowGeometry(obj);
  return connectorSvg(obj, geometry, a, b, pad, paint);
}

/** Midpoint of an arrow's path, for its label. */
export function arrowMid(obj) {
  return arrowGeometry(obj).geometry.mid;
}

/** Style for a connector you are about to draw: the last route you chose, an arrow at the end. */
export const connectorDefaults = () => ({ route: prefs("connector:route", "straight"), startHead: "none", endHead: "arrow" });
