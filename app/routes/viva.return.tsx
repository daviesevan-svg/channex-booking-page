import { redirect } from "react-router";

import type { Route } from "./+types/viva.return";
import { getBookingByReference, type BookingRecord } from "~/lib/bookings.server";
import { deletePending, getPending, getVivaOrder } from "~/lib/pending-bookings.server";
import { finalizeBooking, paymentFromVivaTransaction, rejectMismatchedVivaPayment } from "~/lib/booking-finalize.server";
import { SessionBindError } from "~/lib/stripe-session-bind";
import { getVivaConfig } from "~/lib/overrides.server";
import { retrieveVivaTransaction } from "~/lib/viva.server";
import { basePath, homePath } from "~/lib/base";
import { BOOKING_TRACE_EVENTS, logBookingTrace, outcomeOfRecord, safeTraceError, traceErrorKind, tracePayment } from "~/lib/booking-trace";

// Viva sends the guest here after paying. Unlike Stripe, the success URL is
// configured statically on the property's Viva payment source, so it can't
// carry our reference — the guest arrives with only ?s={orderCode}&t={txId},
// and the order-code mapping stashed at checkout finds the pending booking.
// The transaction is re-verified against Viva's API (the ?t= parameter is
// guest-controlled), then finalized exactly like the Stripe return URL —
// idempotent, because the webhook may have raced us.
export async function loader({ request }: Route.LoaderArgs) {
  const started = Date.now();
  const url = new URL(request.url);
  const orderCode = (url.searchParams.get("s") || "").replace(/\D/g, "");
  const transactionId = url.searchParams.get("t") || "";
  const trace = (fields: Parameters<typeof logBookingTrace>[0]) =>
    logBookingTrace({
      provider: "viva",
      order_code: orderCode,
      transaction_id: transactionId,
      payment_id: transactionId,
      duration_ms: Date.now() - started,
      ...fields,
    });
  if (!orderCode) {
    trace({ event: BOOKING_TRACE_EVENTS.vivaReturn, outcome: "error", error: "missing order code", http_status: 302 });
    throw redirect("/");
  }

  const order = await getVivaOrder(orderCode);
  if (!order) {
    trace({
      event: BOOKING_TRACE_EVENTS.vivaReturn,
      pending_found: false,
      outcome: "no_pending",
      error: "viva order mapping missing",
      error_kind: "pending_missing",
      http_status: 302,
    });
    throw redirect("/"); // expired / unknown — nowhere better to send them
  }

  const base = basePath(order.channel || undefined);
  const pending = await getPending(order.ref);
  const params = new URLSearchParams(pending?.returnParams ?? "");
  const outcomeUrl = (rec: BookingRecord) => {
    const p = new URLSearchParams(params);
    if (rec.status === "failed") {
      p.set("status", "failed");
      if (rec.payment?.refund) p.set("refunded", "1");
    }
    return `${base}/confirmation/${order.ref}?${p.toString()}`;
  };

  // Webhook already finalized it → straight to the matching outcome.
  const already = await getBookingByReference(order.pid, order.ref);
  if (already) {
    await deletePending(order.ref);
    trace({
      event: BOOKING_TRACE_EVENTS.vivaReturn,
      reference: order.ref,
      pid: order.pid,
      ...tracePayment(already.payment),
      pending_found: true,
      outcome: outcomeOfRecord(already),
      http_status: 302,
    });
    throw redirect(outcomeUrl(already));
  }
  if (!pending) {
    trace({
      event: BOOKING_TRACE_EVENTS.vivaReturn,
      reference: order.ref,
      pid: order.pid,
      pending_found: false,
      outcome: "no_pending",
      error: "pending KV missing",
      error_kind: "pending_missing",
      http_status: 302,
    });
    throw redirect(homePath(order.channel || undefined)); // expired / unknown
  }

  // Back to checkout with the guest's cart intact if the payment can't be
  // confirmed. `sim` is an outcome flag for the confirmation page, not a
  // checkout input — strip it.
  const back = new URLSearchParams(params);
  back.delete("sim");
  const checkoutUrl = `${base}/checkout?${back.toString()}`;
  if (!transactionId) throw redirect(checkoutUrl);

  const viva = await getVivaConfig(order.pid);
  if (!viva) throw redirect(checkoutUrl); // disconnected mid-checkout

  let payment;
  try {
    const tx = await retrieveVivaTransaction(viva, transactionId);
    payment = paymentFromVivaTransaction(viva, orderCode, transactionId, tx);
  } catch (e) {
    const message = safeTraceError(e);
    trace({
      event: BOOKING_TRACE_EVENTS.vivaReturn,
      reference: order.ref,
      pid: order.pid,
      pending_found: true,
      outcome: "error",
      error: message,
      error_kind: traceErrorKind(e, message),
      http_status: 302,
    });
    throw redirect(checkoutUrl);
  }
  if (!payment) {
    trace({
      event: BOOKING_TRACE_EVENTS.vivaReturn,
      reference: order.ref,
      pid: order.pid,
      pending_found: true,
      outcome: "error",
      error: "payment not complete",
      error_kind: "unpaid",
      http_status: 302,
    });
    throw redirect(checkoutUrl); // not completed
  }

  let record;
  try {
    record = await finalizeBooking(pending, payment, pending.origin);
  } catch (e) {
    const message = safeTraceError(e);
    const kind = traceErrorKind(e, message);
    if (e instanceof SessionBindError) {
      // The charge doesn't match the stay (amount/currency). Refund it rather
      // than keep it, then back to checkout with a notice — the guest must not
      // arrive at an empty form with their money silently gone.
      await rejectMismatchedVivaPayment(viva, payment, order.ref, e);
      trace({
        event: BOOKING_TRACE_EVENTS.vivaReturn,
        reference: order.ref,
        pid: order.pid,
        ...tracePayment(payment),
        pending_found: true,
        outcome: "rejected",
        error: message,
        error_kind: "bind",
        http_status: 302,
      });
      back.set("notice", "refunded");
      throw redirect(`${base}/checkout?${back.toString()}`);
    }
    trace({
      event: BOOKING_TRACE_EVENTS.vivaReturn,
      reference: order.ref,
      pid: order.pid,
      ...tracePayment(payment),
      pending_found: true,
      outcome: "error",
      error: message,
      error_kind: kind,
      http_status: 500,
    });
    throw e;
  }
  await deletePending(order.ref);
  trace({
    event: BOOKING_TRACE_EVENTS.vivaReturn,
    reference: order.ref,
    pid: order.pid,
    ...tracePayment(record.payment),
    pending_found: true,
    outcome: outcomeOfRecord(record),
    http_status: 302,
  });
  throw redirect(outcomeUrl(record));
}

export default function VivaReturn() {
  return null; // loader always redirects
}
