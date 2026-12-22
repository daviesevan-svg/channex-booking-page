import { describe, expect, it } from "vitest";

import { declutter, separatesAtZoom, type PinInput } from "./map-declutter";

const merge = { dx: 40, dy: 40 };
const view = { width: 557, height: 443 };
const pin = (id: string, x: number, y: number, labelW = 120): PinInput => ({ id, x, y, labelW, labelH: 34 });

describe("declutter", () => {
  it("labels pins that have room", () => {
    const items = declutter([pin("a", 100, 100), pin("b", 400, 300)], { merge, view });
    expect(items).toMatchObject([
      { kind: "pin", id: "a", x: 100, y: 100, labelled: true, shift: 0 },
      { kind: "pin", id: "b", x: 400, y: 300, labelled: true, shift: 0 },
    ]);
  });

  it("merges pins on the same spot, so neither hides the other", () => {
    const items = declutter([pin("a", 200, 200), pin("b", 200, 200)], { merge, view });
    expect(items).toMatchObject([{ kind: "cluster", ids: ["a", "b"], x: 200, y: 200 }]);
  });

  it("turns a pin into a dot when its label would cover a neighbour", () => {
    const items = declutter([pin("a", 200, 200), pin("b", 260, 200)], { merge, view });
    // a's label would cover b's marker and the other way round
    expect(items.map((i) => i.kind === "pin" && i.labelled)).toEqual([false, false]);
  });

  it("never lets two labels overlap", () => {
    const items = declutter([pin("a", 200, 200), pin("b", 290, 200)], { merge, view });
    expect(items.map((i) => i.kind === "pin" && i.labelled)).toEqual([true, false]);
  });

  it("does not label a pin whose name would be cut off or covered by a control", () => {
    expect(declutter([pin("a", 30, 200)], { merge, view })[0]).toMatchObject({ labelled: false });
    const chip = { left: 0, top: 0, right: 180, bottom: 60 };
    expect(declutter([pin("a", 100, 50)], { merge, view, blocked: [chip] })[0]).toMatchObject({ labelled: false });
  });

  it("does not chain a long row of pins into one cluster", () => {
    const row = Array.from({ length: 10 }, (_, i) => pin(String(i), 60 + i * 30, 200));
    const items = declutter(row, { merge, view });
    expect(items.length).toBeGreaterThan(2);
    const ids = items.flatMap((i) => (i.kind === "cluster" ? i.ids : [i.id]));
    expect(ids.sort()).toEqual(row.map((p) => p.id).sort());
  });
});

describe("declutter with prices", () => {
  const prices = { view, merge: () => ({ w: 150, h: 34 }) };
  const boxOf = (i: ReturnType<typeof declutter>[number]) => {
    const w = i.kind === "cluster" ? 150 : 90;
    return { left: i.x + i.shift - w / 2, right: i.x + i.shift + w / 2, top: i.y - 17, bottom: i.y + 17 };
  };

  it("merges until every price is shown and none overlap", () => {
    const pts: [number, number][] = [
      [117, 349], [493, 68], [109, 302], [155, 287], [153, 298], [64, 375], [153, 295], [351, 281], [493, 68],
    ];
    const items = declutter(pts.map(([x, y], i) => pin(String(i), x, y, 90)), prices);
    expect(items.every((i) => i.labelled)).toBe(true);
    const boxes = items.map(boxOf);
    boxes.forEach((a, i) =>
      boxes.slice(i + 1).forEach((b) => {
        const hit = a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
        expect(hit).toBe(false);
      }),
    );
    boxes.forEach((b) => {
      expect(b.left).toBeGreaterThanOrEqual(0);
      expect(b.right).toBeLessThanOrEqual(view.width);
    });
  });

  it("nudges a price at the edge into view instead of dropping it", () => {
    const [item] = declutter([pin("a", 550, 200, 90)], prices);
    expect(item).toMatchObject({ labelled: true, shift: -46 });
  });

  it("does not drag in the label of a pin that is out of view", () => {
    expect(declutter([pin("a", -200, 200, 90)], prices)[0].shift).toBe(0);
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
