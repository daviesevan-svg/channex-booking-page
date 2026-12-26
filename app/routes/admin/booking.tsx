import { useState } from "react";
import { Form, Link, redirect, useNavigation } from "react-router";

import type { Route } from "./+types/booking";
import { adminMeta } from "~/lib/admin-meta";
import { BookingStatusBadge } from "~/components/booking-status";
import { cancellationBandMessages, cancellationMessage, formatCancelDeadline, penaltyText } from "~/lib/cancellation";
import { policyRefundNow } from "~/lib/cancel-gate";
import { fmtDate } from "~/lib/dates";
import { makeTranslator } from "~/lib/i18n";
import { useAdminLang, useAdminDateLocale, useAdminT } from "~/lib/admin-i18n";
import { getAdminEmail, requireAdmin } from "~/lib/auth.server";
import { canManageProperty, currentPropertyId } from "~/lib/properties.server";
import { cancelBookingIfActive, getBooking, stayAvailabilityItems, updateBooking } from "~/lib/bookings.server";
import { cancelChannexBooking, payloadWithGuest, pushGuestModification, retryChannexPush } from "~/lib/booking-finalize.server";
import { FIELD_INPUT } from "~/components/admin-form";
import { incrementAvailability } from "~/lib/ari/admin.server";
import { sendCancellationEmails, sendGuestBookingEmail } from "~/lib/email.server";
import { dispatchWebhook } from "~/lib/webhooks.server";
import { serializeBooking } from "~/lib/api-serialize";
import { recordManualRefund, refundBookingCharge } from "~/lib/refunds.server";
import { isManualRefundGateway, manualRefundGatewayName } from "~/lib/manual-refunds";
import { groupExtrasByRoom } from "~/lib/extras";
import { formatMoney } from "~/lib/money";

export async function loader({ params, request }: Route.LoaderArgs) {
  await requireAdmin(request);
  const propertyId = await currentPropertyId(request);
  if (!propertyId) throw redirect("/admin/bookings");
  const booking = await getBooking(propertyId, params.id);
  if (!booking) throw redirect("/admin/bookings");
  // Only owners/superadmins may issue refunds; controls whether the button shows.
  const canRefund = await canManageProperty(request, propertyId);
  // What the cancellation policy says is owed back right now — the refund
  // field's starting value. Null when there is nothing to refund.
  return { booking, canRefund, policyRefund: policyRefundNow(booking) };
}

export async function action({ params, request }: Route.ActionArgs) {
  await requireAdmin(request);
  const propertyId = await currentPropertyId(request);
  if (!propertyId) return { error: "No property selected." };
  const booking = await getBooking(propertyId, params.id);
  if (!booking) return { error: "Booking not found." };

  const form = await request.formData();
  const intent = form.get("intent");

  // An attempt is still finishing this booking; nothing here may overtake it.
  if (booking.status === "processing") {
    return { error: "This booking is still being processed. Try again in a few minutes." };
  }

  if (intent === "retry") {
    const r = await retryChannexPush(propertyId, booking.id, new URL(request.url).origin);
    if (r.ok) return { retried: true as const };
    return {
      error:
        r.reason === "not_failed"
          ? "Only a failed booking can be retried."
          : r.reason === "cancelled"
            ? "This booking is cancelled, so it can't be sent again."
          : r.reason === "refunded"
            ? "This booking has been refunded, so it can't be sent again."
          : r.reason === "no_payload"
            ? "No stored channel manager payload to retry (legacy failed booking)."
            : `The channel manager rejected it again: ${r.error}`,
    };
  }

  if (intent === "resendEmail") {
    // Re-send the guest confirmation (e.g. after fixing content or a mail
    // hiccup). Confirmation only makes sense for a booking that stands.
    if (booking.status === "failed") return { error: "This booking isn't confirmed — retry the channel manager push first." };
    if ((booking.lifecycle ?? "active") !== "active") return { error: "This booking is cancelled — there's no confirmation to resend." };
    const sent = await sendGuestBookingEmail(propertyId, booking, new URL(request.url).origin);
    return sent
      ? { emailResent: true as const }
      : { error: "The email couldn't be sent — check the email settings (SparkPost key / sender)." };
  }

  if (intent === "editGuest") {
    // Fix typos in the guest's contact details (wrong email = no confirmation,
    // no portal access, no review request). Contact details only — never the
    // stay or the money. Every change lands in the record's audit trail.
    if ((booking.lifecycle ?? "active") !== "active") {
      return { error: "This booking is cancelled — guest details can no longer be edited." };
    }
    const next = {
      firstName: String(form.get("firstName") ?? "").trim(),
      lastName: String(form.get("lastName") ?? "").trim(),
      email: String(form.get("email") ?? "").trim(),
      phone: String(form.get("phone") ?? "").trim(),
    };
    if (!next.firstName || !next.lastName) return { error: "First and last name are required." };
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(next.email)) return { error: "That email address doesn't look valid." };

    const fields = ["firstName", "lastName", "email", "phone"] as const;
    const changes = fields
      .filter((f) => next[f] !== (booking.guest[f] ?? ""))
      .map((f) => ({ field: f, from: booking.guest[f] ?? "", to: next[f] }));
    if (changes.length === 0) return { error: "Nothing changed." };
    const emailChanged = changes.some((c) => c.field === "email");

    const by = (await getAdminEmail(request)) ?? undefined;
    const at = new Date().toISOString();
    const updated = await updateBooking(propertyId, booking.id, (current) => {
      // Re-checked on the stored row: it may have been cancelled, or a retry
      // started, since the page loaded.
      if ((current.lifecycle ?? "active") !== "active" || current.status === "processing") return null;
      const guest = { ...current.guest, ...next };
      // Also patch the stored Channex payload so any later revision (cancellation)
      // carries the corrected details too.
      const patchedPayload = payloadWithGuest(current.channexPayload, guest);
      return {
        guest,
        edits: [...(current.edits ?? []), { at, by, changes }],
        ...(patchedPayload ? { channexPayload: patchedPayload } : {}),
      };
    });
    if (!updated) return { error: "This booking changed while you were editing. Reload the page and try again." };

    // Tell Channex (status "modified", same payload) so the PMS copy is corrected.
    // Best-effort: the local edit stands either way; a failure is surfaced below.
    const push = await pushGuestModification(propertyId, updated);
    const pushWarning =
      updated.channexId && !push.pushed
        ? `Saved here, but the update couldn't be sent to your channel manager — the PMS copy keeps the old details. (${push.error ?? "push failed"})`
        : undefined;

    let emailResent = false;
    if (emailChanged && form.get("resend") === "1" && updated.status !== "failed") {
      emailResent = await sendGuestBookingEmail(propertyId, updated, new URL(request.url).origin);
    }
    return { guestEdited: true as const, pushWarning, emailResent: emailResent || undefined };
  }

  if (intent === "cancel") {
    if ((booking.lifecycle ?? "active") !== "active") {
      return { error: "This booking is already cancelled." };
    }
    const by = (await getAdminEmail(request)) ?? undefined;
    // Atomic active→cancelled: a double-click's second request gets undefined
    // here and must not release inventory or cancel in Channex a second time.
    const cancelled = await cancelBookingIfActive(propertyId, booking.id, {
      cancelledAt: new Date().toISOString(),
      cancelledBy: by,
    });
    if (!cancelled) return { error: "This booking is already cancelled, or is still being processed." };
    const finalBooking = cancelled.booking;
    // Give the nights back to inventory (only if this booking held them).
    if (cancelled.heldInventory) {
      await incrementAvailability(propertyId, stayAvailabilityItems(booking.rooms, booking.checkin, booking.nights));
    }
    // Cancel upstream in Channex too (best-effort) for a live booking.
    await cancelChannexBooking(propertyId, finalBooking);
    await sendCancellationEmails(propertyId, finalBooking, new URL(request.url).origin);
    await dispatchWebhook(propertyId, "booking.cancelled", serializeBooking(finalBooking), Date.now());
    return { cancelled: true as const };
  }

  if (intent === "refund") {
    // Server-side gate — never trust the hidden button being absent.
    if (!(await canManageProperty(request, propertyId))) {
      return { error: "Only an owner or manager can issue refunds." };
    }
    const by = (await getAdminEmail(request)) ?? undefined;
    // An amount (major units) refunds that much; blank = the whole charge.
    // refundBookingCharge refuses anything outside (0, charged] before it
    // takes its claim, so a typo can be corrected and retried.
    const rawAmount = String(form.get("amount") ?? "").trim();
    const amount = rawAmount === "" ? undefined : Number(rawAmount);
    const r = await refundBookingCharge(propertyId, booking, { ...(amount != null ? { amount } : {}), by });
    if (r.ok) return { refunded: true as const };
    return {
      error:
        r.reason === "already_refunded"
          ? "This booking has already been refunded."
          : r.reason === "no_charge"
            ? "There's no charge on this booking to refund."
            : r.reason === "invalid_amount"
              ? "Enter an amount above 0 and no more than what was charged."
              : r.reason === "unsupported"
                ? "Refunds for this gateway are made in its merchant panel, not from here. Refund it there, then mark it refunded."
                : "The refund couldn't be processed — check your payment provider and try again.",
    };
  }

  if (intent === "markRefunded") {
    // The hotel refunded in the gateway's own panel (iyzico, 2C2P) and is
    // saying so. No money moves; same owner/manager gate as a real refund.
    if (!(await canManageProperty(request, propertyId))) {
      return { error: "Only an owner or manager can record refunds." };
    }
    const by = (await getAdminEmail(request)) ?? undefined;
    const amount = Number(String(form.get("amount") ?? "").trim());
    const reference = String(form.get("reference") ?? "");
    const r = await recordManualRefund(propertyId, booking, { amount, reference, by });
    if (r.ok) return { markedRefunded: true as const };
    return {
      error:
        r.reason === "already_refunded"
          ? "This booking has already been refunded."
          : r.reason === "no_charge"
            ? "There's no charge on this booking to refund."
            : r.reason === "invalid_amount"
              ? "Enter an amount above 0 and no more than what was charged."
              : "Refunds for this gateway are issued from here — use the Refund button.",
    };
  }
  return { error: "Unknown action." };
}

export function meta({ matches }: Route.MetaArgs) {
  return adminMeta(matches, { key: "mtBooking" });
}

function Row({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex justify-between gap-4 py-1.5">
      <span className="text-[13px] text-muted-2">{label}</span>
      <span className="text-right text-[14px] font-medium text-ink">{value}</span>
    </div>
  );
}

// "Paid {amount} via …", per gateway. Stripe is the default: it was the only
// gateway when the booking record was designed.
function paidViaKey(provider: string): string {
  return provider === "viva"
    ? "bkdPaidViaViva"
    : provider === "2c2p"
      ? "bkdPaidVia2c2p"
      : provider === "iyzico"
        ? "bkdPaidViaIyzico"
        : "bkdPaidViaStripe";
}

// Labels for payment.accountId / payment.sessionId, per gateway (Stripe = default).
const GATEWAY_FIELD_KEYS: Record<string, { merchant: string; session: string }> = {
  viva: { merchant: "bkdVivaMerchant", session: "bkdVivaOrder" },
  "2c2p": { merchant: "bkd2c2pMerchant", session: "bkd2c2pInvoice" },
  iyzico: { merchant: "bkdIyzicoMerchant", session: "bkdIyzicoBasket" },
};

// Maps audit-trail field names to dictionary keys (display only).
const FIELD_LABEL_KEYS: Record<string, string> = {
  firstName: "bkdFirstName",
  lastName: "bkdLastName",
  email: "bkdEmail",
  phone: "bkdPhone",
};

export default function AdminBooking({ loaderData, actionData }: Route.ComponentProps) {
  const { booking: b, canRefund, policyRefund } = loaderData;
  // The refund field starts at what the policy says is owed back right now,
  // falling back to the whole charge. The admin can change it.
  const [refundAmount, setRefundAmount] = useState(String(policyRefund?.refund ?? b.payment?.amount ?? ""));
  const nav = useNavigation();
  const intent = nav.formData?.get("intent");
  const refunding = nav.state !== "idle" && intent === "refund";
  const markingRefunded = nav.state !== "idle" && intent === "markRefunded";
  const manualGateway = isManualRefundGateway(b.payment?.provider) ? manualRefundGatewayName(b.payment.provider) : null;
  const retrying = nav.state !== "idle" && intent === "retry";
  const resending = nav.state !== "idle" && intent === "resendEmail";
  const cancelling = nav.state !== "idle" && intent === "cancel";
  const editingGuest = nav.state !== "idle" && intent === "editGuest";
  const active = (b.lifecycle ?? "active") === "active";
  const t = useAdminT();
  const dl = useAdminDateLocale();
  // The policy wording lives in the GUEST dictionary — render it in the admin's
  // language (both "en" and "de" exist there).
  const gt = makeTranslator(useAdminLang());
  const msg = cancellationMessage(b.cancellation, Date.now());
  const cancellationText = msg
    ? gt.t(msg.key, "iso" in msg ? { date: formatCancelDeadline(msg, "dayYear", gt.lang) } : undefined)
    : "";
  // A multi-step policy: the bands still ahead, then what follows the last.
  const bandLines = cancellationBandMessages(b.cancellation, Date.now())
    .map((m) => {
      const penalty = penaltyText(m.penalty, m.penaltyValue, (k, v) => gt.t(k as never, v as never), (n) => formatMoney(n, b.currency));
      if (!penalty) return "";
      return m.key === "cancelBandUntil"
        ? gt.t("cancelBandUntil", { date: formatCancelDeadline(m, "dayYear", gt.lang), penalty })
        : gt.t("afterDeadlineCharge", { penalty });
    })
    .filter(Boolean);

  return (
    <div>
      <Link
        to="/admin/bookings"
        className="mb-4 inline-block text-[13px] font-semibold text-muted hover:text-accent"
      >
        {t("bkdBackAll")}
      </Link>

      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <h1 className="font-serif text-[26px] font-semibold">
          {b.guest.firstName} {b.guest.lastName}
        </h1>
        <div className="flex items-center gap-2.5">
          {(b.lifecycle ?? "active") === "cancelled" && (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-[#fbe9e7] px-2.5 py-1 text-[12px] font-semibold text-[#c0392b]">
              {t("bkdCancelledBadge")}
            </span>
          )}
          <BookingStatusBadge status={b.status} />
        </div>
      </div>

      {(b.lifecycle ?? "active") === "cancelled" && b.cancelledAt && (
        <div className="mb-5 rounded-[12px] border border-[#f3d0ca] bg-[#fbe9e7] px-4 py-3 text-[13px] text-[#c0392b]">
          {b.cancelledBy
            ? t("bkdCancelledByOn", { by: b.cancelledBy, date: fmtDate(b.cancelledAt, "d MMM yyyy, HH:mm", dl) })
            : t("bkdCancelledByGuestOn", { date: fmtDate(b.cancelledAt, "d MMM yyyy, HH:mm", dl) })}
        </div>
      )}

      {actionData?.retried && (
        <div className="mb-5 rounded-[12px] border border-[#cfe3d0] bg-[#eef5ec] px-4 py-3 text-[13px] font-medium text-[#3f7a52]">
          {t("bkdRetriedOk")}
        </div>
      )}
      {actionData?.cancelled && (
        <div className="mb-5 rounded-[12px] border border-[#f3d0ca] bg-[#fbe9e7] px-4 py-3 text-[13px] font-medium text-[#c0392b]">
          {t("bkdCancelledMsg")}
        </div>
      )}
      {actionData?.emailResent && (
        <div className="mb-5 rounded-[12px] border border-[#cfe3d0] bg-[#eef5ec] px-4 py-3 text-[13px] font-medium text-[#3f7a52]">
          {t("bkdEmailResent", { email: b.guest.email })}
        </div>
      )}
      {actionData?.guestEdited && (
        <div className="mb-5 rounded-[12px] border border-[#cfe3d0] bg-[#eef5ec] px-4 py-3 text-[13px] font-medium text-[#3f7a52]">
          {t("bkdGuestUpdated")}
        </div>
      )}
      {actionData?.pushWarning && (
        <div className="mb-5 rounded-[12px] border border-amber-200 bg-amber-50 px-4 py-3 text-[13px] text-amber-900">
          {actionData.pushWarning}
        </div>
      )}

      {b.status === "failed" && (
        <div className="mb-5 rounded-[12px] border border-red-200 bg-red-50 px-4 py-3 text-[13px] text-red-700">
          <p>
            <span className="font-semibold">{t("bkdNotConfirmed")}</span>{" "}
            {b.error ?? t("bkdNotSentChannex")}
          </p>
          {b.payment?.refund && (
            <p className="mt-1 font-medium">{t("bkdAutoRefunded")}</p>
          )}
          {/* Retry only makes sense for a (possibly transient) push failure that
              still has its payload — not when the rooms sold out, and not once
              it is cancelled or refunded (retryRefusal refuses the same). */}
          {b.channexPayload != null && active && !b.payment?.refund && (
            <Form method="post" className="mt-2.5">
              <input type="hidden" name="intent" value="retry" />
              <button
                type="submit"
                disabled={retrying}
                className="rounded-[10px] border border-red-300 bg-white px-4 py-2 text-[13px] font-semibold text-red-700 hover:bg-red-100 disabled:opacity-60"
              >
                {retrying ? t("bkdRetrying") : t("bkdRetryButton")}
              </button>
            </Form>
          )}
        </div>
      )}

      <div className="grid gap-5 sm:grid-cols-2">
        <section className="rounded-[14px] border border-line bg-surface p-5">
          <h2 className="mb-3 font-serif text-[18px] font-semibold">{t("bkdBookingSection")}</h2>
          <Row label={t("bkdReference")} value={<span className="font-mono text-[13px]">{b.reference}</span>} />
          {b.channexId && (
            <Row
              label={t("bkdChannexId")}
              value={<span className="font-mono text-[13px]">{b.channexId}</span>}
            />
          )}
          <Row label={t("bkdCheckin")} value={fmtDate(b.checkin, "EEE d MMM yyyy", dl)} />
          <Row label={t("bkdCheckout")} value={fmtDate(b.checkout, "EEE d MMM yyyy", dl)} />
          <Row label={t("bkdNights")} value={String(b.nights)} />
          <Row label={t("bkdBooked")} value={fmtDate(b.createdAt, "d MMM yyyy, HH:mm", dl)} />
          {b.payment?.mode === "payment" && (
            <Row
              label={t("bkdPaymentLabel")}
              value={t(
                b.payment.provider === "voucher"
                  ? "bkdPaidWithVoucher"
                  : paidViaKey(b.payment.provider),
                { amount: formatMoney(b.payment.amount ?? 0, b.payment.currency || b.currency) },
              )}
            />
          )}
          {/* Checkout gift redemptions store no product title — show just the code then. */}
          {b.voucher && (
            <Row label={t("bkdVoucher")} value={b.voucher.title ? `${b.voucher.code} — ${b.voucher.title}` : b.voucher.code} />
          )}
          {b.payment?.mode === "setup" && (
            <Row
              label={t("bkdGuaranteeCard")}
              value={b.payment.cardLast4 ? t("bkdOnFileCard", { last4: b.payment.cardLast4 }) : t("bkdOnFile")}
            />
          )}
        </section>

        <section className="rounded-[14px] border border-line bg-surface p-5">
          <h2 className="mb-3 font-serif text-[18px] font-semibold">{t("bkdGuestSection")}</h2>
          <Row label={t("bkdName")} value={`${b.guest.firstName} ${b.guest.lastName}`} />
          <Row
            label={t("bkdEmail")}
            value={
              <a href={`mailto:${b.guest.email}`} className="text-accent hover:underline">
                {b.guest.email}
              </a>
            }
          />
          <Row label={t("bkdPhone")} value={b.guest.phone} />
          {b.guest.arrival && <Row label={t("bkdArrivalTime")} value={b.guest.arrival} />}
          {b.guest.requests && <Row label={t("bkdRequests")} value={b.guest.requests} />}

          {/* Contact-detail fixes (typo'd email = no confirmation, no portal,
              no review request). Contact only — never the stay or the money. */}
          {active && (
            <details className="mt-3 border-t border-divider pt-3">
              <summary className="cursor-pointer text-[13px] font-semibold text-secondary hover:text-accent">
                {t("bkdEditGuestDetails")}
              </summary>
              <Form method="post" className="mt-3 space-y-3">
                <input type="hidden" name="intent" value="editGuest" />
                <div className="grid grid-cols-2 gap-3">
                  <label className="block text-[12px] font-semibold text-secondary">
                    {t("bkdFirstName")}
                    <input name="firstName" defaultValue={b.guest.firstName} required className={FIELD_INPUT} />
                  </label>
                  <label className="block text-[12px] font-semibold text-secondary">
                    {t("bkdLastName")}
                    <input name="lastName" defaultValue={b.guest.lastName} required className={FIELD_INPUT} />
                  </label>
                </div>
                <label className="block text-[12px] font-semibold text-secondary">
                  {t("bkdEmail")}
                  <input name="email" type="email" defaultValue={b.guest.email} required className={FIELD_INPUT} />
                </label>
                <label className="block text-[12px] font-semibold text-secondary">
                  {t("bkdPhone")}
                  <input name="phone" defaultValue={b.guest.phone} className={FIELD_INPUT} />
                </label>
                <label className="flex items-center gap-2 text-[13px] text-secondary">
                  <input type="checkbox" name="resend" value="1" defaultChecked />
                  {t("bkdResendCheckbox")}
                </label>
                <button
                  type="submit"
                  disabled={editingGuest}
                  className="rounded-[10px] bg-accent px-4 py-2.5 text-[14px] font-semibold text-white hover:bg-accent-deep disabled:opacity-60"
                >
                  {editingGuest ? t("saving") : t("bkdSaveGuest")}
                </button>
              </Form>
            </details>
          )}

          {/* Audit trail — the record as consented at checkout stays reconstructible. */}
          {(b.edits?.length ?? 0) > 0 && (
            <div className="mt-3 border-t border-divider pt-3">
              <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-2">{t("bkdEditHistory")}</div>
              {b.edits!.map((e, i) => (
                <div key={i} className="mb-1.5 text-[12px] text-muted">
                  <span className="text-muted-2">
                    {fmtDate(e.at, "d MMM yyyy, HH:mm", dl)}
                    {e.by ? ` · ${e.by}` : ""}
                  </span>
                  {e.changes.map((c) => (
                    <div key={c.field}>
                      {FIELD_LABEL_KEYS[c.field] ? t(FIELD_LABEL_KEYS[c.field]) : c.field}: <s>{c.from || "—"}</s> → {c.to || "—"}
                    </div>
                  ))}
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      {b.consent && (
        <section className="mt-5 rounded-[14px] border border-line bg-surface p-5">
          <h2 className="mb-3 font-serif text-[18px] font-semibold">{t("bkdConsentSection")}</h2>
          <Row label={t("bkdAcceptedAt")} value={fmtDate(b.consent.acceptedAt, "d MMM yyyy, HH:mm", dl)} />
          {b.consent.nonRefundableAck != null && (
            <Row label={t("bkdNonRefundableAck")} value={b.consent.nonRefundableAck ? t("bkdYes") : t("bkdNo")} />
          )}
          {b.consent.acceptedPolicies?.length ? (
            <Row label={t("bkdAcceptedPolicies")} value={b.consent.acceptedPolicies.join(", ")} />
          ) : null}
          <Row label={t("bkdMarketingOptIn")} value={b.consent.marketingOptIn ? t("bkdYes") : t("bkdNo")} />
          {b.consent.ip && <Row label={t("bkdIpAddress")} value={b.consent.ip} />}
          {b.consent.userAgent && <Row label={t("bkdDevice")} value={b.consent.userAgent} />}
          {b.consent.policyText.length > 0 && (
            <div className="mt-3 border-t border-divider pt-3">
              <div className="mb-1 text-[12px] font-semibold uppercase tracking-wide text-muted-2">{t("bkdPolicyShown")}</div>
              <ul className="flex flex-col gap-0.5 text-[13px] text-secondary">
                {b.consent.policyText.map((t, i) => (
                  <li key={i}>{t}</li>
                ))}
              </ul>
            </div>
          )}
        </section>
      )}

      <section className="mt-5 rounded-[14px] border border-line bg-surface p-5">
        <h2 className="mb-3 font-serif text-[18px] font-semibold">{t("bkdRoomsSection")}</h2>
        <div className="flex flex-col divide-y divide-divider">
          {b.rooms.map((r, i) => (
            <div key={i} className="flex items-start justify-between gap-4 py-3 first:pt-0">
              <div className="min-w-0">
                <div className="font-semibold">{r.roomTitle}</div>
                <div className="text-[13px] text-muted-2">
                  {r.rateTitle} · {t(r.adults === 1 ? "bkdAdults_one" : "bkdAdults_other", { n: r.adults })}
                  {r.children ? `, ${t(r.children === 1 ? "bkdChildren_one" : "bkdChildren_other", { n: r.children })}` : ""}
                </div>
              </div>
              <span className="whitespace-nowrap font-semibold">
                {formatMoney(r.total, b.currency)}
              </span>
            </div>
          ))}
        </div>
        {b.extras && b.extras.length > 0 && (
          <div className="mt-3 flex flex-col gap-2 border-t border-divider pt-3">
            <div className="text-[12px] font-semibold uppercase tracking-wide text-muted-2">{t("bkdExtras")}</div>
            {groupExtrasByRoom(b.extras).map((g, gi) => (
              <div key={gi} className="flex flex-col gap-1.5">
                <div className="text-[12px] font-semibold text-secondary">{g.roomTitle ?? t("bkdForYourStay")}</div>
                {g.lines.map((x, i) => (
                  <div key={i} className="flex items-start justify-between gap-3 pl-2 text-[13px]">
                    <div className="min-w-0">
                      <span>
                        {x.optionName ? `${x.name} · ${x.optionName}` : x.name}
                        {x.qty > 1 ? ` ×${x.qty}` : ""}
                      </span>
                      {x.infoLine && <div className="text-[12px] text-muted-2">{x.infoLine}</div>}
                    </div>
                    <span className="whitespace-nowrap font-semibold">{formatMoney(x.amount, b.currency)}</span>
                  </div>
                ))}
              </div>
            ))}
          </div>
        )}
        {/* Taxes & fees charged on top of the room prices (snapshotted at
            booking time; absent on legacy bookings). */}
        {b.pricing && (b.pricing.charges.length > 0 || b.pricing.taxLines.length > 0) && (
          <div className="mt-3 flex flex-col gap-1.5 border-t border-divider pt-3">
            <div className="text-[12px] font-semibold uppercase tracking-wide text-muted-2">{t("bkdTaxesFees")}</div>
            {[...b.pricing.charges, ...b.pricing.taxLines].map((c, i) => (
              <div key={i} className="flex justify-between text-[13px]">
                <span>{c.label}</span>
                <span className="whitespace-nowrap font-semibold">{formatMoney(c.amount, b.currency)}</span>
              </div>
            ))}
          </div>
        )}
        {b.offer && (
          <div className="mt-3 flex justify-between text-[13px] text-[#3f7a52]">
            <span>{b.offer.name || t("bkdOffer")} (−{b.offer.value}%)</span>
            <span className="font-semibold">−{formatMoney(b.offer.discount, b.currency)}</span>
          </div>
        )}
        {b.promo && (
          <div className="mt-3 flex justify-between text-[13px] text-[#3f7a52]">
            <span>{t("bkdPromo", { code: b.promo.code ?? "" })}</span>
            <span className="font-semibold">−{formatMoney(b.promo.discount, b.currency)}</span>
          </div>
        )}
        <div className="mt-4 flex items-baseline justify-between border-t border-divider pt-4">
          <span className="text-[15px] font-semibold">{t("bkdTotal")}</span>
          <span className="font-serif text-[24px] font-semibold">
            {formatMoney(b.total, b.currency)}
          </span>
        </div>
        {b.pricing && b.pricing.taxIncluded > 0 && (
          <div className="mt-1 text-right text-[12px] text-muted-2">
            {t("bkdIncludesVat", { amount: formatMoney(b.pricing.taxIncluded, b.currency) })}
          </div>
        )}
      </section>

      {cancellationText && (
        <section className="mt-5 rounded-[14px] border border-line bg-surface p-5">
          <h2 className="mb-2 font-serif text-[18px] font-semibold">{t("bkdCancellationPolicy")}</h2>
          <p className="text-[14px] text-secondary">{cancellationText}</p>
          {bandLines.map((line, i) => (
            <p key={i} className="mt-1 text-[14px] text-muted">
              {line}
            </p>
          ))}
        </section>
      )}

      <section className="mt-5 rounded-[14px] border border-line bg-surface p-5">
        <h2 className="mb-3 font-serif text-[18px] font-semibold">{t("bkdPaymentSection")}</h2>
        {b.payment ? (
          <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-[14px]">
            {b.payment.mode === "payment" ? (
              <>
                <dt className="text-muted">{t("bkdStatus")}</dt>
                <dd className={b.payment.refund ? "font-semibold text-ink" : "font-semibold text-[#3f7a52]"}>
                  {t(paidViaKey(b.payment.provider), {
                    amount: formatMoney(b.payment.amount ?? 0, b.payment.currency || b.currency),
                  })}
                </dd>
                {b.payment.refund && (
                  <>
                    <dt className="text-muted">{t("bkdRefunded")}</dt>
                    <dd className="font-semibold text-[#9a6a1e]">
                      {t("bkdRefundAmountOn", {
                        amount: formatMoney(b.payment.refund.amount, b.payment.refund.currency || b.payment.currency || b.currency),
                        date: fmtDate(b.payment.refund.at, "d MMM yyyy", dl),
                      })}
                      {b.payment.refund.by && <span className="font-normal text-muted"> {t("bkdRefundBy", { by: b.payment.refund.by })}</span>}
                      {b.payment.refund.manual && manualGateway && (
                        <span className="font-normal text-muted"> {t("bkdRefundRecordedManually", { gateway: manualGateway })}</span>
                      )}
                    </dd>
                    {b.payment.refund.manual && b.payment.refund.id !== "manual" && (
                      <>
                        <dt className="text-muted">{t("bkdRefundReference")}</dt>
                        <dd className="font-mono text-[12px] text-ink">{b.payment.refund.id}</dd>
                      </>
                    )}
                  </>
                )}
                {b.payment.paymentIntentId && (
                  <>
                    <dt className="text-muted">{t("bkdPaymentIntent")}</dt>
                    <dd className="font-mono text-[12px] text-ink">{b.payment.paymentIntentId}</dd>
                  </>
                )}
                {b.payment.transactionId && (
                  <>
                    <dt className="text-muted">
                      {t(b.payment.provider === "2c2p" ? "bkd2c2pTranRef" : b.payment.provider === "iyzico" ? "bkdIyzicoPaymentId" : "bkdVivaTransaction")}
                    </dt>
                    <dd className="font-mono text-[12px] text-ink">{b.payment.transactionId}</dd>
                  </>
                )}
              </>
            ) : (
              <>
                <dt className="text-muted">{t("bkdStatus")}</dt>
                <dd className="font-semibold text-ink">
                  {t("bkdGuaranteeOnFile")}{" "}
                  {b.payment.cardBrand || b.payment.cardLast4 ? (
                    <span className="font-normal text-secondary">
                      ({[b.payment.cardBrand, b.payment.cardLast4 && `····${b.payment.cardLast4}`]
                        .filter(Boolean)
                        .join(" ")}
                      )
                    </span>
                  ) : null}
                </dd>
                <dt className="text-muted">{t("bkdNoChargeTaken")}</dt>
                <dd className="text-secondary">{t("bkdPayAtHotel")}</dd>
              </>
            )}
            <dt className="text-muted">{t(GATEWAY_FIELD_KEYS[b.payment.provider]?.merchant ?? "bkdStripeAccount")}</dt>
            <dd className="font-mono text-[12px] text-ink">{b.payment.accountId}</dd>
            <dt className="text-muted">{t(GATEWAY_FIELD_KEYS[b.payment.provider]?.session ?? "bkdCheckoutSession")}</dt>
            <dd className="font-mono text-[12px] text-ink">{b.payment.sessionId}</dd>
          </dl>
        ) : (
          <p className="text-[14px] text-muted-2">{t("bkdNoPaymentInfo")}</p>
        )}

        {/* iyzico and 2C2P are never refunded from here (manual-refunds.ts):
            say where the refund happens, and let an owner/manager record it
            once it's done so the booking stops showing it as owed. */}
        {b.payment?.mode === "payment" && manualGateway && !b.payment.refund && (
          <div className="mt-4 border-t border-divider pt-4">
            <p className="text-[13px] leading-[1.6] text-secondary">{t("bkdRefundManualGateway", { gateway: manualGateway })}</p>
            {canRefund && (
              <Form
                method="post"
                className="mt-3"
                onSubmit={(e) => {
                  const cur = b.payment!.currency || b.currency;
                  const question = t("bkdMarkRefundedConfirm", { amount: formatMoney(Number(refundAmount) || 0, cur), gateway: manualGateway });
                  if (!confirm(question)) e.preventDefault();
                }}
              >
                <input type="hidden" name="intent" value="markRefunded" />
                <div className="flex flex-wrap gap-4">
                  <label className="block text-[13px] font-semibold text-secondary">
                    {t("bkdMarkRefundedAmount")}
                    <input
                      name="amount"
                      type="number"
                      step="0.01"
                      min={0.01}
                      max={b.payment.amount ?? undefined}
                      required
                      value={refundAmount}
                      onChange={(e) => setRefundAmount(e.target.value)}
                      className={`${FIELD_INPUT} max-w-[200px]`}
                    />
                  </label>
                  <label className="block text-[13px] font-semibold text-secondary">
                    {t("bkdMarkRefundedReference", { gateway: manualGateway })}
                    <input name="reference" type="text" maxLength={120} autoComplete="off" className={`${FIELD_INPUT} max-w-[260px]`} />
                  </label>
                </div>
                {policyRefund && policyRefund.refund < policyRefund.charged && (
                  <p className="mt-1.5 text-[12px] text-secondary">
                    {t("bkdRefundPolicyHint", {
                      amount: formatMoney(policyRefund.refund, b.payment.currency || b.currency),
                      charged: formatMoney(policyRefund.charged, b.payment.currency || b.currency),
                    })}
                  </p>
                )}
                <button
                  type="submit"
                  disabled={markingRefunded}
                  className="mt-3 rounded-[10px] border border-line-alt bg-surface px-4 py-2.5 text-[14px] font-semibold text-secondary hover:border-accent hover:text-accent disabled:opacity-60"
                >
                  {markingRefunded
                    ? t("bkdMarkingRefunded")
                    : t("bkdMarkRefundedButton", { amount: formatMoney(Number(refundAmount) || 0, b.payment.currency || b.currency) })}
                </button>
                <p className="mt-2 text-[12px] text-muted">{t("bkdMarkRefundedHint", { gateway: manualGateway })}</p>
              </Form>
            )}
          </div>
        )}

        {b.payment?.mode === "payment" && !manualGateway && !b.payment.refund && canRefund && (
          <Form
            method="post"
            className="mt-4 border-t border-divider pt-4"
            onSubmit={(e) => {
              const cur = b.payment!.currency || b.currency;
              if (!confirm(t("bkdRefundConfirm", { amount: formatMoney(Number(refundAmount) || 0, cur) }))) e.preventDefault();
            }}
          >
            <input type="hidden" name="intent" value="refund" />
            {/* Pre-filled from the cancellation policy; editable for a partial
                refund or a goodwill one. Refused server-side outside (0, charged]. */}
            <label className="block text-[13px] font-semibold text-secondary">
              {t("bkdRefundAmount")}
              <input
                name="amount"
                type="number"
                step="0.01"
                min={0.01}
                max={b.payment.amount ?? undefined}
                value={refundAmount}
                onChange={(e) => setRefundAmount(e.target.value)}
                className={`${FIELD_INPUT} max-w-[200px]`}
              />
            </label>
            {policyRefund && policyRefund.refund < policyRefund.charged && (
              <p className="mt-1.5 text-[12px] text-secondary">
                {t("bkdRefundPolicyHint", {
                  amount: formatMoney(policyRefund.refund, b.payment.currency || b.currency),
                  charged: formatMoney(policyRefund.charged, b.payment.currency || b.currency),
                })}
              </p>
            )}
            <button
              type="submit"
              disabled={refunding}
              className="mt-3 rounded-[10px] border border-line-alt bg-surface px-4 py-2.5 text-[14px] font-semibold text-secondary hover:border-accent hover:text-accent disabled:opacity-60"
            >
              {refunding
                ? t("bkdRefunding")
                : t("bkdRefundButton", { amount: formatMoney(Number(refundAmount) || 0, b.payment.currency || b.currency) })}
            </button>
            <p className="mt-2 text-[12px] text-muted">{t("bkdRefundHint")}</p>
          </Form>
        )}
        {actionData?.error && (
          <p className="mt-3 rounded-[10px] border border-red-200 bg-red-50 px-3.5 py-2.5 text-[13px] text-red-700">
            {actionData.error}
          </p>
        )}
        {actionData?.markedRefunded && (
          <p className="mt-3 rounded-[10px] border border-[#cfe3d0] bg-[#eef5ec] px-3.5 py-2.5 text-[13px] text-[#3f7a52]">
            {t("bkdMarkRefundedDone")}
          </p>
        )}
        {actionData?.refunded && (
          <p className="mt-3 rounded-[10px] border border-[#cfe3d0] bg-[#eef5ec] px-3.5 py-2.5 text-[13px] text-[#3f7a52]">
            {t("bkdRefundIssued")}
          </p>
        )}
      </section>

      {active && (
        <section className="mt-5 rounded-[14px] border border-line bg-surface p-5">
          <h2 className="mb-3 font-serif text-[18px] font-semibold">{t("bkdManageSection")}</h2>
          <div className="flex flex-wrap items-start gap-6">
            {/* Re-send the guest confirmation — e.g. after fixing email content
                or a delivery hiccup. Not for failed bookings (retry the push). */}
            {b.status !== "failed" && (
              <Form method="post">
                <input type="hidden" name="intent" value="resendEmail" />
                <button
                  type="submit"
                  disabled={resending}
                  className="rounded-[10px] border border-line-alt bg-surface px-4 py-2.5 text-[14px] font-semibold text-secondary hover:border-accent hover:text-accent disabled:opacity-60"
                >
                  {resending ? t("bkdSending") : t("bkdResendEmail")}
                </button>
                <p className="mt-2 text-[12px] text-muted">
                  {t("bkdResendHint", { email: b.guest.email })}
                </p>
              </Form>
            )}
            {b.status !== "failed" && (
              <div>
                {/* Plain <a>, not <Link> — a resource route serving a file download. */}
                <a
                  href={`/admin/bookings/${b.id}/pdf`}
                  className="inline-block rounded-[10px] border border-line-alt bg-surface px-4 py-2.5 text-[14px] font-semibold text-secondary hover:border-accent hover:text-accent"
                >
                  {t("bkdDownloadPdf")}
                </a>
                <p className="mt-2 text-[12px] text-muted">
                  {t("bkdDownloadHint")}
                </p>
              </div>
            )}
            <Form
              method="post"
              onSubmit={(e) => {
                if (!confirm(t("bkdCancelConfirm"))) {
                  e.preventDefault();
                }
              }}
            >
              <input type="hidden" name="intent" value="cancel" />
              <button
                type="submit"
                disabled={cancelling}
                className="rounded-[10px] border border-[#e0b4ab] bg-surface px-4 py-2.5 text-[14px] font-semibold text-[#c0392b] hover:bg-[#fbe9e7] disabled:opacity-60"
              >
                {cancelling ? t("bkdCancelling") : t("bkdCancelBooking")}
              </button>
              <p className="mt-2 text-[12px] text-muted">
                {t("bkdCancelHint")}
              </p>
            </Form>
          </div>
        </section>
      )}
    </div>
  );
}
