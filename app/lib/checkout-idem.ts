// Web-checkout book-intent identity. POST /v1/bookings takes a client
// Idempotency-Key; the hosted form has none, and used to mint a fresh
// generateReference() on every submit. Two clicks → two pending bookings →
// two Stripe sessions (or two uncarded finalizes).
//
// The key is a hash of the stay + guest + cart, not a page-load nonce: a
// refresh-and-resubmit of the same stay is the same intent. The reference
// itself stays random (it's the manage-booking credential).

export interface CheckoutIntentParts {
  pid: string;
  checkin: string;
  checkout: string;
  currency: string;
  adults: number;
  childrenAge: number[];
  /** serializeCart(parseCart(url)) — room/rate/occupancy, not titles. */
  cart: string;
  /** serializeExtrasState(parseExtrasState(url)). */
  extras: string;
  promo: string;
  voucher: string;
  email: string;
  firstName: string;
  lastName: string;
  phone: string;
}

/** Canonical JSON for a book intent. Amounts are deliberately omitted — a
 *  resubmit must reuse the first pending/session, not open a second stay at a
 *  later catalogue price. Arrival notes and marketing opt-in are omitted too
 *  (they are not the stay). */
export function canonicalCheckoutIntent(p: CheckoutIntentParts): string {
  return JSON.stringify({
    pid: p.pid,
    checkin: p.checkin,
    checkout: p.checkout,
    currency: p.currency,
    adults: p.adults,
    childrenAge: p.childrenAge,
    cart: p.cart,
    extras: p.extras,
    promo: p.promo,
    voucher: p.voucher,
    email: p.email.trim().toLowerCase(),
    firstName: p.firstName.trim(),
    lastName: p.lastName.trim(),
    phone: p.phone.trim(),
  });
}

export async function hashCheckoutIntent(canonical: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Cached outcome of a web book intent, stored under `idem:web:${pid}:${hash}`
 *  the same way POST /v1/bookings caches `{ status, body }` under `idem:`. */
export type WebCheckoutCached =
  | { kind: "payment"; reference: string; url: string; expiresAt?: number }
  | { kind: "confirmed"; reference: string };

export type WebCheckoutReplay =
  | { kind: "payment"; url: string }
  | { kind: "confirmed"; reference: string }
  /** What this intent led to is dead. Start again under a NEW reference: the
   *  old one is taken, and is also Stripe's idempotency key. */
  | { kind: "restart" };

/** How long the Stripe and Viva payment pages we create stay payable. */
export const PAYMENT_LINK_SECONDS = 60 * 60;

/** A hosted payment page. `expiresAt` (ms) is set where we choose the page's
 *  lifetime (Stripe, Viva); without it the link is trusted until the cache lapses. */
export interface PaymentLink {
  url: string;
  expiresAt?: number;
}

/** Pure replay decision. What happened to the booking outranks any saved
 *  payment link; null means there is nothing to replay yet. */
export function decideWebCheckoutReplay(input: {
  cached: WebCheckoutCached | null;
  booking: { status: string; lifecycle?: string; reference: string } | null;
  /** The link stored on the pending booking, for when the cache has none. */
  pendingLink: PaymentLink | null;
  /** The guest finished on the payment page and the money is on its way
   *  (Multibanco, SEPA). The page is over, but the checkout is not. */
  awaitingPayment?: boolean;
  now: number;
}): WebCheckoutReplay | null {
  const { cached, booking } = input;
  if (booking) {
    // A cancelled/failed booking must not be replayed, whatever the KV cache
    // still says, so the guest can submit the same stay again. Any other one
    // stands: never send its guest to pay a second time.
    return booking.lifecycle === "cancelled" || booking.status === "failed"
      ? { kind: "restart" }
      : { kind: "confirmed", reference: booking.reference };
  }
  if (cached?.kind === "confirmed") return { kind: "confirmed", reference: cached.reference };
  const link = cached ?? input.pendingLink;
  if (!link) return null;
  // Not a minute early: until then the page is still payable, and a second one
  // would let the guest pay twice.
  const expired = link.expiresAt !== undefined && input.now >= link.expiresAt;
  if (expired && !input.awaitingPayment) return { kind: "restart" };
  return { kind: "payment", url: link.url };
}
