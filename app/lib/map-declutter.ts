// Decides what the collection map draws when properties sit close together.
//
// Every property used to get a full label, so neighbours printed on top of each
// other and two at one address hid each other completely. Now, for the current
// view (all units are screen pixels):
//   - pins that would collide merge into one numbered cluster
//   - a pin on its own shows its label if there is room for it
//   - otherwise it is a dot, and the label appears on hover / selection

export interface PinInput {
  id: string;
  x: number;
  y: number;
  /** Rendered size of this pin's label. */
  labelW: number;
  labelH: number;
}

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export type MapItem =
  | { kind: "cluster"; ids: string[]; x: number; y: number }
  | { kind: "pin"; id: string; x: number; y: number; labelled: boolean };

/** How close (per axis) two pins may be before they merge. */
export interface MergeBox {
  dx: number;
  dy: number;
}

const DOT = 10; // half-size of a dot, with a little air
const BUBBLE = 20; // half-size of a cluster bubble, with a little air

const around = (x: number, y: number, halfW: number, halfH: number): Box => ({
  left: x - halfW,
  top: y - halfH,
  right: x + halfW,
  bottom: y + halfH,
});

const overlaps = (a: Box, b: Box) =>
  a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

/**
 * @param view    map size; a label must fit inside it (a clipped name is no use)
 * @param blocked areas labels must keep clear of (the count chip, zoom buttons)
 */
export function declutter(
  pins: PinInput[],
  merge: MergeBox,
  view: { width: number; height: number },
  blocked: Box[] = [],
): MapItem[] {
  // Merge the closest pair until nothing is within the merge box. Closest-first
  // around a moving centre, so a long row of pins becomes several clusters
  // instead of chaining into one.
  const groups = pins.map((p) => ({ pins: [p], x: p.x, y: p.y }));
  for (;;) {
    let best: [number, number] | null = null;
    let bestD = Infinity;
    for (let i = 0; i < groups.length; i++) {
      for (let j = i + 1; j < groups.length; j++) {
        const dx = Math.abs(groups[i].x - groups[j].x);
        const dy = Math.abs(groups[i].y - groups[j].y);
        if (dx >= merge.dx || dy >= merge.dy) continue;
        const d = dx * dx + dy * dy;
        if (d < bestD) {
          bestD = d;
          best = [i, j];
        }
      }
    }
    if (!best) break;
    const [i, j] = best;
    const all = [...groups[i].pins, ...groups[j].pins];
    groups[i] = {
      pins: all,
      x: all.reduce((s, p) => s + p.x, 0) / all.length,
      y: all.reduce((s, p) => s + p.y, 0) / all.length,
    };
    groups.splice(j, 1);
  }

  // Every marker keeps its own spot clear before any label is placed.
  const spots = groups.map((g) =>
    g.pins.length > 1 ? around(g.x, g.y, BUBBLE, BUBBLE) : around(g.x, g.y, DOT, DOT),
  );
  const labels: Box[] = [];
  return groups.map((g, i): MapItem => {
    if (g.pins.length > 1) return { kind: "cluster", ids: g.pins.map((p) => p.id), x: g.x, y: g.y };
    const [p] = g.pins;
    const box = around(p.x, p.y, p.labelW / 2 + 2, p.labelH / 2 + 2);
    const labelled =
      box.left >= 0 &&
      box.top >= 0 &&
      box.right <= view.width &&
      box.bottom <= view.height &&
      !blocked.some((b) => overlaps(box, b)) &&
      !labels.some((b) => overlaps(box, b)) &&
      !spots.some((b, k) => k !== i && overlaps(box, b));
    if (labelled) labels.push(box);
    return { kind: "pin", id: p.id, x: p.x, y: p.y, labelled };
  });
}

/** Whether zooming to `zoom` would pull these points far enough apart. False for
 *  properties at (nearly) the same address, which no zoom level separates. */
export function separatesAtZoom(
  points: { lng: number; lat: number }[],
  zoom: number,
  merge: MergeBox,
): boolean {
  const world = 512 * 2 ** zoom; // MapLibre's world size in px
  const xs = points.map((p) => ((p.lng + 180) / 360) * world);
  const ys = points.map((p) => {
    const r = (p.lat * Math.PI) / 180;
    return ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * world;
  });
  const spread = (v: number[]) => Math.max(...v) - Math.min(...v);
  return spread(xs) >= merge.dx || spread(ys) >= merge.dy;
}
