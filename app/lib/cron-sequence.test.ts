import { describe, expect, it, vi } from "vitest";

import { runJobsInOrder } from "./cron-sequence";

describe("six-hour job sequence", () => {
  it("runs jobs in order with a gap, and continues after a failure", async () => {
    const order: string[] = [];
    const sleeps: number[] = [];
    await runJobsInOrder(
      [
        { name: "first", run: async () => { order.push("first"); } },
        { name: "boom", run: async () => { order.push("boom"); throw new Error("nope"); } },
        { name: "third", run: async () => { order.push("third"); } },
      ],
      15_000,
      async (ms) => { sleeps.push(ms); },
    );
    expect(order).toEqual(["first", "boom", "third"]);
    expect(sleeps).toEqual([15_000, 15_000]);
  });
});