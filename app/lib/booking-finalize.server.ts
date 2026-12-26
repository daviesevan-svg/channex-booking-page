// The post-payment half of a booking: push to Channex, record, decrement
// inventory, email. Shared by the direct (no-payment) checkout path and the
// Stripe return URL + webhook. Idempotent by reference so the return URL and the
// webhook can't both create the booking.
import {
  claimBooking,
  getBooking,
  listProcessingBookings,
  newBookingAttempt,
  ownsBooking,
  retryRefusal,
  stayAvailabilityItems,
  transitionBooking,
  type BookingAttempt,
  type BookingRecord,
  type BookingStatus,
  type PaymentInfo,
  type RetryRefusal,
} from "./bookings.server";
import { availabilityShortfall, decrementAvailability } from "./ari/admin.server";
import { pushOpenChannelBooking, pushOpenChannelRevision } from "./open-channel.server";
import { getConfig } from "./config.server";
import { formatMoney, fromStripeMinor, toStripeMinor } from "./money";
import { refundBookingCharge } from "./refunds.server";
import { channexCharges } from "./channex-charges";
import { sendBookingEmails, sendBookingFailedEmail } from "./email.server";
import { deletePending, getPending, holdPendingForAsyncPayment, type PendingBooking } from "./pending-bookings.server";
import { isAwaitingAsyncPayment } from "./stripe-reconcile";
import { bookingSideEffects } from "./booking-side-effects";
import { releaseGiftHold, settleGiftHold } from "./vouchers.server";
import { createRefund, retrieveCheckoutSession, type CheckoutSession } from "./stripe.server";
import {
  SessionBindError,
  assertCollectedPayment,
  assertSessionMatchesPending,
  bookingSessionTarget,
  shouldRefundMismatchedSession,
} from "./stripe-session-bind";
import {
  retrieveVivaTransaction,
  toVivaMinor,
  vivaAlphaCurrency,
  vivaRefund,
  type VivaConfig,
  type VivaTransaction,
} from "./viva.server";
import { iyzicoPaid, type IyzicoConfig, type IyzicoPaymentResult } from "./iyzico.server";
import { c2pPaid, inquireC2pPayment, type C2pConfig, type C2pInquiry } from "./2c2p.server";
import { claimRefund, releaseRefundClaim } from "./refund-claim.server";
import { getC2pConfig, getVivaConfig } from "./overrides.server";
import { getVivaOrder } from "./pending-bookings.server";
import { dispatchWebhook } from "./webhooks.server";
import { queueFunnelEvent } from "./funnel-analytics.server";
import { serializeBooking } from "./api-serialize";
import {
  BOOKING_TRACE_EVENTS,
  logBookingTrace,
  outcomeOfRecord,
  safeTraceError,
  traceErrorKind,
  tracePayment,
} from "./booking-trace";

const idOf = (v: unknown): string | undefined =>
  typeof v === "string" ? v : v && typeof v === "object" ? (v as { id?: string }).id : undefined;

/** Turn a completed Checkout Session into the PaymentInfo we store, for either a
 *  charge (mode: payment) or a saved guarantee card (mode: setup). Returns null
 *  if the session isn't actually complete. */
export function paymentFromSession(account: string, sessionId: string, session: CheckoutSession): PaymentInfo | null {
  if (session.payment_status === "paid") {
    return {
      provider: "stripe",
      mode: "payment",
      accountId: account,
      sessionId,
      amount: fromStripeMinor(session.amount_total ?? 0, session.currency ?? ""),
      currency: (session.currency ?? "").toUpperCase() || undefined,
      paymentIntentId: idOf(session.payment_intent),
    };
  }
  if (session.mode === "setup" && session.status === "complete") {
    const si = typeof session.setup_intent === "object" ? session.setup_intent : undefined;
    const pm = si && typeof si.payment_method === "object" ? si.payment_method : undefined;
    return {
      provider: "stripe",
      mode: "setup",
      accountId: account,
      sessionId,
      customerId: idOf(session.customer),
      paymentMethodId: pm?.id ?? (typeof si?.payment_method === "string" ? si.payment_method : undefined),
      cardLast4: pm?.card?.last4,
      cardBrand: pm?.card?.brand,
    };
  }
  return null;
}

/** Turn a Viva transaction lookup into the PaymentInfo we store. Returns null
 *  unless the transaction is finished ("F") AND belongs to the given order —
 *  the return URL's ?t= parameter is guest-controlled, so an id that doesn't
 *  match the order it claims to pay proves nothing. */
export function paymentFromVivaTransaction(
  viva: VivaConfig,
  orderCode: string,
  transactionId: string,
  tx: VivaTransaction,
): PaymentInfo | null {
  if (tx.statusId !== "F") return null;
  if (String(tx.orderCode ?? "") !== orderCode) return null;
  return {
    provider: "viva",
    mode: "payment",
    accountId: viva.merchantId,
    sessionId: orderCode,
    transactionId,
    amount: tx.amount ?? 0,
    currency: vivaAlphaCurrency(tx.currencyCode),
  };
}

/**
 * A verified iyzico payment, as a PaymentInfo — or null if it isn't money.
 *
 * Three checks, and each is a way a POST to our public callback could otherwise
 * pay for the wrong booking: the payment must actually be complete (and not
 * held in a fraud review), the response must carry iyzico's own signature over
 * the fields we care about, and the reference iyzico echoes back must be the
 * booking being finalized. Amount and currency are checked after this, by
 * finalize's session bind.
 */
export function paymentFromIyzico(
  iyzico: IyzicoConfig,
  ref: string,
  result: IyzicoPaymentResult,
): PaymentInfo | null {
  if (!iyzicoPaid(result)) return null;
  if (!result.signatureVerified) return null;
  if (result.conversationId !== ref && result.basketId !== ref) return null;
  return {
    provider: "iyzico",
    mode: "payment",
    accountId: iyzico.merchantId ?? "",
    sessionId: ref,
    transactionId: result.paymentId,
    amount: result.paidPrice,
    currency: result.currency,
  };
}

/**
 * An iyzico charge finalize refused (amount or currency didn't match the
 * pending). iyzico refunds are the hotel's to make (manual-refunds.ts), so the
 * charge is held and made visible exactly as a 2C2P one is — see
 * holdMismatchedPayment.
 */
export async function rejectMismatchedIyzicoPayment(
  iyzico: IyzicoConfig,
  payment: PaymentInfo,
  ref: string,
  err: SessionBindError,
): Promise<void> {
  const merchant = iyzico.merchantId ? `merchant ${iyzico.merchantId}, ` : "";
  await holdMismatchedPayment("iyzico", `${merchant}payment ${payment.transactionId ?? "?"}`, payment, ref, err);
}

/**
 * A verified 2C2P payment, as a PaymentInfo — or null if it isn't money.
 *
 * The inquiry was made by OUR invoice number with the property's own
 * credentials, so unlike a session id or token off a return URL nothing here
 * is guest-chosen. The checks are still made: paid (0000 — not pending, not
 * cancelled, not "no such transaction"), the invoice 2C2P answers about is the
 * one asked for, and the merchant is this property's. Amount and currency are
 * checked after this, by finalize's collected-payment assertion.
 */
export function paymentFromC2p(c2p: C2pConfig, ref: string, r: C2pInquiry): PaymentInfo | null {
  if (!c2pPaid(r)) return null;
  if (r.invoiceNo !== ref) return null;
  if (r.merchantId && r.merchantId !== c2p.merchantId) return null;
  return {
    provider: "2c2p",
    mode: "payment",
    accountId: c2p.merchantId,
    sessionId: ref,
    transactionId: r.tranRef || r.referenceNo || undefined,
    amount: r.amount,
    currency: r.currency,
    ...(r.accountNo ? { cardLast4: r.accountNo.slice(-4) } : {}),
  };
}

/**
 * A 2C2P charge finalize refused (amount or currency didn't match the
 * pending). 2C2P refunds are the hotel's to make (manual-refunds.ts) — see
 * holdMismatchedPayment.
 */
export async function rejectMismatchedC2pPayment(
  c2p: C2pConfig,
  payment: PaymentInfo,
  ref: string,
  err: SessionBindError,
): Promise<void> {
  await holdMismatchedPayment("2C2P", `merchant ${c2p.merchantId}, invoice ${ref}`, payment, ref, err);
}

/**
 * A charge finalize refused on a gateway we never refund through (iyzico,
 * 2C2P). The Stripe/Viva twins refund; here the money is made VISIBLE instead:
 * the booking is recorded as failed with the payment attached — it shows in the
 * admin as paid with the reason in its error, where the hotel refunds it in the
 * gateway's panel and marks it refunded — and sendBookingFailedEmail tells the
 * guest a refund is to follow and the hotel that it owes one. Best-effort like
 * the other legs: never throws over the bind error.
 */
async function holdMismatchedPayment(
  gateway: string,
  where: string,
  payment: PaymentInfo,
  ref: string,
  err: SessionBindError,
): Promise<void> {
  if (shouldRefundMismatchedSession(err.reason)) {
    const pending = await getPending(ref);
    if (pending) {
      const amount = formatMoney(payment.amount ?? 0, payment.currency || pending.record.currency);
      const record: BookingRecord = {
        ...pending.record,
        status: "failed",
        inventoryHeld: false,
        payment,
        error: `Payment of ${amount} received via ${gateway} (${where}) did not match the stay (${err.reason}). Nothing was booked — refund it in the ${gateway} merchant panel, then mark it refunded here.`,
      };
      try {
        const claim = await claimBooking(pending.pid, record);
        if (claim.won) await sendBookingFailedEmail(pending.pid, record, pending.origin);
      } catch (e) {
        console.error(`[finalize] could not record held ${gateway} charge for ${ref}: ${e instanceof Error ? e.message : e}`);
      }
    }
    console.error(
      `[finalize] ${gateway} charge for ${ref} refused and NOT refunded (hotel refunds manually): ${where} amount=${payment.amount} ${payment.currency}`,
    );
    await deletePending(ref);
  }
  console.error(`[finalize] reject ${ref}: ${err.message}`);
}

/** Look up the pending booking behind a 2C2P invoice (= our reference), ask
 *  2C2P whether it was paid, and finalize if so. The server-to-server
 *  notification's path; the guest's return leg does the same steps inline (see
 *  routes/property/2c2p.return.tsx). Idempotent, so both firing is safe.
 *  Returns null when nothing is pending or the payment isn't complete. */
export async function finalizeFromC2pInvoice(pid: string, ref: string): Promise<BookingRecord | null> {
  const started = Date.now();
  const pending = await getPending(ref);
  if (!pending || pending.pid !== pid) {
    logBookingTrace({
      event: BOOKING_TRACE_EVENTS.finalize,
      reference: ref,
      pid,
      provider: "2c2p",
      pending_found: false,
      outcome: "no_pending",
      error: "pending KV missing",
      error_kind: "pending_missing",
      duration_ms: Date.now() - started,
    });
    return null;
  }
  const c2p = await getC2pConfig(pid);
  if (!c2p) return null; // disconnected mid-checkout — the operator's problem, don't guess
  const payment = paymentFromC2p(c2p, ref, await inquireC2pPayment(c2p, ref));
  if (!payment) {
    logBookingTrace({
      event: BOOKING_TRACE_EVENTS.finalize,
      reference: ref,
      pid,
      provider: "2c2p",
      pending_found: true,
      outcome: "error",
      error: "payment not complete",
      error_kind: "unpaid",
      duration_ms: Date.now() - started,
    });
    return null;
  }
  let record: BookingRecord;
  try {
    record = await finalizeBooking(pending, payment, pending.origin);
  } catch (e) {
    if (e instanceof SessionBindError) {
      await rejectMismatchedC2pPayment(c2p, payment, ref, e);
      logBookingTrace({
        event: BOOKING_TRACE_EVENTS.finalize,
        reference: ref,
        pid,
        ...tracePayment(payment),
        pending_found: true,
        outcome: "rejected",
        error: safeTraceError(e),
        error_kind: "bind",
        duration_ms: Date.now() - started,
      });
    }
    throw e;
  }
  await deletePending(ref);
  return record;
}

/** Look up the pending booking behind a Viva order code, verify the transaction
 *  against Viva's API, and finalize if it's paid. Shared by the return URL and
 *  the webhook — idempotent, so both firing is safe. Returns null when nothing
 *  is pending (already finalized / expired) or the payment isn't complete. */
export async function finalizeFromVivaOrder(orderCode: string, transactionId: string): Promise<BookingRecord | null> {
  const started = Date.now();
  const order = await getVivaOrder(orderCode);
  if (!order) {
    logBookingTrace({
      event: BOOKING_TRACE_EVENTS.finalize,
      provider: "viva",
      order_code: orderCode,
      transaction_id: transactionId,
      payment_id: transactionId,
      pending_found: false,
      outcome: "no_pending",
      error: "viva order mapping missing",
      error_kind: "pending_missing",
      duration_ms: Date.now() - started,
    });
    return null;
  }
  const pending = await getPending(order.ref);
  if (!pending) {
    logBookingTrace({
      event: BOOKING_TRACE_EVENTS.finalize,
      reference: order.ref,
      pid: order.pid,
      provider: "viva",
      order_code: orderCode,
      transaction_id: transactionId,
      payment_id: transactionId,
      pending_found: false,
      outcome: "no_pending",
      error: "pending KV missing",
      error_kind: "pending_missing",
      duration_ms: Date.now() - started,
    });
    return null;
  }
  const viva = await getVivaConfig(order.pid);
  if (!viva) return null; // disconnected mid-checkout — the operator's problem, don't guess
  const tx = await retrieveVivaTransaction(viva, transactionId);
  const payment = paymentFromVivaTransaction(viva, orderCode, transactionId, tx);
  if (!payment) {
    logBookingTrace({
      event: BOOKING_TRACE_EVENTS.finalize,
      reference: order.ref,
      pid: order.pid,
      provider: "viva",
      order_code: orderCode,
      transaction_id: transactionId,
      payment_id: transactionId,
      pending_found: true,
      outcome: "error",
      error: "payment not complete",
      error_kind: "unpaid",
      duration_ms: Date.now() - started,
    });
    return null;
  }
  let record: BookingRecord;
  try {
    record = await finalizeBooking(pending, payment, pending.origin);
  } catch (e) {
    if (e instanceof SessionBindError) {
      await rejectMismatchedVivaPayment(viva, payment, order.ref, e);
      logBookingTrace({
        event: BOOKING_TRACE_EVENTS.finalize,
        reference: order.ref,
        pid: order.pid,
        ...tracePayment(payment),
        pending_found: true,
        outcome: "rejected",
        error: safeTraceError(e),
        error_kind: "bind",
        duration_ms: Date.now() - started,
      });
    }
    throw e;
  }
  await deletePending(order.ref);
  // The order mapping is deliberately NOT deleted: if the webhook finalized
  // first, the guest's return URL still needs orderCode → ref/channel to land
  // on their confirmation. It expires with its TTL.
  return record;
}

/**
 * A Viva charge that finalize refused (amount or currency didn't match the
 * pending) is refunded, not kept — the Viva twin of `rejectUnboundStripeSession`.
 *
 * Until this existed the guest was sent back to checkout with the money gone
 * and no booking. It is reachable in practice: a Viva order carries no
 * currency, so the guest is charged in the MERCHANT account's currency while
 * the pending expects the PROPERTY's; a property whose currency differs from
 * (or was changed after connecting) its Viva account trips it on every sale.
 *
 * The return URL and the webhook both run this for the same order, so the
 * refund itself is behind a once-only claim — otherwise a rejected charge would
 * be refunded twice. Best-effort like the Stripe leg: a failed refund is logged
 * (and the claim released so a later delivery can retry), never thrown over
 * the original bind error.
 */
export async function rejectMismatchedVivaPayment(
  viva: VivaConfig,
  payment: PaymentInfo,
  ref: string,
  err: SessionBindError,
): Promise<void> {
  if (shouldRefundMismatchedSession(err.reason) && payment.transactionId) {
    const claimKey = `viva_mismatch:${ref}`;
    if (await claimRefund(claimKey)) {
      try {
        // Refund what Viva actually took, in the transaction's own currency:
        // `payment.amount` is tx.amount as Viva reported it.
        await vivaRefund(viva, payment.transactionId, toVivaMinor(payment.amount ?? 0));
        console.error(`[finalize] refunded mismatched Viva charge for ${ref} tx=${payment.transactionId}`);
      } catch (e) {
        await releaseRefundClaim(claimKey);
        console.error(
          `[finalize] mismatch refund failed for ${ref} viva tx=${payment.transactionId}: ${e instanceof Error ? e.message : e}`,
        );
      }
    }
    await deletePending(ref);
  }
  console.error(`[finalize] reject ${ref}: ${err.message}`);
}

/** Enrich an Open Channel payload with how the booking was paid, once the
 *  payment outcome is known: a plain-text `notes` line (every PMS displays
 *  guest/booking notes) plus a structured `meta.payment` block with the amounts
 *  and the Stripe ids. The charge/setup ran on the hotel's own connected Stripe
 *  account, so an integrated PMS can use those ids with the hotel's keys to
 *  collect the balance or charge the guarantee card. */
export function payloadWithPayment(
  payload: unknown,
  booking: Pick<BookingRecord, "total" | "currency" | "payment" | "voucher">,
): unknown {
  if (!payload || typeof payload !== "object") return payload;
  const { payment, currency } = booking;
  const voucherPaid = booking.voucher?.amount ?? 0;
  if (!payment && !voucherPaid) return payload;

  const charged = payment?.mode === "payment" ? (payment.amount ?? 0) : 0;
  // Balance computed in Stripe minor units so a float remainder can't turn a
  // fully-paid booking into a one-cent "deposit".
  const balance = fromStripeMinor(
    Math.max(0, toStripeMinor(booking.total, currency) - toStripeMinor(charged + voucherPaid, currency)),
    currency,
  );

  const base = payload as Record<string, unknown>;
  const fmt = (n: number) => formatMoney(n, currency);
  // Append to any note set at prepare time (e.g. the gift-voucher line).
  const lines = typeof base.notes === "string" && base.notes ? [base.notes] : [];
  const GATEWAY_NAMES: Record<string, string> = { stripe: "Stripe", viva: "Viva", iyzico: "iyzico", "2c2p": "2C2P" };
  const gatewayName = GATEWAY_NAMES[payment?.provider ?? ""] ?? "Stripe";
  if (payment && payment.provider in GATEWAY_NAMES) {
    if (payment.mode === "payment") {
      lines.push(
        balance > 0
          ? `Deposit of ${fmt(charged)} collected via ${gatewayName} at booking. Balance due: ${fmt(balance)}.`
          : `Fully prepaid — ${fmt(charged)} collected via ${gatewayName} at booking.`,
      );
    } else {
      const card = [payment.cardBrand, payment.cardLast4 ? `**** ${payment.cardLast4}` : ""].filter(Boolean).join(" ");
      lines.push(
        `No charge taken at booking — card on file with ${gatewayName} as guarantee${card ? ` (${card})` : ""}. Balance due: ${fmt(balance)}.`,
      );
    }
  }

  const type = payment?.mode === "setup" ? "guarantee_card" : balance > 0 ? "deposit" : "full_prepayment";
  return {
    ...base,
    ...(lines.length ? { notes: lines.join("\n") } : {}),
    meta: {
      ...(base.meta && typeof base.meta === "object" ? (base.meta as Record<string, unknown>) : {}),
      payment: {
        type,
        currency,
        paid_at_booking: charged + voucherPaid,
        balance_due: balance,
        ...(payment?.provider === "stripe"
          ? {
              provider: "stripe",
              stripe_account: payment.accountId,
              stripe_checkout_session: payment.sessionId,
              ...(payment.paymentIntentId ? { stripe_payment_intent: payment.paymentIntentId } : {}),
              ...(payment.customerId ? { stripe_customer: payment.customerId } : {}),
              ...(payment.paymentMethodId ? { stripe_payment_method: payment.paymentMethodId } : {}),
              ...(payment.cardBrand ? { card_brand: payment.cardBrand } : {}),
              ...(payment.cardLast4 ? { card_last4: payment.cardLast4 } : {}),
            }
          : payment?.provider === "viva"
            ? {
                provider: "viva",
                viva_merchant: payment.accountId,
                viva_order_code: payment.sessionId,
                ...(payment.transactionId ? { viva_transaction: payment.transactionId } : {}),
              }
            : payment?.provider === "2c2p"
              ? {
                  provider: "2c2p",
                  c2p_merchant: payment.accountId,
                  c2p_invoice: payment.sessionId,
                  ...(payment.transactionId ? { c2p_tran_ref: payment.transactionId } : {}),
                }
              : payment
                ? { provider: payment.provider }
                : {}),
        ...(voucherPaid && booking.voucher
          ? { gift_voucher: { code: booking.voucher.code, amount: voucherPaid } }
          : {}),
      },
    },
  };
}

/** Refund a bound-but-mismatched Stripe charge so we don't keep money we
 *  refuse to fulfil. Best-effort: a failed refund is logged for the operator. */
export async function refundRejectedStripeSession(
  account: string,
  session: CheckoutSession,
  ref: string,
): Promise<void> {
  const pi =
    typeof session.payment_intent === "string"
      ? session.payment_intent
      : session.payment_intent && typeof session.payment_intent === "object"
        ? session.payment_intent.id
        : undefined;
  if (!pi) return;
  try {
    await createRefund(account, pi, undefined, `mismatch_${ref}`);
  } catch (e) {
    console.error(
      `[finalize] mismatch refund failed for ${ref} pi=${pi}: ${e instanceof Error ? e.message : e}`,
    );
  }
}

export async function rejectUnboundStripeSession(
  account: string,
  session: CheckoutSession,
  ref: string,
  err: SessionBindError,
): Promise<never> {
  if (shouldRefundMismatchedSession(err.reason)) {
    await refundRejectedStripeSession(account, session, ref);
    await deletePending(ref);
  }
  console.error(`[finalize] reject ${ref}: ${err.message}`);
  throw err;
}

/** Look up the pending booking, retrieve its Stripe session, bind it to that
 *  pending, and finalize if it completed. Used by the return URL and the
 *  webhook backstop. No-op if nothing pending (already finalized / expired)
 *  or unpaid. Throws SessionBindError if the session is not this pending's. */
export async function finalizeFromStripeSession(ref: string, sessionId: string): Promise<BookingRecord | null> {
  const started = Date.now();
  const pending = await getPending(ref);
  if (!pending) {
    logBookingTrace({
      event: BOOKING_TRACE_EVENTS.finalize,
      reference: ref,
      provider: "stripe",
      session_id: sessionId,
      payment_id: sessionId,
      pending_found: false,
      outcome: "no_pending",
      error: "pending KV missing",
      error_kind: "pending_missing",
      duration_ms: Date.now() - started,
    });
    return null;
  }
  const session = await retrieveCheckoutSession(pending.account, sessionId);
  try {
    assertSessionMatchesPending(session, bookingSessionTarget(pending));
  } catch (e) {
    if (e instanceof SessionBindError) {
      await rejectUnboundStripeSession(pending.account, session, ref, e);
      const failure = traceErrorKind(e);
      logBookingTrace({
        event: BOOKING_TRACE_EVENTS.finalize,
        reference: ref,
        pid: pending.pid,
        provider: "stripe",
        session_id: sessionId,
        payment_id: sessionId,
        pending_found: true,
        outcome: "rejected",
        error: safeTraceError(e),
        error_kind: failure,
        duration_ms: Date.now() - started,
      });
    }
    throw e;
  }
  const payment = paymentFromSession(pending.account, sessionId, session);
  if (!payment) {
    // A delayed payment method: the session is done, the money isn't yet.
    // Keep the pending past its 3-hour TTL so the later
    // async_payment_succeeded (or the reconcile cron) can still finalize it.
    const awaitingAsync = isAwaitingAsyncPayment(session);
    if (awaitingAsync) await holdPendingForAsyncPayment(ref, { ...pending, stripeSessionId: sessionId });
    logBookingTrace({
      event: BOOKING_TRACE_EVENTS.finalize,
      reference: ref,
      pid: pending.pid,
      provider: "stripe",
      session_id: sessionId,
      payment_id: sessionId,
      pending_found: true,
      outcome: awaitingAsync ? "pending_payment" : "error",
      error: awaitingAsync ? "awaiting delayed payment" : "payment not complete",
      error_kind: "unpaid",
      duration_ms: Date.now() - started,
    });
    return null;
  }
  const record = await finalizeBooking(pending, payment, pending.origin);
  await deletePending(ref);
  return record;
}

/** Create the booking from a prepared draft. Returns the stored record. If a
 *  booking with the same reference already exists, returns it untouched. */
/**
 * Run a follow-up step that happens AFTER the booking row is committed.
 *
 * By this point the guest has a booking: the reference is claimed, the record
 * is persisted, and on a live property the PMS already has it. Everything that
 * remains — inventory, the voucher hold, email, the webhook — is bookkeeping,
 * and none of it is worth failing the request the guest is waiting on. A throw
 * here reached the checkout action and rendered the root error boundary, so a
 * guest whose booking had been created, pushed AND emailed was shown "an
 * unexpected error occurred" and had no way to tell whether they had booked.
 *
 * Loud on failure, and never rethrows: whatever went wrong, the caller has to
 * be able to send the guest to their confirmation.
 */
export async function afterCommit(reference: string, step: string, work: () => Promise<unknown>): Promise<void> {
  try {
    await work();
  } catch (e) {
    console.error(
      `[finalize] ${step} failed after booking ${reference} was committed: ${e instanceof Error ? (e.stack ?? e.message) : e}`,
    );
  }
}

export async function finalizeBooking(
  pending: PendingBooking,
  payment: PaymentInfo | undefined,
  origin: string,
): Promise<BookingRecord> {
  const started = Date.now();
  const { pid, record: draft } = pending;
  const finish = (record: BookingRecord): BookingRecord => {
    logBookingTrace({
      event: BOOKING_TRACE_EVENTS.finalize,
      reference: record.reference,
      pid,
      ...tracePayment(record.payment ?? payment),
      pending_found: true,
      outcome: outcomeOfRecord(record),
      error: record.status === "failed" ? record.error : undefined,
      error_kind: record.status === "failed" && record.error ? traceErrorKind(record.error) : undefined,
      duration_ms: Date.now() - started,
    });
    return record;
  };
  try {
  return await finalizeBookingInner(pending, payment, origin);
  } catch (e) {
    const message = safeTraceError(e);
    logBookingTrace({
      event: BOOKING_TRACE_EVENTS.finalize,
      reference: draft.reference,
      pid,
      ...tracePayment(payment),
      pending_found: true,
      outcome: traceErrorKind(e, message) === "bind" ? "rejected" : "error",
      error: message,
      error_kind: traceErrorKind(e, message),
      duration_ms: Date.now() - started,
    });
    throw e;
  }

  async function finalizeBookingInner(
    pending: PendingBooking,
    payment: PaymentInfo | undefined,
    origin: string,
  ): Promise<BookingRecord> {
  // Fail closed BEFORE claiming the reference / pushing to Channex. A swapped
  // cheap session (or a setup session on a deposit pending) must not confirm
  // the stay. Missing `payment` is the test-mode / no-gateway path.
  const expected = bookingSessionTarget(pending);
  assertCollectedPayment(
    payment,
    { mode: expected.expectedMode, amount: expected.expectedAmount, currency: expected.expectedCurrency },
    draft.reference,
  );

  // The payload was assembled before payment; now the outcome is known, stamp
  // how the guest paid onto it (notes + meta) so the PMS sees the split.
  const channexPayload = payloadWithPayment(pending.channexPayload, {
    total: draft.total,
    currency: draft.currency,
    payment,
    voucher: draft.voucher,
  });

  // Atomically claim the reference. Only the winner proceeds to the side effects
  // below (Channex push, inventory, emails); a concurrent finalize (Stripe return
  // URL vs webhook) loses the claim and returns the existing record untouched.
  //
  // The claimed row says `processing` and carries everything needed to finish
  // it, so if this Worker dies the recovery cron can (recoverStuckBookings).
  // The losers above may already have deleted the pending booking by then.
  const provisional: BookingRecord = {
    ...draft,
    status: "processing",
    inventoryHeld: false,
    payment,
    channexPayload,
    finalizing: newBookingAttempt({
      live: pending.live,
      testMode: pending.testMode,
      origin,
      voucherCode: pending.voucherRedemption?.code,
      logPurchase: true,
      funnel: pending.funnel,
    }),
  };
  const claim = await claimBooking(pid, provisional);
  if (!claim.won) return finish(claim.existing ?? provisional);
  return finish(await completeBooking(pid, provisional));
  }
}

/**
 * Finish a `processing` booking: push it, record the outcome, then run the side
 * effects. Shared by a first finalize, a redeemed package voucher, the admin's
 * retry and the recovery cron, so all four end the same way.
 *
 * `record.finalizing` is the attempt the caller holds. Both writes check that it
 * still owns the booking, so an attempt that was replaced does nothing more.
 */
export async function completeBooking(pid: string, record: BookingRecord): Promise<BookingRecord> {
  const attempt = record.finalizing;
  if (!attempt) return record;
  const { reference, payment } = record;
  const current = async () => (await getBooking(pid, record.id)) ?? record;

  let status: BookingStatus = "simulated";
  let channexId: string | undefined;
  let error: string | undefined;
  // `unavailable` = the room sold out before payment completed (definitive; no
  // retry can recover it). A plain push failure may be transient (retryable).
  let unavailable = false;
  if (attempt.live) {
    // Re-check availability right before committing — between checkout and
    // payment completion the room may have sold via another channel. Our ARI is
    // a cache (Channex is the source of truth), so this is best-effort; Channex
    // still rejects a genuinely oversold push below.
    // Not when an earlier attempt may have sent it: the shortfall could be this
    // very booking, and we would refund a stay the hotel has.
    const recheck = !attempt.skipAvailabilityCheck && !attempt.sendingAt;
    const items = stayAvailabilityItems(record.rooms, record.checkin, record.nights);
    if (recheck && (await availabilityShortfall(pid, items))) {
      status = "failed";
      error = "Rooms are no longer available for these dates.";
      unavailable = true;
    } else {
      // Say so BEFORE sending. If we die during the push, this is how recovery
      // knows not to trust availability (see `recheck`).
      const sending = await transitionBooking(pid, record.id, (b) =>
        ownsBooking(b, attempt) ? { ...b, finalizing: { ...attempt, sendingAt: new Date().toISOString() } } : null,
      );
      if (!sending) return current();
      const pushStarted = Date.now();
      try {
        const result = (await pushOpenChannelBooking(record.channexPayload)) as { reservation_id?: string; id?: string } | undefined;
        channexId = result?.reservation_id || result?.id || undefined;
        status = "confirmed";
        logBookingTrace({
          event: BOOKING_TRACE_EVENTS.channexPush,
          reference,
          pid,
          ...tracePayment(payment),
          pending_found: true,
          outcome: "confirmed",
          duration_ms: Date.now() - pushStarted,
        });
      } catch (e) {
        status = "failed";
        error = e instanceof Error ? e.message : "The channel manager rejected the booking.";
        logBookingTrace({
          event: BOOKING_TRACE_EVENTS.channexPush,
          reference,
          pid,
          ...tracePayment(payment),
          pending_found: true,
          outcome: "failed",
          error: safeTraceError(e),
          error_kind: traceErrorKind(e),
          duration_ms: Date.now() - pushStarted,
        });
      }
    }
  }

  // What this booking may touch. A test-key booking stands as a record but
  // consumes nothing real — see booking-side-effects.ts for why `live` alone
  // could not decide this.
  const effects = bookingSideEffects({ status, testMode: attempt.testMode });

  // Persist the final state onto the row this attempt holds.
  const done = await transitionBooking(pid, record.id, (b) =>
    ownsBooking(b, attempt)
      ? {
          ...b,
          status,
          channexId,
          error,
          // Keep the payload: on a (transient) push failure so an admin can retry, and
          // on a confirmed live booking so we can re-send it as a cancellation revision.
          // Only drop it when the rooms were gone (a retry can't recover sold inventory).
          channexPayload: unavailable ? undefined : b.channexPayload,
          inventoryHeld: effects.holdsInventory,
          finalizing: undefined,
        }
      : null,
  );
  if (!done) {
    // Replaced or cancelled while the push was out. Whoever holds it now decides.
    console.error(`[finalize] attempt on ${reference} was replaced before it finished; its outcome was ${status}`);
    return current();
  }
  let booking = done;

  // Gift voucher applied at checkout: the hold placed at session creation is
  // settled onto the voucher (balance spent) when the booking stands, released
  // when it failed. Best-effort — the hold's TTL is the backstop either way.
  const code = attempt.voucherCode;
  if (code) {
    await afterCommit(reference, "gift voucher hold", () =>
      // Settling SPENDS real balance. A test booking releases the hold instead:
      // a stay that does not exist must not consume a guest's gift voucher.
      effects.settlesVoucher ? settleGiftHold(pid, code, reference, booking.id) : releaseGiftHold(pid, code, reference),
    );
  }

  // Everything below runs after the commit, so every step is guarded — see
  // afterCommit. Inventory in particular: a failure there leaves our cached
  // availability one room high until the channel manager pushes the correct
  // figure back, which is worth a loud log and is NOT worth telling a guest
  // their confirmed booking errored.
  if (status !== "failed") {
    if (effects.holdsInventory) {
      await afterCommit(reference, "inventory decrement", () =>
        decrementAvailability(pid, stayAvailabilityItems(booking.rooms, booking.checkin, booking.nights)),
      );
    }
    if (effects.sendsEmails) {
      await afterCommit(reference, "booking emails", () => sendBookingEmails(pid, booking, attempt.origin));
    }
    if (effects.dispatchesWebhook) {
      await afterCommit(reference, "booking.created webhook", () =>
        dispatchWebhook(pid, "booking.created", serializeBooking(booking), Date.now()),
      );
    }
    // Funnel analytics: the ONE place every booking passes exactly once (the
    // claim already de-raced Stripe-return vs webhook), so this counts
    // bookings no client-side tag can see — e.g. the guest who paid and closed
    // the tab. Web checkouts carry their visit context on the pending booking;
    // API/agent bookings have none and are reported as their own source.
    if (effects.logsAnalytics && attempt.logPurchase) {
      queueFunnelEvent({
        propertyId: pid,
        step: "purchase",
        visitKey: attempt.funnel?.visitKey ?? "",
        source: attempt.funnel ? "web" : "api",
        checkin: booking.checkin,
        nights: booking.nights,
        adults: booking.rooms.reduce((s, r) => s + r.adults, 0),
        children: booking.rooms.reduce((s, r) => s + r.children, 0),
        rooms: booking.rooms.length,
        value: booking.total,
        currency: booking.currency,
        country: attempt.funnel?.country ?? null,
        lang: booking.lang ?? null,
        device: attempt.funnel?.device ?? null,
      });
    }
  } else if (unavailable && payment?.mode === "payment") {
    // Charged, but we can't fulfil the stay — always refund (this is our failure,
    // not a discretionary cancellation). refundBookingCharge is idempotent + safe.
    await afterCommit(reference, "auto-refund of an unfulfillable stay", async () => {
      const r = await refundBookingCharge(pid, booking, { by: "auto (unavailable at booking)" });
      if (r.ok) booking = r.booking;
    });
    // Tell the guest we couldn't confirm — refunded, or (no refund recorded:
    // iyzico/2C2P, or the refund failed) refund to follow, with the hotel told.
    await afterCommit(reference, "booking-failed email", () => sendBookingFailedEmail(pid, booking, attempt.origin));
  }
  return booking;
}

/** Re-attempt the Channex push for a booking that failed. On success it ends up
 *  exactly like a first-try success (inventory, email, webhook).
 *
 *  Claiming is the fence: failed → processing happens once, so a double click
 *  sends one booking. A cancelled or refunded booking is refused, because a
 *  successful push would put a stay nobody is paying for into the hotel's PMS. */
export async function retryChannexPush(
  pid: string,
  id: string,
  origin: string,
): Promise<{ ok: true; booking: BookingRecord } | { ok: false; reason: RetryRefusal | "push_failed"; error?: string }> {
  let refused: RetryRefusal | null = "not_failed";
  const claimed = await transitionBooking(pid, id, (b) => {
    refused = retryRefusal(b);
    if (refused) return null;
    return { ...b, status: "processing", error: undefined, finalizing: newBookingAttempt({ live: true, origin, skipAvailabilityCheck: true }) };
  });
  if (!claimed) return { ok: false, reason: refused ?? "not_failed" };
  const booking = await completeBooking(pid, claimed);
  if (booking.status === "confirmed") return { ok: true, booking };
  return { ok: false, reason: "push_failed", error: booking.error };
}

/** How long an attempt may take before the cron treats it as dead. Far longer
 *  than a push needs: a merely slow one must not be overtaken. */
export const STUCK_AFTER_MS = 10 * 60_000;
const MAX_RECOVERIES = 5;
const MAX_STUCK_PER_RUN = 25;

export type StuckAction = "wait" | "finish" | "give_up";

/** What to do with a `processing` booking, from its attempt alone.
 *
 *  Sending again is safe even if the first send arrived: Channex keys a booking
 *  by its reservation id (our reference), so it doesn't make a second one. */
export function decideStuck(attempt: BookingAttempt | undefined, now: number): StuckAction {
  if (!attempt) return "give_up";
  if (now - Date.parse(attempt.startedAt) < STUCK_AFTER_MS) return "wait";
  if ((attempt.recoveries ?? 0) >= MAX_RECOVERIES) return "give_up";
  return "finish";
}

/** Cron: finish bookings whose Worker died between claiming the reference and
 *  recording the outcome. Before this such a booking, usually paid, sat there
 *  looking like a test booking, and every later finalize saw "already exists". */
export async function recoverStuckBookings(now = Date.now()): Promise<{ finished: number; gaveUp: number; errors: number }> {
  const summary = { finished: 0, gaveUp: 0, errors: 0 };
  for (const { pid, booking } of await listProcessingBookings(MAX_STUCK_PER_RUN)) {
    const held = booking.finalizing;
    const action = decideStuck(held, now);
    if (action === "wait") continue;
    const started = Date.now();
    // Still the attempt we judged: it may have finished since the list was read.
    const same = (b: BookingRecord) => b.status === "processing" && b.finalizing?.id === held?.id;
    try {
      let result: BookingRecord | undefined;
      if (action === "finish" && held) {
        const { id: _id, startedAt: _startedAt, ...spec } = held;
        const taken = await transitionBooking(pid, booking.id, (b) =>
          same(b) ? { ...b, finalizing: newBookingAttempt({ ...spec, recoveries: (held.recoveries ?? 0) + 1 }) } : null,
        );
        if (!taken) continue;
        result = await completeBooking(pid, taken);
        summary.finished++;
      } else {
        result = await transitionBooking(pid, booking.id, (b) =>
          same(b)
            ? {
                ...b,
                status: "failed",
                error: "Sending this booking was interrupted several times. Retry sending it.",
              }
            : null,
        );
        if (!result) continue;
        summary.gaveUp++;
      }
      logBookingTrace({
        event: BOOKING_TRACE_EVENTS.recover,
        reference: booking.reference,
        pid,
        ...tracePayment(booking.payment),
        outcome: outcomeOfRecord(result),
        error: result.error,
        duration_ms: Date.now() - started,
      });
    } catch (e) {
      summary.errors++;
      console.error(`[cron] could not recover booking ${booking.reference}: ${e instanceof Error ? e.message : e}`);
    }
  }
  if (summary.finished || summary.gaveUp || summary.errors) {
    console.log(`[cron] stuck bookings ${JSON.stringify(summary)}`);
  }
  return summary;
}

/** Push a cancellation to Channex for a booking that was pushed live (has a
 *  channexId), so the hotel's PMS doesn't keep an active reservation after the
 *  guest has been cancelled/refunded. Best-effort: re-sends the original payload
 *  as a "cancelled" revision (falling back to a minimal one), never throws. */
export async function cancelChannexBooking(pid: string, booking: BookingRecord): Promise<void> {
  if (!booking.channexId) return; // never pushed live — nothing upstream to cancel
  const cfg = getConfig();
  const base =
    booking.channexPayload && typeof booking.channexPayload === "object"
      ? (booking.channexPayload as Record<string, unknown>)
      : {
          provider_code: cfg.providerCode,
          hotel_code: pid,
          ota_name: cfg.providerCode || "Direct",
          reservation_id: booking.reference,
          currency: booking.currency,
          arrival_date: booking.checkin,
          departure_date: booking.checkout,
          customer: {
            name: booking.guest.firstName,
            surname: booking.guest.lastName,
            mail: booking.guest.email,
            phone: booking.guest.phone,
          },
        };
  const res = await pushOpenChannelRevision({ ...base, status: "cancelled" });
  if (!res.ok) {
    console.log(`[open-channel] cancellation push failed for ${booking.reference}: ${res.error}`);
  }
}

/** Patch the customer (and per-room guests) inside a stored Open Channel
 *  payload so revisions carry the corrected guest details. */
export function payloadWithGuest(payload: unknown, guest: BookingRecord["guest"]): Record<string, unknown> | null {
  if (!payload || typeof payload !== "object") return null;
  const base = payload as Record<string, unknown>;
  const rooms = Array.isArray(base.rooms)
    ? base.rooms.map((r) =>
        r && typeof r === "object"
          ? { ...(r as Record<string, unknown>), guests: [{ name: guest.firstName, surname: guest.lastName }] }
          : r,
      )
    : base.rooms;
  return {
    ...base,
    customer: { name: guest.firstName, surname: guest.lastName, mail: guest.email, phone: guest.phone },
    rooms,
  };
}

/** Re-derive the charges on top of the room prices (services + per-room taxes)
 *  from the booking's saved pricing. Bookings created before taxes had their own
 *  field carry VAT/city tax as `services`; a revision built from the stored
 *  payload would repeat that, so a modify rebuilds them. Legacy bookings with no
 *  pricing snapshot keep their payload as stored. */
export function payloadWithCharges(
  payload: Record<string, unknown> | null,
  booking: BookingRecord,
): Record<string, unknown> | null {
  if (!payload || !booking.pricing || !Array.isArray(payload.rooms)) return payload;
  const { services, roomTaxes } = channexCharges({
    pricing: booking.pricing,
    extraLines: booking.extras ?? [],
    lines: booking.rooms.map((r) => ({ total: r.total, occupancy: { adults: r.adults, children: r.children } })),
    nights: booking.nights,
  });
  if (payload.rooms.length !== booking.rooms.length) return payload;
  const { services: _legacy, ...rest } = payload;
  return {
    ...rest,
    ...(services.length ? { services } : {}),
    rooms: payload.rooms.map((r, i) => {
      const { taxes: _old, ...room } = (r ?? {}) as Record<string, unknown>;
      const taxes = roomTaxes(i);
      return taxes.length ? { ...room, taxes } : room;
    }),
  };
}

/** Push a "modified" revision to Channex after an admin edits guest details, so
 *  the hotel's PMS copy carries the corrected name/email/phone. Same payload as
 *  the original push (keyed by reservation_id), status "modified". Best-effort:
 *  the local edit stands even if the push fails. */
export async function pushGuestModification(
  pid: string,
  booking: BookingRecord,
): Promise<{ pushed: boolean; error?: string }> {
  if (!booking.channexId) return { pushed: false }; // never pushed live — nothing upstream to update
  const cfg = getConfig();
  const base =
    payloadWithCharges(payloadWithGuest(booking.channexPayload, booking.guest), booking) ?? {
      provider_code: cfg.providerCode,
      hotel_code: pid,
      ota_name: cfg.providerCode || "Direct",
      reservation_id: booking.reference,
      currency: booking.currency,
      arrival_date: booking.checkin,
      departure_date: booking.checkout,
      customer: {
        name: booking.guest.firstName,
        surname: booking.guest.lastName,
        mail: booking.guest.email,
        phone: booking.guest.phone,
      },
    };
  const res = await pushOpenChannelRevision({ ...base, status: "modified" });
  if (!res.ok) console.log(`[open-channel] modification push failed for ${booking.reference}: ${res.error}`);
  return { pushed: res.ok, error: res.error };
}
