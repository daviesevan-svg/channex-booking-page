// Decides what the collection map draws when properties sit close together.
//
// Every property used to get a full label, so neighbours printed on top of each
// other and two at one address hid each other completely. Now, for the current
// view (all units are screen pixels):
//   - pins that would collide merge into one numbered cluster
//   - a pin on its own shows its label if there is room for it
//   - otherwise it is a dot, and the label appears on hover / selection
// Prices never shrink to dots for lack of room: they merge until all fit.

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

export type MapItem = {
  x: number;
  y: number;
  labelled: boolean;
  /** Sideways nudge (px) that keeps the label inside the map near an edge. */
  shift: number;
} & ({ kind: "cluster"; ids: string[] } | { kind: "pin"; id: string });

/** How close (per axis) two pins may be before they merge. */
export interface MergeBox {
  dx: number;
  dy: number;
}

export interface DeclutterOptions {
  view: { width: number; height: number };
  /** Areas labels must keep clear of (the count chip, zoom buttons). */
  blocked?: Box[];
  /**
   * What decides that two pins collide:
   *  - a MergeBox: their distance. For names, which are long and worth giving up
   *    for a dot when there's no room.
   *  - a function giving a cluster's label size: any overlap between labels. For
   *    prices, which must stay visible, so pins merge until every label fits.
   */
  merge: MergeBox | ((ids: string[]) => { w: number; h: number });
}

const DOT = 10; // half-size of a dot, with a little air
const BUBBLE = 20; // half-size of a cluster bubble, with a little air
const EDGE = 8; // gap a nudged label keeps from the edge of the map

const around = (x: number, y: number, halfW: number, halfH: number): Box => ({
  left: x - halfW,
  top: y - halfH,
  right: x + halfW,
  bottom: y + halfH,
});

const overlaps = (a: Box, b: Box) =>
  a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

/** How far to move a label sideways so it isn't cut off by the map's edge. */
export function edgeShift(x: number, labelW: number, viewW: number): number {
  if (x < 0 || x > viewW) return 0; // the pin itself is out of view
  const half = labelW / 2 + EDGE;
  return Math.max(0, half - x) - Math.max(0, x + half - viewW);
}

export function declutter(pins: PinInput[], { view, blocked = [], merge }: DeclutterOptions): MapItem[] {
  type Group = { pins: PinInput[]; x: number; y: number; w: number; h: number; shift: number; box: Box };
  const byLabel = typeof merge === "function";

  const group = (members: PinInput[]): Group => {
    const x = members.reduce((s, p) => s + p.x, 0) / members.length;
    const y = members.reduce((s, p) => s + p.y, 0) / members.length;
    const { w, h } =
      members.length === 1
        ? { w: members[0].labelW, h: members[0].labelH }
        : byLabel
          ? merge(members.map((p) => p.id))
          : { w: 0, h: 0 };
    const shift = edgeShift(x, w, view.width);
    // Names are only shown where they fit unmoved; prices are nudged in.
    return { pins: members, x, y, w, h, shift, box: around(x + (byLabel ? shift : 0), y, w / 2 + 2, h / 2 + 2) };
  };
  const collide = (a: Group, b: Group) =>
    byLabel ? overlaps(a.box, b.box) : Math.abs(a.x - b.x) < merge.dx && Math.abs(a.y - b.y) < merge.dy;

  // Merge the closest colliding pair until nothing collides. Closest-first
  // around a moving centre, so a long row of pins becomes several clusters
  // instead of chaining into one.
  const groups = pins.map((p) => group([p]));
  for (;;) {
    let best: [number, number] | null = null;
    let bestD = Infinity;
    for (let i = 0; i < groups.length; i++) {
      for (let j = i + 1; j < groups.length; j++) {
        if (!collide(groups[i], groups[j])) continue;
        const d = (groups[i].x - groups[j].x) ** 2 + (groups[i].y - groups[j].y) ** 2;
        if (d < bestD) {
          bestD = d;
          best = [i, j];
        }
      }
    }
    if (!best) break;
    const [i, j] = best;
    groups[i] = group([...groups[i].pins, ...groups[j].pins]);
    groups.splice(j, 1);
  }

  // Every marker keeps its own spot clear before any name is placed.
  const spots = groups.map((g) => {
    const half = g.pins.length > 1 ? BUBBLE : DOT;
    return around(g.x, g.y, half, half);
  });
  const placed: Box[] = [];
  return groups.map((g, i): MapItem => {
    const cluster = g.pins.length > 1;
    const clear = !blocked.some((b) => overlaps(g.box, b));
    let labelled: boolean;
    if (byLabel) {
      labelled = clear;
    } else {
      labelled =
        !cluster &&
        clear &&
        g.box.left >= 0 &&
        g.box.top >= 0 &&
        g.box.right <= view.width &&
        g.box.bottom <= view.height &&
        !placed.some((b) => overlaps(g.box, b)) &&
        !spots.some((b, k) => k !== i && overlaps(g.box, b));
      if (labelled) placed.push(g.box);
    }
    const base = { x: g.x, y: g.y, labelled, shift: labelled && !byLabel ? 0 : g.shift };
    return cluster
      ? { kind: "cluster", ids: g.pins.map((p) => p.id), ...base }
      : { kind: "pin", id: g.pins[0].id, ...base };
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
