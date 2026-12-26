import { describe, expect, it } from "vitest";

import {
  canonicalCheckoutIntent,
  decideWebCheckoutReplay,
  hashCheckoutIntent,
  type CheckoutIntentParts,
} from "./checkout-idem";

const stay = (over: Partial<CheckoutIntentParts> = {}): CheckoutIntentParts => ({
  pid: "prop-1",
  checkin: "2026-09-01",
  checkout: "2026-09-03",
  currency: "GBP",
  adults: 2,
  childrenAge: [4],
  cart: "room-a:rate-b:2",
  extras: "",
  promo: "",
  voucher: "",
  email: "jamie@email.com",
  firstName: "Jamie",
  lastName: "Doyle",
  phone: "+44 20 0000",
  ...over,
});

describe("canonicalCheckoutIntent", () => {
  it("is stable for the same stay and guest, ignoring email case and padding", () => {
    const a = canonicalCheckoutIntent(stay({ email: "Jamie@Email.com", firstName: " Jamie " }));
    const b = canonicalCheckoutIntent(stay({ email: "jamie@email.com", firstName: "Jamie" }));
    expect(a).toBe(b);
  });

  it("changes when the guest, cart, extras, promo, or voucher change", () => {
    const base = canonicalCheckoutIntent(stay());
    expect(canonicalCheckoutIntent(stay({ email: "other@email.com" }))).not.toBe(base);
    expect(canonicalCheckoutIntent(stay({ cart: "room-a:rate-b:2,room-c:rate-d:2" }))).not.toBe(base);
    expect(canonicalCheckoutIntent(stay({ extras: '{"l":[[{"id":"x"}]]}' }))).not.toBe(base);
    expect(canonicalCheckoutIntent(stay({ promo: "SUMMER10" }))).not.toBe(base);
    expect(canonicalCheckoutIntent(stay({ voucher: "RP-AAAA-BBBB" }))).not.toBe(base);
    expect(canonicalCheckoutIntent(stay({ checkin: "2026-09-02" }))).not.toBe(base);
  });

  it("does not include a payable amount — resubmits reuse the first pending, they do not re-price", () => {
    expect(canonicalCheckoutIntent(stay())).not.toMatch(/due|total|amount|grand/i);
  });
});

describe("hashCheckoutIntent", () => {
  it("is a 64-char hex digest and matches for equal canonical forms", async () => {
    const a = await hashCheckoutIntent(canonicalCheckoutIntent(stay()));
    const b = await hashCheckoutIntent(canonicalCheckoutIntent(stay({ email: "JAMIE@email.com" })));
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).toBe(b);
  });
});

describe("decideWebCheckoutReplay", () => {
  const now = Date.parse("2026-12-26T12:00:00Z");
  const decide = (input: Partial<Parameters<typeof decideWebCheckoutReplay>[0]>) =>
    decideWebCheckoutReplay({ cached: null, booking: null, pendingLink: null, now, ...input });
  const url = "https://checkout.stripe.com/s/1";
  const paying = { kind: "payment" as const, reference: "ABC123", url, expiresAt: now + 1 };

  it("replays a payment link while its page is still payable", () => {
    expect(decide({ cached: paying })).toEqual({ kind: "payment", url });
    // Written before links recorded their expiry, or a gateway we don't know it for.
    expect(decide({ cached: { kind: "payment", reference: "ABC123", url } })).toEqual({ kind: "payment", url });
  });

  it("reuses the pending booking's link when KV has not caught up", () => {
    expect(decide({ pendingLink: { url, expiresAt: now + 1 } })).toEqual({ kind: "payment", url });
  });

  it("starts again once the payment page has closed", () => {
    expect(decide({ cached: { ...paying, expiresAt: now } })).toEqual({ kind: "restart" });
    expect(decide({ pendingLink: { url, expiresAt: now } })).toEqual({ kind: "restart" });
  });

  it("does not start again while a slow payment is settling", () => {
    expect(decide({ cached: { ...paying, expiresAt: now }, awaitingPayment: true })).toEqual({ kind: "payment", url });
  });

  it("never sends the guest of a standing booking back to pay", () => {
    for (const status of ["processing", "confirmed", "simulated"]) {
      expect(decide({ cached: paying, booking: { status, lifecycle: "active", reference: "ABC123" } })).toEqual({
        kind: "confirmed",
        reference: "ABC123",
      });
    }
  });

  it("starts again after a failed or cancelled booking, whatever the cache says", () => {
    for (const cached of [paying, { kind: "confirmed" as const, reference: "ABC123" }, null]) {
      expect(decide({ cached, booking: { status: "failed", reference: "ABC123" } })).toEqual({ kind: "restart" });
      expect(
        decide({ cached, booking: { status: "confirmed", lifecycle: "cancelled", reference: "ABC123" } }),
      ).toEqual({ kind: "restart" });
    }
  });

  it("sends a second uncarded submit to the existing confirmation", () => {
    expect(decide({ cached: { kind: "confirmed", reference: "ABC123" } })).toEqual({ kind: "confirmed", reference: "ABC123" });
  });

  it("returns null for a first submit (or an in-flight one with no URL yet)", () => {
    expect(decide({})).toBeNull();
  });
});
