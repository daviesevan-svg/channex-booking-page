// One structured line per payment/booking step.
//
// Workers Logs indexes each key of an object passed to console.log (it does
// not index fields buried in a string). Keep every value a string, number, or
// boolean, and never put a card, a secret, or guest PII on the object.
// https://developers.cloudflare.com/workers/observability/logs/workers-logs/#logging-structured-json-objects

export const BOOKING_TRACE_EVENTS = {
  checkoutSubmit: "checkout.submit",
  claim: "booking.claim",
  finalize: "booking.finalize",
  channexPush: "booking.channex_push",
  recover: "booking.recover",
  stripeWebhook: "stripe.webhook",
  stripeReturn: "stripe.return",
  stripeReconcile: "stripe.reconcile",
  vivaWebhook: "viva.webhook",
  vivaReturn: "viva.return",
  iyzicoReturn: "iyzico.return",
  c2pReturn: "c2p.return",
  c2pNotify: "c2p.notify",
} as const;

export type BookingTraceEvent = (typeof BOOKING_TRACE_EVENTS)[keyof typeof BOOKING_TRACE_EVENTS];

/** `claimed` / `duplicate` are the claim latch. `processing` is a caller that found
 *  another attempt still working on the booking. `pending_payment` is the
 *  redirect onto a hosted payment page, before any booking row exists. */
export type BookingTraceOutcome =
  | "confirmed"
  | "processing"
  | "failed"
  | "refunded"
  | "rejected"
  | "no_pending"
  | "error"
  | "pending_payment"
  | "claimed"
  | "duplicate";

export type BookingTraceErrorKind = "d1" | "pending_missing" | "bind" | "channex" | "unpaid" | "error";

export interface BookingTraceInput {
  event: BookingTraceEvent;
  outcome: BookingTraceOutcome;
  reference?: string;
  pid?: string;
  provider?: string;
  /** PaymentIntent, Viva transaction, iyzico payment id, or 2C2P tranRef. */
  payment_id?: string;
  session_id?: string;
  order_code?: string;
  transaction_id?: string;
  amount?: number;
  currency?: string;
  pending_found?: boolean;
  error?: string;
  error_kind?: BookingTraceErrorKind;
  http_status?: number;
  duration_ms?: number;
}

const PROVIDERS = new Set(["stripe", "viva", "iyzico", "2c2p", "voucher"]);
const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const SECRET = /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]+|whsec_[A-Za-z0-9]+|(?:api[_-]?key|secret|password)\s*[:=]\s*\S+/gi;
const LONG_NUMBER = /\b(?:\d[ -]*?){13,19}\b/g;

/** Drop anything that is not a short opaque id. An email or a secret never
 *  survives even if a caller puts one in the reference slot. */
export function safeTraceId(value: string | undefined, max = 80): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max || trimmed.includes("@")) return undefined;
  if (/sk_|rk_|pk_|whsec_|secret|password|card/i.test(trimmed)) return undefined;
  return trimmed;
}

export function safeTraceError(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return raw
    .replace(EMAIL, "[redacted]")
    .replace(SECRET, "[redacted]")
    .replace(LONG_NUMBER, "[redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

export function traceErrorKind(error: unknown, message = safeTraceError(error)): BookingTraceErrorKind {
  if (/d1[_\s]|d1 db/i.test(message)) return "d1";
  if (error instanceof Error && error.name === "SessionBindError") return "bind";
  if (/channel manager/i.test(message)) return "channex";
  return "error";
}

export function outcomeOfRecord(record: { status: string; payment?: { refund?: unknown } | null }): BookingTraceOutcome {
  if (record.status === "failed") return record.payment?.refund ? "refunded" : "failed";
  if (record.status === "confirmed" || record.status === "simulated") return "confirmed";
  if (record.status === "processing") return "processing";
  return "error";
}

/** Ids only. Card brand, last4, customer, and payment-method ids stay off the log. */
export function tracePayment(payment?: {
  provider?: string;
  amount?: number;
  currency?: string;
  sessionId?: string;
  paymentIntentId?: string;
  transactionId?: string;
} | null): Pick<BookingTraceInput, "provider" | "amount" | "currency" | "payment_id" | "session_id" | "order_code" | "transaction_id"> {
  if (!payment?.provider || !PROVIDERS.has(payment.provider)) return {};
  const paymentId = payment.paymentIntentId || payment.transactionId || (payment.provider === "stripe" ? payment.sessionId : undefined);
  return {
    provider: payment.provider,
    amount: payment.amount,
    currency: payment.currency,
    payment_id: paymentId,
    ...(payment.provider === "stripe" && payment.sessionId ? { session_id: payment.sessionId } : {}),
    ...(payment.provider === "viva" && payment.sessionId ? { order_code: payment.sessionId } : {}),
    ...(payment.transactionId ? { transaction_id: payment.transactionId } : {}),
  };
}

/** Flat record Workers Logs can index. Unknown keys are dropped. */
export function bookingTraceRecord(input: BookingTraceInput): Record<string, string | number | boolean> {
  const reference = safeTraceId(input.reference, 40);
  const record: Record<string, string | number | boolean> = {
    message: `booking_trace ${input.event}${reference ? " " + reference : ""}`,
    event: input.event,
    outcome: input.outcome,
  };
  const put = (key: string, value: string | undefined) => {
    const safe = safeTraceId(value);
    if (safe) record[key] = safe;
  };
  put("reference", reference);
  put("pid", input.pid);
  if (input.provider && PROVIDERS.has(input.provider)) record.provider = input.provider;
  put("payment_id", input.payment_id);
  put("session_id", input.session_id);
  put("order_code", input.order_code);
  put("transaction_id", input.transaction_id);
  if (typeof input.amount === "number" && Number.isFinite(input.amount)) record.amount = input.amount;
  if (input.currency && /^[A-Za-z]{3}$/.test(input.currency)) record.currency = input.currency.toUpperCase();
  if (typeof input.pending_found === "boolean") record.pending_found = input.pending_found;
  if (input.error) {
    const error = safeTraceError(input.error);
    if (error) record.error = error;
  }
  if (input.error_kind) record.error_kind = input.error_kind;
  if (typeof input.http_status === "number" && Number.isFinite(input.http_status)) record.http_status = input.http_status;
  if (typeof input.duration_ms === "number" && Number.isFinite(input.duration_ms)) {
    record.duration_ms = Math.max(0, Math.round(input.duration_ms));
  }
  return record;
}

/** `console.log` of the object, not a string, so each field is its own key. */
export function logBookingTrace(input: BookingTraceInput): void {
  console.log(bookingTraceRecord(input));
}
