import { describe, expect, it } from "vitest";

import { declutter, separatesAtZoom, type PinInput } from "./map-declutter";

const merge = { dx: 40, dy: 40 };
const view = { width: 557, height: 443 };
const pin = (id: string, x: number, y: number, labelW = 120): PinInput => ({ id, x, y, labelW, labelH: 34 });

describe("declutter", () => {
  it("labels pins that have room", () => {
    const items = declutter([pin("a", 100, 100), pin("b", 400, 300)], merge, view);
    expect(items).toEqual([
      { kind: "pin", id: "a", x: 100, y: 100, labelled: true },
      { kind: "pin", id: "b", x: 400, y: 300, labelled: true },
    ]);
  });

  it("merges pins on the same spot, so neither hides the other", () => {
    const items = declutter([pin("a", 200, 200), pin("b", 200, 200)], merge, view);
    expect(items).toEqual([{ kind: "cluster", ids: ["a", "b"], x: 200, y: 200 }]);
  });

  it("turns a pin into a dot when its label would cover a neighbour", () => {
    const items = declutter([pin("a", 200, 200), pin("b", 260, 200)], merge, view);
    // a's label would cover b's marker and the other way round
    expect(items.map((i) => i.kind === "pin" && i.labelled)).toEqual([false, false]);
  });

  it("never lets two labels overlap", () => {
    const items = declutter([pin("a", 200, 200), pin("b", 290, 200)], merge, view);
    expect(items.map((i) => i.kind === "pin" && i.labelled)).toEqual([true, false]);
  });

  it("does not label a pin whose name would be cut off or covered by a control", () => {
    expect(declutter([pin("a", 30, 200)], merge, view)[0]).toMatchObject({ labelled: false });
    const chip = { left: 0, top: 0, right: 180, bottom: 60 };
    expect(declutter([pin("a", 100, 50)], merge, view, [chip])[0]).toMatchObject({ labelled: false });
  });

  it("does not chain a long row of pins into one cluster", () => {
    const row = Array.from({ length: 10 }, (_, i) => pin(String(i), 60 + i * 30, 200));
    const items = declutter(row, merge, view);
    expect(items.length).toBeGreaterThan(2);
    const ids = items.flatMap((i) => (i.kind === "cluster" ? i.ids : [i.id]));
    expect(ids.sort()).toEqual(row.map((p) => p.id).sort());
  });
});

describe("separatesAtZoom", () => {
  it("knows neighbours a few metres apart never separate", () => {
    const pts = [
      { lat: 57.7264739, lng: 10.5810738 },
      { lat: 57.726532, lng: 10.5810698 },
    ];
    expect(separatesAtZoom(pts, 16, merge)).toBe(false);
  });
  it("knows a few hundred metres does", () => {
    const pts = [
      { lat: 57.5876, lng: 10.1917 },
      { lat: 57.5913, lng: 10.2125 },
    ];
    expect(separatesAtZoom(pts, 14, merge)).toBe(true);
  });
});
