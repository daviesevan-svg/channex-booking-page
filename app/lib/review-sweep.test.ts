import { beforeEach, describe, expect, it, vi } from "vitest";

import { makeTestD1 } from "./test-d1";
import type { BookingRecord } from "./bookings.server";

// The review cron used to json_extract every booking, then getBooking each
// candidate. It now reads one indexed slice. This pins who gets an email.
const { sqlite, d1 } = makeTestD1();
const store = new Map<string, string>();
const sent: string[] = [];

vi.mock("cloudflare:workers", () => ({
  env: {
    DB: d1,
    CONFIG_KV: {
      get: async (k: string) => store.get(k) ?? null,
      put: async (k: string, v: string) => void store.set(k, v),
      delete: async (k: string) => void store.delete(k),
    },
  },
  waitUntil: () => {},
}));
vi.mock("./email.server", () => ({
  sendReviewRequestEmail: vi.fn(async (_pid: string, booking: BookingRecord) => {
    sent.push(booking.id);
    return true;
  }),
}));
vi.mock("./properties.server", () => ({
  getProperty: vi.fn(async (id: string) => ({ id, name: "Hotel", slug: "hotel" })),
}));

const day = (offset: number) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
};

const draft = (id: string, checkout: string, status: BookingRecord["status"] = "confirmed"): BookingRecord =>
  ({
    id,
    reference: id.toUpperCase().padEnd(8, "X").slice(0, 8),
    status,
    createdAt: "2026-01-01T00:00:00Z",
    checkin: day(-5),
    checkout,
    nights: 2,
    rooms: [],
    total: 80,
    currency: "EUR",
    guest: { firstName: "A", lastName: "B", email: `${id}@example.com`, phone: "" },
  }) as BookingRecord;

beforeEach(() => {
  sent.length = 0;
  store.set("settings:p1", JSON.stringify({ timezone: "UTC" }));
  try {
    sqlite.exec("DELETE FROM booking");
  } catch {
    // Created by the first claimBooking.
  }
});

describe("review sweep", () => {
  it("emails a recent confirmed checkout and skips failed, future, and stale rows", async () => {
    const { claimBooking } = await import("./bookings.server");
    const { scheduledReviewRequests } = await import("./review-requests.server");
    await claimBooking("p1", draft("due", day(-2)));
    await claimBooking("p1", draft("failed", day(-2), "failed"));
    await claimBooking("p1", draft("future", day(3)));
    await claimBooking("p1", draft("stale", day(-40)));
    // Written before the columns existed: json is the truth until backfill.
    await claimBooking("p1", draft("legacy", day(-2)));
    sqlite.prepare(`UPDATE booking SET status=NULL, checkout=NULL WHERE id='legacy'`).run();

    await scheduledReviewRequests();

    expect(sent.sort()).toEqual(["due", "legacy"]);
    const legacy = sqlite.prepare(`SELECT status, checkout FROM booking WHERE id='legacy'`).get();
    expect(legacy).toEqual({ status: "confirmed", checkout: day(-2) });
    const asked = sqlite.prepare(`SELECT json_extract(json, '$.reviewRequests.count') AS n FROM booking WHERE id='due'`).get() as {
      n: number;
    };
    expect(asked.n).toBe(1);
  });
});
