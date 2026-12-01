// Admin · Reviews — everything guests submitted for the current property:
// overall + category stars, the public text, and the private note (clearly
// marked — it is never shown publicly). The hotel can publish a public response
// — nothing more. Reviews are deliberately immutable to the property: it cannot
// hide or delete them, so it can't bury criticism or cherry-pick its rating.
import { Form, useNavigation } from "react-router";

import type { Route } from "./+types/reviews";
import { adminMeta } from "~/lib/admin-meta";
import { getAdminEmail, requireAdmin } from "~/lib/auth.server";
import { canConfigureProperty, currentPropertyId } from "~/lib/properties.server";
import { getSettings, patchSettings } from "~/lib/overrides.server";
import { listReviews, setReviewResponse } from "~/lib/reviews.server";
import { REVIEW_CATEGORIES, reviewsOn } from "~/lib/reviews";
import { useAdminDateLocale, useAdminT } from "~/lib/admin-i18n";
import { fmtDate } from "~/lib/dates";

export async function loader({ request }: Route.LoaderArgs) {
  await requireAdmin(request);
  const propertyId = await currentPropertyId(request);
  if (!propertyId) return { configured: false as const };
  const [reviews, settings] = await Promise.all([listReviews(propertyId), getSettings(propertyId)]);
  return { configured: true as const, reviews, enabled: reviewsOn(settings) };
}

export async function action({ request }: Route.ActionArgs) {
  await requireAdmin(request);
  const propertyId = await currentPropertyId(request);
  if (!propertyId) return { error: "Add a property first." };
  // Turning reviews on and publishing a response follow the same gate as the
  // other owner-level settings: the owner, a superadmin, or Full Access.
  // There is no hide or delete — a property can only respond, never remove a review.
  if (!(await canConfigureProperty(request, propertyId))) {
    return { error: "Only the property owner or a teammate with full access can do that." };
  }

  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");
  const bookingId = String(form.get("bookingId") ?? "");

  // The on/off switch for the whole feature: request emails, the website
  // section and the guest review page. Reviews already written are kept.
  if (intent === "toggle") {
    await patchSettings(propertyId, { reviewsEnabled: form.get("enabled") === "1" });
    return { ok: true as const };
  }
  if (intent === "respond") {
    const by = (await getAdminEmail(request)) ?? undefined;
    await setReviewResponse(propertyId, bookingId, String(form.get("text") ?? ""), by);
    return { ok: true as const };
  }
  return { error: "Unknown action." };
}

export function meta({ matches }: Route.MetaArgs) {
  return adminMeta(matches, { key: "navReviews" });
}

function StarRow({ n, size = 15 }: { n: number; size?: number }) {
  return (
    <span style={{ fontSize: size, letterSpacing: 1 }} aria-label={`${n}/5`}>
      <span style={{ color: "#f5b301" }}>{"★".repeat(n)}</span>
      <span style={{ color: "#ddd5c8" }}>{"★".repeat(5 - n)}</span>
    </span>
  );
}

export default function AdminReviews({ loaderData, actionData }: Route.ComponentProps) {
  const t = useAdminT();
  const dl = useAdminDateLocale();
  const nav = useNavigation();
  const busy = nav.state !== "idle";

  if (!loaderData.configured) {
    return (
      <div className="rounded-[14px] border border-line bg-surface p-6">
        <h1 className="mb-2 font-serif text-[22px] font-semibold">{t("rvTitle")}</h1>
        <p className="text-[15px] text-secondary">{t("rvAddPropertyFirst")}</p>
      </div>
    );
  }

  const { reviews, enabled } = loaderData;
  const average = reviews.length
    ? Math.round((reviews.reduce((s, r) => s + r.stars, 0) / reviews.length) * 10) / 10
    : null;

  return (
    <div className="space-y-5">
      <div className="flex items-baseline justify-between">
        <h1 className="font-serif text-[26px] font-semibold">{t("rvTitle")}</h1>
        {average != null && (
          <span className="text-[14px] text-secondary">
            <span className="font-serif text-[22px] font-semibold text-ink">{average}</span> / 5 ·{" "}
            {t(reviews.length === 1 ? "rvReviewsCount_one" : "rvReviewsCount_other", { n: reviews.length })}
          </span>
        )}
      </div>

      {/* Feature switch. Owner/manager only (the action enforces it), so a
          teammate sees the state but not a working button. */}
      <Form
        method="post"
        className={`flex flex-wrap items-center justify-between gap-3 rounded-[14px] border p-4 ${
          enabled ? "border-line bg-surface" : "border-[#e6dcc4] bg-[#fbf6ea]"
        }`}
      >
        <input type="hidden" name="intent" value="toggle" />
        <input type="hidden" name="enabled" value={enabled ? "0" : "1"} />
        <div className="text-[13px] leading-[1.55] text-secondary">
          <span className="font-semibold text-ink">{enabled ? t("rvOnTitle") : t("rvOffTitle")}</span>{" "}
          {enabled ? t("rvOnIntro") : t("rvOffIntro")}
        </div>
        <button
          type="submit"
          disabled={busy}
          className="cursor-pointer rounded-[10px] border border-line-alt bg-surface-alt px-4 py-2 text-[13px] font-semibold text-ink hover:border-accent disabled:opacity-60"
        >
          {enabled ? t("rvTurnOff") : t("rvTurnOn")}
        </button>
      </Form>

      {actionData && "error" in actionData && actionData.error && (
        <p className="rounded-[10px] border border-red-200 bg-red-50 px-4 py-2.5 text-[13px] text-red-700">
          {actionData.error}
        </p>
      )}

      {reviews.length === 0 ? (
        <div className="rounded-[14px] border border-line bg-surface p-6 text-[14px] text-secondary">
          {t("rvEmpty")}
        </div>
      ) : (
        reviews.map((r) => (
          <section key={r.id} className="rounded-[14px] border border-line bg-surface p-6">
            <div className="mb-2 flex flex-wrap items-center gap-3">
              <StarRow n={r.stars} size={18} />
              <span className="font-semibold">{r.guestName}</span>
              <span className="text-[12px] text-muted-2">
                {fmtDate(r.checkin, "d MMM", dl)} — {fmtDate(r.checkout, "d MMM yyyy", dl)} ·{" "}
                {t("rvReviewedOn", { date: fmtDate(r.createdAt, "d MMM yyyy", dl) })}
              </span>
            </div>

            {Object.keys(r.categories).length > 0 && (
              <div className="mb-3 flex flex-wrap gap-x-5 gap-y-1 text-[12px] text-secondary">
                {REVIEW_CATEGORIES.filter((c) => r.categories[c]).map((c) => (
                  <span key={c} className="flex items-center gap-1.5">
                    {t(`rvCat_${c}`)} <StarRow n={r.categories[c]!} size={12} />
                  </span>
                ))}
              </div>
            )}

            {r.publicText && <p className="mb-3 max-w-2xl text-[14px] leading-[1.6]">{r.publicText}</p>}
            {r.privateNote && (
              <div className="mb-3 max-w-2xl rounded-[10px] border border-[#e7d3a3] bg-[#fbf4e6] px-4 py-3">
                <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-[#8a6a23]">
                  {t("rvPrivateNote")}
                </div>
                <p className="text-[13px] leading-[1.6] text-[#6a5a2e]">{r.privateNote}</p>
              </div>
            )}

            {/* Public response — the only action a property can take on a review. */}
            <Form method="post" className="max-w-2xl">
              <input type="hidden" name="intent" value="respond" />
              <input type="hidden" name="bookingId" value={r.bookingId} />
              <label className="mb-1 block text-[12px] font-semibold uppercase tracking-wide text-muted-2">
                {t("rvYourResponse")}
              </label>
              <textarea
                name="text"
                rows={2}
                defaultValue={r.response?.text ?? ""}
                placeholder={t("rvResponsePlaceholder")}
                className="w-full resize-y rounded-[10px] border border-line-alt bg-surface-alt px-3.5 py-2.5 text-[13px] outline-none focus:border-accent"
              />
              <div className="mt-1.5 flex items-center gap-3">
                <button
                  type="submit"
                  disabled={busy}
                  className="rounded-[8px] border border-line-alt bg-surface px-3.5 py-1.5 text-[12px] font-semibold text-secondary hover:border-accent hover:text-accent disabled:opacity-60"
                >
                  {r.response ? t("rvUpdateResponse") : t("rvPublishResponse")}
                </button>
                {r.response && (
                  <span className="text-[11px] text-muted-2">
                    {t("rvPublishedOn", { date: fmtDate(r.response.at, "d MMM yyyy", dl) })}
                  </span>
                )}
              </div>
            </Form>
          </section>
        ))
      )}
    </div>
  );
}
