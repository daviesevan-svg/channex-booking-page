# Booking states

A booking has a `status` (did it reach the channel manager?) and a `lifecycle`
(`active` or `cancelled`).

| From | To | When |
|---|---|---|
| (none) | `processing` | `finalizeBooking` or a package voucher claims the reference |
| `processing` | `confirmed` | the channel manager accepted it |
| `processing` | `simulated` | live bookings are off, or a test key made it |
| `processing` | `failed` | it was rejected, the room sold out, or recovery gave up |
| `failed` | `processing` | the hotel clicks Retry (active, not refunded, payload stored) |
| `active` | `cancelled` | the guest or hotel cancels; refused while `processing` |

## Rules

- **Every change to a stored booking goes through `transitionBooking`.** It gives
  you the current row, and writes only if the row hasn't changed since. Put the
  check inside the callback, and run side effects only when you get a record back.
- `updateBooking` is for everything except status and lifecycle.
- A `processing` booking belongs to one attempt (`finalizing.id`). An attempt that
  has been replaced can't record a result.
- Pushing the same reference to Channex twice is safe: it doesn't make a second
  booking.

## Recovery

`recoverStuckBookings` runs every 5 minutes. A booking that has been `processing`
for 10 minutes lost its Worker, so the cron takes it over and finishes it. After
5 recoveries it becomes `failed`, which the hotel can retry.

If an earlier attempt had started sending (`finalizing.sendingAt`), recovery skips
the sold-out check. Channex may already have the booking and have taken the room
off sale for it, and that check ends in a refund.
