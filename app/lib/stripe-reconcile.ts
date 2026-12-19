// What the Stripe reconcile cron does with one pending booking, decided from the
// Checkout Session alone. Pure, so it is tested without KV or Stripe.

/** The session fields the decision reads. */
export interface ReconcilableSession {
  status?: string; // "open" | "complete" | "expired"
  payment_status?: string; // "paid" | "unpaid" | "no_payment_required"
  mode?: string; // "payment" | "setup"
}

export type ReconcileAction =
  /** Paid (or a guarantee card saved): create the booking now. */
  | "finalize"
  /** Complete, money still settling (delayed method): keep the pending. */
  | "await_async"
  /** The guest is still on Stripe's page, or never got there. */
  | "open"
  /** Stripe closed the session unpaid; the pending lapses on its own TTL. */
  | "expired";

/** True when the session is finished but its payment method confirms later
 *  (Multibanco, SEPA Debit, bank transfer). Card and wallet payments, MB WAY
 *  included, are already "paid" when the session completes. */
export function isAwaitingAsyncPayment(session: ReconcilableSession): boolean {
  return session.status === "complete" && session.mode !== "setup" && session.payment_status === "unpaid";
}

/** Mirrors paymentFromSession: whatever it would turn into a payment is
 *  "finalize", so the cron never finalizes something the return URL wouldn't. */
export function decideReconcile(session: ReconcilableSession): ReconcileAction {
  if (session.payment_status === "paid") return "finalize";
  if (session.mode === "setup" && session.status === "complete") return "finalize";
  if (isAwaitingAsyncPayment(session)) return "await_async";
  if (session.status === "expired") return "expired";
  return "open";
}
