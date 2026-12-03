// Character limits for guest-authored booking fields. No Zod here: the guest
// pages import these numbers for maxLength, and this file must stay out of the
// schema module so those pages don't download the validator.
//
// Length is JavaScript string length (UTF-16 code units) — the same count the
// HTML maxLength attribute uses. Accented letters and apostrophes each count
// as themselves ("José", "O'Brien"); nothing here restricts the alphabet.

export const GUEST_LIMITS = {
  firstName: 100,
  lastName: 100,
  email: 254,
  phone: 40,
  arrival: 50,
  requests: 2000,
  promoCode: 64,
  voucherCode: 64,
  extraInfo: 500,
} as const;

/** Channel-manager booking-note cap. Guest requests may be longer
 *  (GUEST_LIMITS.requests); only the note line pushed to the PMS is cut here. */
export const CHANNEX_NOTE_MAX = 500;

/** Length check for a guest record that does not use the checkout schema
 *  (package-voucher redemption, where phone may be blank). Empty is fine. */
export function guestFieldsTooLong(guest: {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  arrival?: string;
  requests?: string;
}): boolean {
  return (
    guest.firstName.length > GUEST_LIMITS.firstName ||
    guest.lastName.length > GUEST_LIMITS.lastName ||
    guest.email.length > GUEST_LIMITS.email ||
    guest.phone.length > GUEST_LIMITS.phone ||
    (guest.arrival?.length ?? 0) > GUEST_LIMITS.arrival ||
    (guest.requests?.length ?? 0) > GUEST_LIMITS.requests
  );
}
