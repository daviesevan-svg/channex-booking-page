import { beforeEach, describe, expect, it, vi } from "vitest";

import { makeTestD1 } from "./test-d1";
import type { BookingRecord } from "./bookings.server";
import type { PendingBooking } from "./pending-bookings.server";

// The booking state machine (docs/booking-states.md) over the real functions
// and an in-memory SQLite. Channex, email and inventory are faked and counted.
const { sqlite, d1 } = makeTestD1();
const h = vi.hoisted(() => ({
  kv: new Map<string, string>(),
  push: vi.fn(),
  shortfall: vi.fn(),
  decrement: vi.fn(),
  emails: vi.fn(),
  failedEmail: vi.fn(),
}));

vi.mock("cloudflare:workers", () => ({
  env: {
    DB: d1,
    CONFIG_KV: {
      get: async (k: string) => h.kv.get(k) ?? null,
      put: async (k: string, v: string) => void h.kv.set(k, v),
      delete: async (k: string) => void h.kv.delete(k),
      list: async () => ({ keys: [], list_complete: true }),
    },
    APP_URL: "http://localhost",
    SESSION_SECRET: "test-secret-not-the-placeholder",
  },
  waitUntil: () => {},
  DurableObject: class {},
}));
vi.mock("./open-channel.server", () => ({
  pushOpenChannelBooking: (...a: unknown[]) => h.push(...a),
  pushOpenChannelRevision: async () => ({ ok: true }),
}));
vi.mock("./ari/admin.server", () => ({
  availabilityShortfall: (...a: unknown[]) => h.shortfall(...a),
  decrementAvailability: (...a: unknown[]) => h.decrement(...a),
  incrementAvailability: async () => {},
}));
vi.mock("./email.server", () => ({
  sendBookingEmails: (...a: unknown[]) => h.emails(...a),
  sendBookingFailedEmail: (...a: unknown[]) => h.failedEmail(...a),
}));

const { cancelBookingIfActive, claimBooking, getBooking, newBookingAttempt, transitionBooking, updateBooking } =
  await import("./bookings.server");
const { decideStuck, finalizeBooking, recoverStuckBookings, retryChannexPush, STUCK_AFTER_MS } = await import(
  "./booking-finalize.server"
);

const PID = "p1";
const ORIGIN = "http://localhost";

function record(id: string, patch: Partial<BookingRecord> = {}): BookingRecord {
  return {
    id,
    reference: `REF-${id}`,
    status: "confirmed",
    lifecycle: "active",
    createdAt: "2026-12-01T00:00:00Z",
    checkin: "2027-01-10",
    checkout: "2027-01-12",
    nights: 2,
    rooms: [],
    total: 120,
    currency: "EUR",
    guest: { firstName: "A", lastName: "B", email: "a@example.com", phone: "" },
    ...patch,
  } as BookingRecord;
}

function pending(id: string): PendingBooking {
  const { status: _status, ...draft } = record(id);
  return {
    pid: PID,
    account: "",
    record: draft,
    channexPayload: { status: "new", reservation_id: draft.reference },
    live: true,
    returnParams: "",
    origin: ORIGIN,
  };
}

/** A booking whose Worker died: claimed, never finished. */
async function stuck(id: string, attempt: Partial<NonNullable<BookingRecord["finalizing"]>> = {}) {
  await claimBooking(
    PID,
    record(id, {
      status: "processing",
      channexPayload: { reservation_id: `REF-${id}` },
      finalizing: { ...newBookingAttempt({ live: true, origin: ORIGIN }), ...attempt },
    }),
  );
}
const later = () => Date.now() + STUCK_AFTER_MS + 1000;

beforeEach(() => {
  h.kv.clear();
  for (const f of [h.push, h.shortfall, h.decrement, h.emails, h.failedEmail]) f.mockReset();
  h.push.mockResolvedValue({ reservation_id: "CHX" });
  h.shortfall.mockResolvedValue(false);
  try {
    sqlite.exec("DELETE FROM booking");
  } catch {
    // Created by the first claim.
  }
});

describe("finalizing", () => {
  it("is `processing` while the push is out, then confirmed with the attempt cleared", async () => {
    let during: BookingRecord | undefined;
    h.push.mockImplementation(async () => {
      during = await getBooking(PID, "b1");
      return { reservation_id: "CHX" };
    });
    const booking = await finalizeBooking(pending("b1"), undefined, ORIGIN);
    expect(during?.status).toBe("processing");
    expect(during?.finalizing?.sendingAt).toBeTruthy();
    expect(booking).toMatchObject({ status: "confirmed", channexId: "CHX", inventoryHeld: true });
    expect((await getBooking(PID, "b1"))?.finalizing).toBeUndefined();
    expect(h.emails).toHaveBeenCalledTimes(1);
  });

  it("sends once when the return URL and the webhook finalize together", async () => {
    await Promise.all([
      finalizeBooking(pending("b1"), undefined, ORIGIN),
      finalizeBooking(pending("b1"), undefined, ORIGIN),
    ]);
    expect(h.push).toHaveBeenCalledTimes(1);
    expect(h.emails).toHaveBeenCalledTimes(1);
  });
});

describe("recovery of stuck bookings", () => {
  it("finishes a booking whose Worker died before the push", async () => {
    await stuck("b1");
    expect(await recoverStuckBookings(later())).toEqual({ finished: 1, gaveUp: 0, errors: 0 });
    expect(await getBooking(PID, "b1")).toMatchObject({ status: "confirmed", channexId: "CHX" });
    expect(h.emails).toHaveBeenCalledTimes(1);
    expect(h.decrement).toHaveBeenCalledTimes(1);
  });

  it("leaves a recent one alone", async () => {
    await stuck("b1");
    await recoverStuckBookings();
    expect(h.push).not.toHaveBeenCalled();
    expect((await getBooking(PID, "b1"))?.status).toBe("processing");
  });

  it("sends again without the sold-out check when the first send may have arrived", async () => {
    // Our own booking can be what emptied the room. Trusting the shortfall
    // would refund a stay the hotel already has.
    h.shortfall.mockResolvedValue(true);
    await stuck("b1", { sendingAt: "2026-12-01T00:00:00Z" });
    await recoverStuckBookings(later());
    expect(h.push).toHaveBeenCalledTimes(1);
    expect((await getBooking(PID, "b1"))?.status).toBe("confirmed");
  });

  it("still fails one that sold out before it was ever sent", async () => {
    h.shortfall.mockResolvedValue(true);
    await stuck("b1");
    await recoverStuckBookings(later());
    expect(h.push).not.toHaveBeenCalled();
    expect((await getBooking(PID, "b1"))?.status).toBe("failed");
  });

  it("runs once when two cron ticks overlap", async () => {
    await stuck("b1");
    const now = later();
    await Promise.all([recoverStuckBookings(now), recoverStuckBookings(now)]);
    expect(h.push).toHaveBeenCalledTimes(1);
    expect(h.emails).toHaveBeenCalledTimes(1);
  });

  it("gives up after repeated deaths, leaving a booking the hotel can retry", async () => {
    await stuck("b1", { recoveries: 5 });
    expect(await recoverStuckBookings(later())).toEqual({ finished: 0, gaveUp: 1, errors: 0 });
    expect((await getBooking(PID, "b1"))?.status).toBe("failed");
    expect((await retryChannexPush(PID, "b1", ORIGIN)).ok).toBe(true);
  });

  it("ignores the late result of an attempt that was replaced", async () => {
    let release!: () => void;
    h.push.mockImplementationOnce(async () => {
      await new Promise<void>((r) => (release = r));
      return { reservation_id: "SLOW" };
    });
    const slow = finalizeBooking(pending("b1"), undefined, ORIGIN);
    await vi.waitFor(() => expect(h.push).toHaveBeenCalledTimes(1));
    await recoverStuckBookings(later());
    release();
    expect(await slow).toMatchObject({ status: "confirmed", channexId: "CHX" });
    expect(h.emails).toHaveBeenCalledTimes(1);
    expect(h.decrement).toHaveBeenCalledTimes(1);
  });

  it("decides from the attempt alone", () => {
    const now = Date.now();
    const at = (ms: number, extra = {}) => ({
      ...newBookingAttempt({ live: true, origin: ORIGIN }),
      startedAt: new Date(now - ms).toISOString(),
      ...extra,
    });
    expect(decideStuck(undefined, now)).toBe("give_up");
    expect(decideStuck(at(STUCK_AFTER_MS - 1), now)).toBe("wait");
    expect(decideStuck(at(STUCK_AFTER_MS), now)).toBe("finish");
    expect(decideStuck(at(STUCK_AFTER_MS, { recoveries: 5 }), now)).toBe("give_up");
  });
});

describe("retry", () => {
  const failed = (id: string, patch: Partial<BookingRecord> = {}) =>
    claimBooking(PID, record(id, { status: "failed", error: "x", channexPayload: { reservation_id: id }, ...patch }));

  it("sends once when clicked twice", async () => {
    await failed("b1");
    const results = await Promise.all([retryChannexPush(PID, "b1", ORIGIN), retryChannexPush(PID, "b1", ORIGIN)]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(h.push).toHaveBeenCalledTimes(1);
    expect(h.emails).toHaveBeenCalledTimes(1);
  });

  it("refuses a cancelled, refunded or payload-less booking", async () => {
    await failed("b1", { lifecycle: "cancelled" });
    await failed("b2", { payment: { mode: "payment", refund: { id: "r" } } as never });
    await failed("b3", { channexPayload: undefined });
    await claimBooking(PID, record("b4"));
    expect(await retryChannexPush(PID, "b1", ORIGIN)).toEqual({ ok: false, reason: "cancelled" });
    expect(await retryChannexPush(PID, "b2", ORIGIN)).toEqual({ ok: false, reason: "refunded" });
    expect(await retryChannexPush(PID, "b3", ORIGIN)).toEqual({ ok: false, reason: "no_payload" });
    expect(await retryChannexPush(PID, "b4", ORIGIN)).toEqual({ ok: false, reason: "not_failed" });
    expect(h.push).not.toHaveBeenCalled();
  });

  it("goes back to failed, still retryable, when Channex rejects it again", async () => {
    await failed("b1");
    h.push.mockRejectedValueOnce(new Error("nope"));
    expect(await retryChannexPush(PID, "b1", ORIGIN)).toEqual({ ok: false, reason: "push_failed", error: "nope" });
    expect((await retryChannexPush(PID, "b1", ORIGIN)).ok).toBe(true);
  });

  it("is still a success when only the email fails", async () => {
    await failed("b1");
    h.emails.mockRejectedValue(new Error("mail down"));
    expect((await retryChannexPush(PID, "b1", ORIGIN)).ok).toBe(true);
  });
});

describe("stored changes", () => {
  it("does not reactivate a booking cancelled during another update", async () => {
    await claimBooking(PID, record("b1", { inventoryHeld: true }));
    // Both read the active row before either writes.
    const [, cancelled] = await Promise.all([
      updateBooking(PID, "b1", { reviewRequests: { count: 1, lastAt: "t" } } as never),
      cancelBookingIfActive(PID, "b1", { cancelledAt: "t" }),
    ]);
    expect(cancelled?.heldInventory).toBe(true);
    expect(await getBooking(PID, "b1")).toMatchObject({ lifecycle: "cancelled", reviewRequests: { count: 1 } });
  });

  it("decides again on the current row when it lost the write", async () => {
    await claimBooking(PID, record("b1"));
    const seen: (string | undefined)[] = [];
    let raced = false;
    const edit = transitionBooking(PID, "b1", (b) => {
      seen.push(b.lifecycle);
      if (!raced) {
        raced = true;
        sqlite.exec(`UPDATE booking SET lifecycle='cancelled', json=json_set(json,'$.lifecycle','cancelled') WHERE id='b1'`);
      }
      return b.lifecycle === "active" ? { ...b, total: 1 } : null;
    });
    expect(await edit).toBeUndefined();
    expect(seen).toEqual(["active", "cancelled"]);
  });

  it("refuses to cancel while the booking is being sent", async () => {
    await stuck("b1");
    expect(await cancelBookingIfActive(PID, "b1", { cancelledAt: "t" })).toBeUndefined();
  });
});
