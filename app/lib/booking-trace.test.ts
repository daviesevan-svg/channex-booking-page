import { afterEach, describe, expect, it, vi } from "vitest";

import {
  BOOKING_TRACE_EVENTS,
  bookingTraceRecord,
  logBookingTrace,
  outcomeOfRecord,
  safeTraceError,
  traceErrorKind,
  tracePayment,
} from "./booking-trace";

describe("booking trace", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("logs one flat object so Workers Logs can index each field", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    logBookingTrace({
      event: BOOKING_TRACE_EVENTS.stripeWebhook,
      reference: "6FEM4VRB",
      pid: "439ec597-8caf-47be-b07d-663a9602c79c",
      provider: "stripe",
      payment_id: "pi_123",
      session_id: "cs_123",
      amount: 180,
      currency: "eur",
      pending_found: false,
      outcome: "no_pending",
      error: "pending KV missing",
      error_kind: "pending_missing",
      http_status: 200,
      duration_ms: 12.4,
    });
    expect(spy).toHaveBeenCalledTimes(1);
    const line = spy.mock.calls[0][0] as Record<string, unknown>;
    expect(spy.mock.calls[0]).toHaveLength(1);
    expect(line).toEqual({
      message: "booking_trace stripe.webhook 6FEM4VRB",
      event: "stripe.webhook",
      outcome: "no_pending",
      reference: "6FEM4VRB",
      pid: "439ec597-8caf-47be-b07d-663a9602c79c",
      provider: "stripe",
      payment_id: "pi_123",
      session_id: "cs_123",
      amount: 180,
      currency: "EUR",
      pending_found: false,
      error: "pending KV missing",
      error_kind: "pending_missing",
      http_status: 200,
      duration_ms: 12,
    });
    for (const value of Object.values(line)) {
      expect(["string", "number", "boolean"]).toContain(typeof value);
    }
  });

  it("drops card data, secrets, and email addresses", () => {
    const record = bookingTraceRecord({
      event: "checkout.submit",
      outcome: "error",
      reference: "guest@hotel.com",
      payment_id: "sk_live_abc123secret",
      error: "card 4242424242424242 for guest@hotel.com failed sk_test_abc whsec_xyz",
    });
    expect(record.reference).toBeUndefined();
    expect(record.payment_id).toBeUndefined();
    expect(record.error).not.toContain("4242");
    expect(record.error).not.toContain("@");
    expect(record.error).not.toContain("sk_test");
    expect(record.error).not.toContain("whsec_");
    expect(record.error).toContain("[redacted]");
  });

  it("keeps provider charge ids and omits card brand and last4", () => {
    expect(tracePayment({
      provider: "stripe",
      amount: 10,
      currency: "GBP",
      sessionId: "cs_1",
      paymentIntentId: "pi_1",
      transactionId: undefined,
    })).toEqual({
      provider: "stripe",
      amount: 10,
      currency: "GBP",
      payment_id: "pi_1",
      session_id: "cs_1",
    });
    expect(tracePayment({ provider: "viva", sessionId: "12345", transactionId: "tx-1", amount: 5, currency: "EUR" })).toMatchObject({
      order_code: "12345",
      transaction_id: "tx-1",
      payment_id: "tx-1",
    });
    expect(tracePayment({ provider: "2c2p", transactionId: "tran-9", amount: 1, currency: "THB" }).payment_id).toBe("tran-9");
  });

  it("names a D1 failure and a missing pending explicitly", () => {
    const d1 = new Error("D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.");
    expect(traceErrorKind(d1)).toBe("d1");
    expect(safeTraceError(d1)).toContain("D1 DB is overloaded");
    expect(traceErrorKind(Object.assign(new Error("amount mismatch"), { name: "SessionBindError" }))).toBe("bind");
    expect(outcomeOfRecord({ status: "failed", payment: { refund: { id: "re_1" } } })).toBe("refunded");
    expect(outcomeOfRecord({ status: "failed", payment: {} })).toBe("failed");
    expect(outcomeOfRecord({ status: "confirmed" })).toBe("confirmed");
  });
});
