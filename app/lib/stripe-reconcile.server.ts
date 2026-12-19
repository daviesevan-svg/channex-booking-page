// Backstop for Stripe bookings that nothing else finalized.
//
// A Stripe booking is normally created by the guest's return to
// /checkout/complete, with the webhook as a safety net. Both can miss: a guest
// paying with MB WAY approves in another app and never comes back to the tab,
// and the platform's webhook endpoint was deleted from under us once (Dec 2026,
// ref G9ZQ0JTX: paid, no booking). This cron looks every Stripe pending up
// directly, so a paid session becomes a booking within minutes whatever
// happened to the browser or the webhook.
//
// Safe to run alongside both: finalizeFromStripeSession re-binds the session to
// the pending and finalize is idempotent by reference.
import { retrieveCheckoutSession } from "./stripe.server";
import { finalizeFromStripeSession } from "./booking-finalize.server";
import { getPending, holdPendingForAsyncPayment, listStripePendings } from "./pending-bookings.server";
import { decideReconcile, type ReconcileAction } from "./stripe-reconcile";
import { BOOKING_TRACE_EVENTS, logBookingTrace, outcomeOfRecord, safeTraceError, traceErrorKind, tracePayment } from "./booking-trace";

/** A run touches at most this many pendings. Each is one Stripe GET (two when
 *  it finalizes), well inside a cron invocation's subrequest budget. */
const MAX_PER_RUN = 40;

export interface ReconcileSummary {
  checked: number;
  finalized: number;
  awaiting: number;
  errors: number;
}

export async function reconcileStripePendings(): Promise<ReconcileSummary> {
  const summary: ReconcileSummary = { checked: 0, finalized: 0, awaiting: 0, errors: 0 };
  const entries = await listStripePendings(MAX_PER_RUN);
  for (const entry of entries) {
    summary.checked++;
    const started = Date.now();
    let action: ReconcileAction | "error" = "error";
    try {
      const session = await retrieveCheckoutSession(entry.account, entry.sessionId);
      action = decideReconcile(session);
      if (action === "finalize") {
        const record = await finalizeFromStripeSession(entry.ref, entry.sessionId);
        if (record) summary.finalized++;
        logBookingTrace({
          event: BOOKING_TRACE_EVENTS.stripeReconcile,
          reference: entry.ref,
          provider: "stripe",
          session_id: entry.sessionId,
          ...tracePayment(record?.payment),
          pending_found: Boolean(record),
          outcome: record ? outcomeOfRecord(record) : "no_pending",
          duration_ms: Date.now() - started,
        });
        continue;
      }
      if (action === "await_async") {
        summary.awaiting++;
        // Re-put once with the longer TTL; already-held entries are left alone.
        if (!entry.async) {
          const pending = await getPending(entry.ref);
          if (pending) await holdPendingForAsyncPayment(entry.ref, { ...pending, stripeSessionId: entry.sessionId });
        }
      }
      // "open" and "expired" need nothing: an open session may still be paid,
      // an expired one's pending lapses on its own 3-hour TTL.
    } catch (e) {
      summary.errors++;
      const message = safeTraceError(e);
      logBookingTrace({
        event: BOOKING_TRACE_EVENTS.stripeReconcile,
        reference: entry.ref,
        provider: "stripe",
        session_id: entry.sessionId,
        outcome: "error",
        error: message,
        error_kind: traceErrorKind(e, message),
        duration_ms: Date.now() - started,
      });
    }
  }
  if (summary.checked > 0) console.log(`[cron] stripe reconcile ${JSON.stringify(summary)}`);
  return summary;
}
