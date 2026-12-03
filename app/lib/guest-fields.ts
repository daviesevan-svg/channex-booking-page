// Zod caps for guest-authored booking fields. The numbers live in guest-limits.ts
// (imported by the pages for maxLength). Checkout messages are translation keys
// — the action has no translator. API messages are English and name the limit;
// the route prefixes each one with the field path in the 422 body.
import { z } from "zod";

import { GUEST_LIMITS } from "./guest-limits";

export { CHANNEX_NOTE_MAX, GUEST_LIMITS, guestFieldsTooLong } from "./guest-limits";

const FIELD_TOO_LONG = "fieldTooLong";

const atMost = (max: number) => `Must be at most ${max} characters`;

/** Hosted checkout form. Parsed from the posted form fields. */
export const checkoutGuestSchema = z.object({
  firstName: z.string().min(1, "fieldRequired").max(GUEST_LIMITS.firstName, FIELD_TOO_LONG),
  lastName: z.string().min(1, "fieldRequired").max(GUEST_LIMITS.lastName, FIELD_TOO_LONG),
  // Max before the format check so an over-long address is "too long", not a
  // generic invalid-email — the length is the thing the guest can fix.
  email: z.string().max(GUEST_LIMITS.email, FIELD_TOO_LONG).email("invalidEmail"),
  phone: z.string().min(3, "fieldRequired").max(GUEST_LIMITS.phone, FIELD_TOO_LONG),
  arrival: z.string().max(GUEST_LIMITS.arrival, FIELD_TOO_LONG).optional(),
  requests: z.string().max(GUEST_LIMITS.requests, FIELD_TOO_LONG).optional(),
  promoCode: z.string().max(GUEST_LIMITS.promoCode, FIELD_TOO_LONG).optional(),
  voucherCode: z.string().max(GUEST_LIMITS.voucherCode, FIELD_TOO_LONG).optional(),
});

/** POST /v1/bookings `guest` object. */
export const apiGuestSchema = z.object({
  first_name: z.string().min(1).max(GUEST_LIMITS.firstName, atMost(GUEST_LIMITS.firstName)),
  last_name: z.string().min(1).max(GUEST_LIMITS.lastName, atMost(GUEST_LIMITS.lastName)),
  email: z.string().max(GUEST_LIMITS.email, atMost(GUEST_LIMITS.email)).email(),
  phone: z.string().min(3).max(GUEST_LIMITS.phone, atMost(GUEST_LIMITS.phone)),
  arrival: z.string().max(GUEST_LIMITS.arrival, atMost(GUEST_LIMITS.arrival)).optional(),
  requests: z.string().max(GUEST_LIMITS.requests, atMost(GUEST_LIMITS.requests)).optional(),
});

export const apiPromoCodeSchema = z
  .string()
  .max(GUEST_LIMITS.promoCode, atMost(GUEST_LIMITS.promoCode))
  .optional();

/** One answer to an extra's info field (flight number, pickup time, …). */
export const extraInfoValueSchema = z.string().max(GUEST_LIMITS.extraInfo, atMost(GUEST_LIMITS.extraInfo));

export const extraInfoSchema = z.record(z.string(), extraInfoValueSchema);

/** True when any extra-info answer carried in the checkout URL is over the cap.
 *  The extras page stops the guest typing past it; this is the server backstop. */
export function extrasInfoTooLong(state: {
  lines: { info?: Record<string, string> }[][];
  booking: { info?: Record<string, string> }[];
}): boolean {
  const selections = [...state.booking, ...state.lines.flat()];
  return selections.some((s) => s.info != null && !extraInfoSchema.safeParse(s.info).success);
}

