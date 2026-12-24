/** The lattice at a zoom: dots `step` px apart, and how far the finer level has faded. */
export function dotLattice(zoom) {
  const base = 28;
  const raw = base * zoom;
  // Keep a regular 28 px lattice at 100%, then ease between nested levels.
  const step = raw * 2 ** Math.floor(Math.log2(base / raw));
  const progress = Math.max(0, Math.min(1, Math.log2(base / step)));
  const blend = progress * progress * (3 - 2 * progress);
  return { step, size: step * 2, fine: 1 - blend };
}

/**
 * The dots, as one inline SVG pattern whose numbers change with the camera.
 * Not a background image: Safari loads every new image in the background, even
 * from a data URL, so a picture per zoom step can leave the board empty.
 * Returns the function that draws them for a camera.
 */
export function mountDots(host) {
  // One non-overlapping tile: the three fine dots fade away as their parent
  // level takes over. Every visible dot has a fixed, small screen-space radius.
  const dot = '<circle r="1.25"/>';
  host.innerHTML = `<svg aria-hidden="true"><pattern id="boardDots" patternUnits="userSpaceOnUse">${dot}<g>${dot}${dot}${dot}</g></pattern><rect width="100%" height="100%" fill="url(#boardDots)"/></svg>`;
  const pattern = host.querySelector("pattern");
  const fine = host.querySelector("g");
  const dots = [...host.querySelectorAll("circle")];
  let drawn = 0;
  return ({ x, y, zoom }) => {
    const { step, size, fine: opacity } = dotLattice(zoom);
    // Panning only moves the tile.
    if (zoom !== drawn) {
      drawn = zoom;
      pattern.setAttribute("width", size);
      pattern.setAttribute("height", size);
      fine.setAttribute("fill-opacity", opacity);
      dots.forEach((node, i) => {
        node.setAttribute("cx", step * (i % 2 ? 1.5 : 0.5));
        node.setAttribute("cy", step * (i > 1 ? 1.5 : 0.5));
      });
    }
    pattern.setAttribute("x", (x % size) - step / 2);
    pattern.setAttribute("y", (y % size) - step / 2);
  };
}
