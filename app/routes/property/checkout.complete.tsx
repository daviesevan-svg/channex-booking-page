import { redirect } from "react-router";

import type { Route } from "./+types/checkout.complete";
import { getBookingByReference, type BookingRecord } from "~/lib/bookings.server";
import { deletePending, getPending } from "~/lib/pending-bookings.server";
import { finalizeFromStripeSession } from "~/lib/booking-finalize.server";
import { SessionBindError } from "~/lib/stripe-session-bind";
import { resolveRequestProperty } from "~/lib/property-scope.server";
import { basePath, homePath } from "~/lib/base";
import { stripInternalParams } from "~/lib/internal-params";
import { BOOKING_TRACE_EVENTS, logBookingTrace, outcomeOfRecord, safeTraceError, traceErrorKind, tracePayment } from "~/lib/booking-trace";

// Stripe sends the guest here after paying. We retrieve the session to confirm
// payment, finalize the booking (idempotent — the webhook may have raced us),
// and forward to the confirmation page. The cart params ride along on the URL so
// confirmation can render even if the webhook finalized first.
export async function loader({ params, request }: Route.LoaderArgs) {
  const started = Date.now();
  const url = new URL(request.url);
  // `channel` is the URL segment (may be a slug) used for redirects so the pretty
  // URL survives; `pid` is the resolved id used to look bookings up.
  const channel = params.channelId;
  const pid = await resolveRequestProperty(channel, request);
  const ref = url.searchParams.get("ref") || "";
  const sessionId = url.searchParams.get("session_id") || "";

  const fwd = new URLSearchParams(url.searchParams);
  fwd.delete("session_id");
  fwd.delete("ref");
  // Everything below redirects to a URL built from `fwd`, so React Router's
  // internal params must not ride along into the address bar (internal-params.ts).
  stripInternalParams(fwd);
  const checkoutUrl = `${basePath(channel)}/checkout?${fwd.toString()}`;
  const trace = (fields: Parameters<typeof logBookingTrace>[0]) =>
    logBookingTrace({ reference: ref, pid, provider: "stripe", session_id: sessionId, payment_id: sessionId, duration_ms: Date.now() - started, ...fields });
  if (!ref || !sessionId) {
    trace({ event: BOOKING_TRACE_EVENTS.stripeReturn, outcome: "error", error: "missing ref or session", http_status: 302 });
    throw redirect(homePath(channel));
  }

  // Confirmation URL that tells the truth: a booking that failed to finalize
  // (Channex rejected it, or it sold out and was auto-refunded) must NOT land the
  // paid guest on a success page. Carry the outcome so confirmation can show it.
  const outcomeUrl = (rec: BookingRecord) => {
    const p = new URLSearchParams(fwd);
    if (rec.status === "failed") {
      p.set("status", "failed");
      if (rec.payment?.refund) p.set("refunded", "1");
    }
    return `${basePath(channel)}/confirmation/${ref}?${p.toString()}`;
  };

  // Webhook already finalized it → straight to the matching outcome.
  const already = await getBookingByReference(pid, ref);
  if (already) {
    await deletePending(ref);
    trace({
      event: BOOKING_TRACE_EVENTS.stripeReturn,
      ...tracePayment(already.payment),
      pending_found: true,
      outcome: outcomeOfRecord(already),
      http_status: 302,
    });
    throw redirect(outcomeUrl(already));
  }

  const pending = await getPending(ref);
  if (!pending) {
    trace({
      event: BOOKING_TRACE_EVENTS.stripeReturn,
      pending_found: false,
      outcome: "no_pending",
      error: "pending KV missing",
      error_kind: "pending_missing",
      http_status: 302,
    });
    throw redirect(homePath(channel)); // expired / unknown
  }

  let record;
  try {
    record = await finalizeFromStripeSession(ref, sessionId);
  } catch (e) {
    // Unbound / mismatched session: fail closed (no inventory, no Channex).
    // Retrieve failures (guest backed out, Stripe blip) land here too.
    const message = safeTraceError(e);
    const kind = traceErrorKind(e, message);
    if (e instanceof SessionBindError) console.error(`[checkout.complete] ${e.message}`);
    trace({
      event: BOOKING_TRACE_EVENTS.stripeReturn,
      pending_found: true,
      outcome: kind === "bind" ? "rejected" : "error",
      error: message,
      error_kind: kind,
      http_status: 302,
    });
    throw redirect(checkoutUrl);
  }
  if (!record) {
    trace({
      event: BOOKING_TRACE_EVENTS.stripeReturn,
      pending_found: true,
      outcome: "error",
      error: "payment not complete",
      error_kind: "unpaid",
      http_status: 302,
    });
    throw redirect(checkoutUrl); // not completed (guest backed out)
  }
  trace({
    event: BOOKING_TRACE_EVENTS.stripeReturn,
    ...tracePayment(record.payment),
    pending_found: true,
    outcome: outcomeOfRecord(record),
    http_status: 302,
  });
  throw redirect(outcomeUrl(record));
}

export default function CheckoutComplete() {
  return null; // loader always redirects
}
