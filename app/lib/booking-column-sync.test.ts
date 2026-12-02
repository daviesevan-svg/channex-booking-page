import { beforeEach, describe, expect, it, vi } from "vitest";

import { makeTestD1 } from "./test-d1";
import type { BookingRecord } from "./bookings.server";

// claimBooking / updateBooking must keep the indexed status and checkout
// columns equal to the json, and an overloaded INSERT must not create two
// rows or report a win twice.
const { sqlite, d1 } = makeTestD1();
let failInserts = 0;
let failUpdates = 0;
const overloaded = () =>
  new Error("D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.");

vi.mock("cloudflare:workers", () => ({
  env: {
    DB: {
      prepare(sql: string) {
        const stmt = d1.prepare(sql);
        const wrap = (bound: ReturnType<typeof stmt.bind>) => ({
          sql: bound.sql,
          args: bound.args,
          bind(...args: unknown[]) {
            return wrap(stmt.bind(...args));
          },
          run: async () => {
            if (failInserts > 0 && /^\s*INSERT INTO booking/i.test(sql)) {
              failInserts--;
              throw overloaded();
            }
            if (failUpdates > 0 && /^\s*UPDATE booking/i.test(sql)) {
              failUpdates--;
              throw overloaded();
            }
            return bound.run();
          },
          first: () => bound.first(),
          all: () => bound.all(),
        });
        return wrap(stmt);
      },
      batch: (stmts: { sql: string; args: unknown[] }[]) => d1.batch(stmts as never),
    },
  },
  waitUntil: () => {},
}));

const draft = (id: string, reference: string, patch: Partial<BookingRecord> = {}): BookingRecord =>
  ({
    id,
    reference,
    status: "confirmed",
    createdAt: "2026-09-02T00:00:00Z",
    checkin: "2026-10-01",
    checkout: "2026-10-03",
    nights: 2,
    rooms: [],
    total: 120,
    currency: "EUR",
    guest: { firstName: "A", lastName: "B", email: "a@example.com", phone: "" },
    ...patch,
  }) as BookingRecord;

beforeEach(() => {
  failInserts = 0;
  failUpdates = 0;
  try {
    sqlite.exec("DELETE FROM booking");
  } catch {
    // Created by the first claimBooking.
  }
});

describe("booking status and checkout columns", () => {
  it("writes them on claim and keeps them in step when the booking is updated", async () => {
    const { claimBooking, updateBooking } = await import("./bookings.server");
    expect((await claimBooking("p1", draft("b1", "REF00001"))).won).toBe(true);
    const stored = sqlite.prepare(`SELECT status, checkout FROM booking WHERE id='b1'`).get() as {
      status: string;
      checkout: string;
    };
    expect(stored).toEqual({ status: "confirmed", checkout: "2026-10-03" });

    await updateBooking("p1", "b1", { status: "failed", error: "push failed" });
    const next = sqlite.prepare(`SELECT status, checkout, json_extract(json, '$.status') AS j FROM booking WHERE id='b1'`).get() as {
      status: string;
      checkout: string;
      j: string;
    };
    expect(next).toEqual({ status: "failed", checkout: "2026-10-03", j: "failed" });
  });

  it("retries an overloaded claim once and still inserts a single row", async () => {
    failInserts = 1;
    const { claimBooking } = await import("./bookings.server");
    const first = await claimBooking("p1", draft("b2", "REF00002"));
    const second = await claimBooking("p1", draft("b2", "REF00002"));
    expect(first.won).toBe(true);
    expect(second.won).toBe(false);
    expect((sqlite.prepare(`SELECT COUNT(*) AS n FROM booking`).get() as { n: number }).n).toBe(1);
  });

  it("retries an overloaded status update without a second row", async () => {
    const { claimBooking, updateBooking, getBooking } = await import("./bookings.server");
    await claimBooking("p1", draft("b3", "REF00003"));
    failUpdates = 1;
    const updated = await updateBooking("p1", "b3", { status: "failed", error: "later" });
    expect(updated?.status).toBe("failed");
    expect(updated?.error).toBe("later");
    expect((sqlite.prepare(`SELECT COUNT(*) AS n FROM booking`).get() as { n: number }).n).toBe(1);
    expect((await getBooking("p1", "b3"))?.status).toBe("failed");
  });

  it("backfills columns from json and then stops", async () => {
    const { claimBooking, backfillBookingColumns } = await import("./bookings.server");
    await claimBooking("p1", draft("b4", "REF00004"));
    sqlite.prepare(`UPDATE booking SET status=NULL, checkout=NULL WHERE id='b4'`).run();
    expect(await backfillBookingColumns()).toBe(1);
    expect(await backfillBookingColumns()).toBe(0);
    expect(sqlite.prepare(`SELECT status, checkout FROM booking WHERE id='b4'`).get()).toEqual({
      status: "confirmed",
      checkout: "2026-10-03",
    });
  });
});
