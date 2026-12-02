import type { Route } from "./+types/api.stripe-webhook";
import { getConfig } from "~/lib/config.server";
import { verifyWebhook } from "~/lib/stripe.server";
import { finalizeFromStripeSession } from "~/lib/booking-finalize.server";
import { finalizeVoucherFromStripeSession } from "~/lib/voucher-purchase.server";
import { SessionBindError, refsFromStripeCheckoutEvent } from "~/lib/stripe-session-bind";
import { BOOKING_TRACE_EVENTS, logBookingTrace, outcomeOfRecord, safeTraceError, traceErrorKind, tracePayment } from "~/lib/booking-trace";

interface StripeEvent {
  type?: string;
  data?: { object?: Record<string, unknown> };
}

// POST /api/stripe-webhook — Stripe's authoritative payment confirmation. The
// return URL usually finalizes first; this is the backstop if the guest closes
// the tab. finalizeBooking is idempotent by reference, so double-firing is safe.
export async function action({ request }: Route.ActionArgs) {
  const started = Date.now();
  const raw = await request.text();
  const sig = request.headers.get("stripe-signature");
  const secret = getConfig().stripeWebhookSecret ?? "";

  let event: StripeEvent;
  try {
    event = (await verifyWebhook(raw, sig, secret, Math.floor(Date.now() / 1000))) as StripeEvent;
  } catch {
    logBookingTrace({
      event: BOOKING_TRACE_EVENTS.stripeWebhook,
      outcome: "error",
      error: "invalid signature",
      http_status: 400,
      duration_ms: Date.now() - started,
    });
    return new Response("invalid signature", { status: 400 });
  }

  const completed = refsFromStripeCheckoutEvent(event);
  if (completed && completed.kind !== "voucher") {
    // Re-fetch the session on the connected account for authoritative status +
    // card details, then bind it to the pending (client_reference_id + pid).
    // Idempotent finalize handles a race with the return URL. A swapped
    // session is SessionBindError — fail closed, ack the event (no retry).
    try {
      const record = await finalizeFromStripeSession(completed.ref, completed.sessionId);
      logBookingTrace({
        event: BOOKING_TRACE_EVENTS.stripeWebhook,
        reference: completed.ref,
        provider: "stripe",
        session_id: completed.sessionId,
        ...tracePayment(record?.payment),
        payment_id: record?.payment?.paymentIntentId || completed.sessionId,
        pending_found: Boolean(record),
        outcome: record ? outcomeOfRecord(record) : "no_pending",
        error: record ? undefined : "pending KV missing or payment not complete",
        error_kind: record ? undefined : "pending_missing",
        http_status: 200,
        duration_ms: Date.now() - started,
      });
    } catch (e) {
      const message = safeTraceError(e);
      const kind = traceErrorKind(e, message);
      logBookingTrace({
        event: BOOKING_TRACE_EVENTS.stripeWebhook,
        reference: completed.ref,
        provider: "stripe",
        session_id: completed.sessionId,
        payment_id: completed.sessionId,
        outcome: kind === "bind" ? "rejected" : "error",
        error: message,
        error_kind: kind,
        // Bind errors are acked. Anything else, including D1, is 500 so Stripe retries.
        http_status: e instanceof SessionBindError ? 200 : 500,
        duration_ms: Date.now() - started,
      });
      if (e instanceof SessionBindError) {
        console.error(`[stripe-webhook] reject ${completed.ref}: ${e.message}`);
      } else {
        throw e;
      }
    }
  } else if (completed?.kind === "voucher") {
    try {
      await finalizeVoucherFromStripeSession(completed.ref, completed.sessionId);
    } catch (e) {
      if (!(e instanceof SessionBindError)) throw e;
    }
  }
  return Response.json({ received: true });
}

// Not part of the contract; respond clearly to a stray GET.
export function loader() {
  return Response.json({ ok: false, error: "POST webhooks here" }, { status: 405 });
}
