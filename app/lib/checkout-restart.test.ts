import { beforeEach, describe, expect, it, vi } from "vitest";

import { makeTestD1 } from "./test-d1";

// resolveWebCheckoutIntent when the first attempt at a stay is dead.
const { sqlite, d1 } = makeTestD1();
const h = vi.hoisted(() => ({ kv: new Map<string, string>(), booking: vi.fn(), releaseHold: vi.fn(), minted: 0 }));

vi.mock("cloudflare:workers", () => ({
  env: {
    DB: d1,
    CONFIG_KV: {
      get: async (k: string) => h.kv.get(k) ?? null,
      put: async (k: string, v: string) => void h.kv.set(k, v),
      delete: async (k: string) => void h.kv.delete(k),
    },
  },
  waitUntil: () => {},
}));
vi.mock("./bookings.server", () => ({
  generateReference: () => `REF${++h.minted}`,
  getBookingByReference: async (_pid: string, ref: string) => h.booking(ref),
}));
vi.mock("./vouchers.server", () => ({ releaseGiftHold: (...a: unknown[]) => h.releaseHold(...a) }));

const { claimCheckoutReference, resolveWebCheckoutIntent, writeWebCheckoutIdem } = await import("./checkout-idem.server");
const { stashPending } = await import("./pending-bookings.server");

const NOW = Date.now();
const url = "https://checkout.stripe.com/s/1";
const resolve = () => resolveWebCheckoutIntent("p1", "fp", (r) => `/confirmation/${r}`, NOW);

/** A first submit that got as far as a payment page. */
async function paying(expiresAt: number) {
  const reference = await claimCheckoutReference("p1", "fp");
  await stashPending(reference, {
    pid: "p1",
    paymentUrl: url,
    paymentUrlExpiresAt: expiresAt,
    voucherRedemption: { code: "GIFT", amount: 10 },
  } as never);
  await writeWebCheckoutIdem("p1", "fp", { kind: "payment", reference, url, expiresAt });
  return reference;
}

beforeEach(() => {
  h.kv.clear();
  h.booking.mockReset();
  h.releaseHold.mockReset();
  try {
    sqlite.exec("DELETE FROM checkout_intent");
  } catch {
    // Created by the first claim.
  }
});

describe("submitting the same stay again", () => {
  it("returns to the payment page while it is open", async () => {
    await paying(NOW + 1000);
    expect(await resolve()).toEqual({ kind: "redirect", url, document: false });
  });

  it("starts under a new reference once the page has closed, and frees the voucher", async () => {
    const old = await paying(NOW - 1000);
    const next = await resolve();
    expect(next.kind).toBe("continue");
    expect(next).not.toEqual({ kind: "continue", reference: old });
    expect(h.releaseHold).toHaveBeenCalledWith("p1", "GIFT", old);
  });

  it("starts under a new reference after a failed booking, not at its old payment page", async () => {
    const old = await paying(NOW + 1000);
    h.booking.mockImplementation((ref) => (ref === old ? { status: "failed", reference: old } : undefined));
    const next = await resolve();
    expect(next.kind).toBe("continue");
    expect(next).not.toEqual({ kind: "continue", reference: old });
  });

  it("gives two simultaneous submits the same new reference", async () => {
    await paying(NOW - 1000);
    const [a, b] = await Promise.all([resolve(), resolve()]);
    expect(a.kind).toBe("continue");
    expect(a).toEqual(b);
  });
});
