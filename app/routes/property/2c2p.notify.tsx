import type { Route } from "./+types/2c2p.notify";
import { finalizeFromC2pInvoice } from "~/lib/booking-finalize.server";
import { resolveRequestPropertyOrNull } from "~/lib/property-scope.server";
import { isTransientD1Error } from "~/lib/d1.server";
import { BOOKING_TRACE_EVENTS, logBookingTrace, outcomeOfRecord, safeTraceError, traceErrorKind, tracePayment } from "~/lib/booking-trace";

// 2C2P's server-to-server result (backendReturnUrl) — the backstop for a guest
// who paid and closed the tab before the return leg. Given per payment, so it
// carries ?ref= like the return URL.
//
// The body is a `{payload: <JWT>}` signed with the merchant's secret key. It
// is deliberately NOT what the booking is finalized against: the reference in
// the URL is used only as a lookup key and the outcome is re-read from 2C2P's
// Payment Inquiry inside finalizeFromC2pInvoice — the same path as the return
// leg, so the two cannot disagree and neither can a forged POST. Idempotent
// via claimBooking, so racing the return URL is safe.
//
// A business failure is 2xx so 2C2P does not replay a payment we already
// refused. D1 overload is 503: nothing was committed, and 2C2P retries
// non-2xx. The guest return leg re-verifies either way. Stripe is unchanged.
export async function action({ request, params }: Route.ActionArgs) {
  const started = Date.now();
  const url = new URL(request.url);
  const ref = url.searchParams.get("ref") || "";
  if (!ref) return Response.json({ ok: false, error: "missing ref" }, { status: 400 });
  const pid = await resolveRequestPropertyOrNull(params.channelId, request);
  if (!pid) return Response.json({ ok: false }, { status: 404 });
  try {
    const record = await finalizeFromC2pInvoice(pid, ref);
    logBookingTrace({
      event: BOOKING_TRACE_EVENTS.c2pNotify,
      reference: ref,
      pid,
      provider: "2c2p",
      ...tracePayment(record?.payment),
      payment_id: record?.payment?.transactionId || ref,
      pending_found: Boolean(record),
      outcome: record ? outcomeOfRecord(record) : "no_pending",
      error: record ? undefined : "pending KV missing or payment not complete",
      error_kind: record ? undefined : "pending_missing",
      http_status: 200,
      duration_ms: Date.now() - started,
    });
    return Response.json({ received: true, finalized: Boolean(record) });
  } catch (e) {
    const message = safeTraceError(e);
    const kind = traceErrorKind(e, message);
    const retry = isTransientD1Error(e);
    console.log(`[2c2p-notify] finalize failed ref=${ref} pid=${pid}: ${message}`);
    logBookingTrace({
      event: BOOKING_TRACE_EVENTS.c2pNotify,
      reference: ref,
      pid,
      provider: "2c2p",
      payment_id: ref,
      outcome: kind === "bind" ? "rejected" : "error",
      error: message,
      error_kind: kind,
      http_status: retry ? 503 : 200,
      duration_ms: Date.now() - started,
    });
    if (retry) return Response.json({ received: false, finalized: false }, { status: 503 });
    return Response.json({ received: true, finalized: false });
  }
}

// A GET here is a person (or 2C2P's URL check) looking — say what it is.
export async function loader() {
  return Response.json({ ok: true, endpoint: "2c2p-notify" });
}

// No default export on purpose: that makes this a resource route, so the JSON
// above goes back as-is. With a component, React Router would treat 2C2P's
// POST as a document request and answer with a rendered HTML page instead.
