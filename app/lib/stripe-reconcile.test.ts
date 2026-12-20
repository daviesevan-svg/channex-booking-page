import { beforeEach, describe, expect, it, vi } from "vitest";

import { decideReconcile, isAwaitingAsyncPayment } from "./stripe-reconcile";

// ---- fake KV with put options + prefix listing, the parts the cron relies on ----
interface Entry {
  value: string;
  ttl?: number;
  metadata?: unknown;
}
const store = new Map<string, Entry>();
const kv = {
  get: async (k: string) => store.get(k)?.value ?? null,
  put: async (k: string, v: string, opts?: { expirationTtl?: number; metadata?: unknown }) =>
    void store.set(k, { value: v, ttl: opts?.expirationTtl, metadata: opts?.metadata }),
  delete: async (k: string) => void store.delete(k),
  list: async ({ prefix = "", limit = 1000, cursor }: { prefix?: string; limit?: number; cursor?: string }) => {
    const names = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
    const start = cursor ? Number(cursor) : 0;
    const page = names.slice(start, start + limit);
    const next = start + page.length;
    return {
      keys: page.map((name) => ({ name, metadata: store.get(name)?.metadata })),
      list_complete: next >= names.length,
      cursor: next >= names.length ? undefined : String(next),
    };
  },
};

vi.mock("cloudflare:workers", () => ({
  env: { CONFIG_KV: kv, APP_URL: "http://localhost", SESSION_SECRET: "test-secret-not-the-placeholder" },
  waitUntil: () => {},
}));

const retrieve = vi.fn();
const finalize = vi.fn();
vi.mock("./stripe.server", () => ({ retrieveCheckoutSession: (...a: unknown[]) => retrieve(...a) }));
vi.mock("./booking-finalize.server", () => ({ finalizeFromStripeSession: (...a: unknown[]) => finalize(...a) }));

const { stashPending, holdPendingForAsyncPayment, listStripePendings, ASYNC_PAYMENT_TTL_SECONDS } = await import(
  "./pending-bookings.server"
);
const { reconcileStripePendings } = await import("./stripe-reconcile.server");
type Pending = Parameters<typeof stashPending>[1];

function pending(over: Partial<Pending> = {}): Pending {
  return {
    pid: "p1",
    account: "acct_hotel",
    record: { reference: "REF" } as Pending["record"],
    channexPayload: {},
    live: false,
    returnParams: "",
    origin: "http://localhost",
    ...over,
  };
}

beforeEach(() => {
  store.clear();
  retrieve.mockReset();
  finalize.mockReset();
});

describe("decideReconcile", () => {
  it("finalizes a paid session, card or MB WAY alike", () => {
    expect(decideReconcile({ status: "complete", payment_status: "paid", mode: "payment" })).toBe("finalize");
  });

  it("finalizes a completed guarantee-card (setup) session", () => {
    expect(decideReconcile({ status: "complete", payment_status: "no_payment_required", mode: "setup" })).toBe("finalize");
  });

  it("waits on a delayed method that completed unpaid", () => {
    const s = { status: "complete", payment_status: "unpaid", mode: "payment" };
    expect(decideReconcile(s)).toBe("await_async");
    expect(isAwaitingAsyncPayment(s)).toBe(true);
  });

  it("leaves open and expired sessions alone", () => {
    expect(decideReconcile({ status: "open", payment_status: "unpaid", mode: "payment" })).toBe("open");
    expect(decideReconcile({ status: "expired", payment_status: "unpaid", mode: "payment" })).toBe("expired");
  });

  it("never treats an unpaid open session as awaiting async payment", () => {
    expect(isAwaitingAsyncPayment({ status: "open", payment_status: "unpaid", mode: "payment" })).toBe(false);
  });
});

describe("Stripe pendings in KV", () => {
  it("tags a pending with its session in metadata and keeps the 3-hour TTL", async () => {
    await stashPending("REF1", pending({ stripeSessionId: "cs_1" }));
    const e = store.get("pending_booking:REF1")!;
    expect(e.ttl).toBe(3 * 3600);
    expect(e.metadata).toEqual({ s: "cs_1", a: "acct_hotel" });
  });

  it("writes no metadata before the session exists (or for other providers)", async () => {
    await stashPending("REF2", pending());
    expect(store.get("pending_booking:REF2")!.metadata).toBeUndefined();
  });

  it("holds a delayed-payment pending for 14 days and marks it", async () => {
    await holdPendingForAsyncPayment("REF3", pending({ stripeSessionId: "cs_3" }));
    const e = store.get("pending_booking:REF3")!;
    expect(e.ttl).toBe(ASYNC_PAYMENT_TTL_SECONDS);
    expect(e.metadata).toEqual({ s: "cs_3", a: "acct_hotel", async: 1 });
  });

  it("lists only Stripe pendings with a session, and stops at the limit", async () => {
    await stashPending("A", pending({ stripeSessionId: "cs_a" }));
    await stashPending("B", pending());
    await stashPending("C", pending({ stripeSessionId: "cs_c", account: "acct_other" }));
    store.set("pending_voucher:V", { value: "{}", metadata: { s: "cs_v", a: "acct_hotel" } });
    expect(await listStripePendings(10)).toEqual([
      { ref: "A", sessionId: "cs_a", account: "acct_hotel", async: false },
      { ref: "C", sessionId: "cs_c", account: "acct_other", async: false },
    ]);
    expect(await listStripePendings(1)).toHaveLength(1);
  });
});

describe("reconcileStripePendings", () => {
  it("finalizes a paid session nobody came back for (the G9ZQ0JTX case)", async () => {
    await stashPending("PAID", pending({ stripeSessionId: "cs_paid" }));
    retrieve.mockResolvedValue({ id: "cs_paid", status: "complete", payment_status: "paid", mode: "payment" });
    finalize.mockResolvedValue({ reference: "PAID", status: "confirmed" });
    const summary = await reconcileStripePendings();
    expect(retrieve).toHaveBeenCalledWith("acct_hotel", "cs_paid");
    expect(finalize).toHaveBeenCalledWith("PAID", "cs_paid");
    expect(summary).toMatchObject({ checked: 1, finalized: 1, errors: 0 });
  });

  it("does not finalize an open or expired session", async () => {
    await stashPending("OPEN", pending({ stripeSessionId: "cs_open" }));
    await stashPending("GONE", pending({ stripeSessionId: "cs_gone" }));
    retrieve.mockImplementation(async (_a: string, id: string) =>
      id === "cs_open" ? { status: "open", payment_status: "unpaid" } : { status: "expired", payment_status: "unpaid" },
    );
    const summary = await reconcileStripePendings();
    expect(finalize).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ checked: 2, finalized: 0 });
    expect(store.get("pending_booking:OPEN")!.ttl).toBe(3 * 3600);
  });

  it("extends a delayed payment's pending once, then leaves it", async () => {
    await stashPending("LATE", pending({ stripeSessionId: "cs_late" }));
    retrieve.mockResolvedValue({ status: "complete", payment_status: "unpaid", mode: "payment" });
    await reconcileStripePendings();
    expect(store.get("pending_booking:LATE")!.ttl).toBe(ASYNC_PAYMENT_TTL_SECONDS);
    const put = vi.spyOn(kv, "put");
    await reconcileStripePendings();
    expect(put).not.toHaveBeenCalled();
    put.mockRestore();
    expect(finalize).not.toHaveBeenCalled();
  });

  it("keeps going past a Stripe error on one pending", async () => {
    await stashPending("BAD", pending({ stripeSessionId: "cs_bad" }));
    await stashPending("OK", pending({ stripeSessionId: "cs_ok" }));
    retrieve.mockImplementation(async (_a: string, id: string) => {
      if (id === "cs_bad") throw new Error("Stripe 500");
      return { status: "complete", payment_status: "paid", mode: "payment" };
    });
    finalize.mockResolvedValue({ reference: "OK", status: "confirmed" });
    const summary = await reconcileStripePendings();
    expect(summary).toMatchObject({ checked: 2, finalized: 1, errors: 1 });
    expect(finalize).toHaveBeenCalledWith("OK", "cs_ok");
  });
});
