import { useState } from "react";
import { Form, Link, useNavigation } from "react-router";

import type { Route } from "./+types/property";
import { adminMeta } from "~/lib/admin-meta";
import { geocodeAddress } from "~/lib/google-maps-client";
import { getConfig } from "~/lib/config.server";
import { Field, FIELD_INPUT, FilePicker, TranslationNote } from "~/components/admin-form";
import { useAdminT } from "~/lib/admin-i18n";
import { requireAdmin } from "~/lib/auth.server";
import { canConfigureProperty, currentPropertyId, getProperty, renameProperty, setPropertyPublic } from "~/lib/properties.server";
import { DEFAULT_LANG, langParam, pickLang, VR_AMENITY_ENUMS, VR_AMENITY_KEYS } from "~/lib/content";
import { getOverridesRaw, getSettings, patchSettings, savePropertyMeta, saveOverrides } from "~/lib/overrides.server";
import { queueImageCleanup } from "~/lib/image-gc.server";
import {
  resolveImageField,
  uploadPropertyCoverImage,
  uploadPropertyFavicon,
  uploadPropertyLogo,
} from "~/lib/images.server";
import { checkGoogleReadiness } from "~/lib/google-readiness.server";
import { setupChecklist } from "~/lib/setup-checklist.server";
import { AmenitiesPicker } from "~/components/amenities-picker";
import { AdminPageHeader } from "~/components/admin-page-header";
import { COUNTRIES } from "~/lib/countries";

export async function loader({ request }: Route.LoaderArgs) {
  await requireAdmin(request);
  const propertyId = await currentPropertyId(request);
  if (!propertyId) return { configured: false as const };

  const lang = langParam(request);
  const [overrides, settings, googleReadiness, property, checklist] = await Promise.all([
    getOverridesRaw(propertyId, lang),
    getSettings(propertyId),
    checkGoogleReadiness(propertyId),
    getProperty(propertyId),
    setupChecklist(propertyId),
  ]);
  return {
    configured: true as const,
    propertyId,
    lang,
    overrides,
    settings,
    googleReadiness,
    checklist,
    isPublic: Boolean(property?.public),
    canConfigure: await canConfigureProperty(request, propertyId),
    host: new URL(request.url).host,
    // Enables the "Find coordinates" geocode button (unset = button hidden).
    mapKey: getConfig().googleMapKey ?? null,
  };
}

export async function action({ request }: Route.ActionArgs) {
  await requireAdmin(request);
  const propertyId = await currentPropertyId(request);
  if (!propertyId) return { error: "Add a property first." };
  const form = await request.formData();
  const lang = pickLang(String(form.get("lang") ?? ""));
  // Guest-facing copy is localized (per language); the location / check-in /
  // Google fields are global property settings (merged so the rest is untouched).
  await saveOverrides(propertyId, lang, Object.fromEntries(form));
  await savePropertyMeta(propertyId, form);
  // Replacing or clearing either of these orphans the file that was there, so
  // both old values are read once up front.
  const before = await getSettings(propertyId);
  // Property cover photo (global; shown on Collections cards).
  const cover = await resolveImageField(form, {
    fileKey: "coverUpload",
    removeKey: "removeCover",
    previous: before.coverImage || undefined,
    upload: (f) => uploadPropertyCoverImage(propertyId, f),
  });
  if (!cover.ok) return { error: cover.error };
  await patchSettings(propertyId, { coverImage: cover.url ?? "" });
  if (before.coverImage) {
    const now = (await getSettings(propertyId)).coverImage;
    if (now !== before.coverImage) queueImageCleanup(propertyId, [before.coverImage]);
  }
  // Property logo (global; shown in the guest booking header).
  const logo = await resolveImageField(form, {
    fileKey: "logoUpload",
    removeKey: "removeLogo",
    previous: before.logoImage || undefined,
    upload: (f) => uploadPropertyLogo(propertyId, f),
  });
  if (!logo.ok) return { error: logo.error };
  await patchSettings(propertyId, { logoImage: logo.url ?? "" });
  if (before.logoImage) {
    const now = (await getSettings(propertyId)).logoImage;
    if (now !== before.logoImage) queueImageCleanup(propertyId, [before.logoImage]);
  }
  // Whether to hide the text hotel name beside the logo (only meaningful when a
  // logo is set; the guest header ignores it otherwise).
  await patchSettings(propertyId, { logoHideName: form.get("logoHideName") === "1" });
  // Browser-tab icon for the hotel's guest pages (global — not per language).
  const favicon = await resolveImageField(form, {
    fileKey: "faviconUpload",
    removeKey: "removeFavicon",
    previous: before.faviconImage || undefined,
    upload: (f) => uploadPropertyFavicon(propertyId, f),
  });
  if (!favicon.ok) return { error: favicon.error };
  await patchSettings(propertyId, { faviconImage: favicon.url ?? "" });
  if (before.faviconImage) {
    const now = (await getSettings(propertyId)).faviconImage;
    if (now !== before.faviconImage) queueImageCleanup(propertyId, [before.faviconImage]);
  }
  // Property amenities (global; shown to guests + sent to Google). Only known
  // vocabulary keys / enum values are stored. Unit size is a Google VR go-live
  // requirement for single-unit properties; blank leaves the stored value.
  const vrAmenities = form.getAll("amenity").map(String).filter((k) => VR_AMENITY_KEYS.has(k));
  const vrAmenityOptions: Record<string, string> = {};
  for (const def of VR_AMENITY_ENUMS) {
    const v = String(form.get(`enum_${def.key}`) ?? "");
    if (def.options.includes(v)) vrAmenityOptions[def.key] = v;
  }
  const count = (name: string): number | undefined => {
    const raw = String(form.get(name) ?? "").trim();
    if (raw === "") return undefined;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : undefined;
  };
  await patchSettings(propertyId, {
    vrAmenities,
    vrAmenityOptions,
    vrBedrooms: count("vrBedrooms"),
    vrBathrooms: count("vrBathrooms"),
    vrBeds: count("vrBeds"),
  });
  // Keep the property switcher / list label in sync with the hotel name. That
  // registry label is a single canonical name, so only the default-language
  // hotel name drives it — editing a translation doesn't rename the property.
  const hotelName = String(form.get("hotelName") ?? "").trim();
  if (lang === DEFAULT_LANG && hotelName) await renameProperty(propertyId, hotelName);
  // Public listing (registry flag): shown on the home directory + required for
  // the Google feed. Same gate as the Properties list toggle.
  if (await canConfigureProperty(request, propertyId)) {
    await setPropertyPublic(propertyId, form.get("public") === "on");
  }
  return { ok: true };
}

export function meta({ matches }: Route.MetaArgs) {
  return adminMeta(matches, { key: "navPropertyDetails" });
}

export default function AdminProperty({ loaderData, actionData }: Route.ComponentProps) {
  const t = useAdminT();
  const nav = useNavigation();
  const saving = nav.state === "submitting";

  if (!loaderData.configured) {
    return (
      <div className="rounded-[14px] border border-line bg-surface p-6">
        <h1 className="mb-2 font-serif text-[22px] font-semibold">{t("propTitle")}</h1>
        <p className="text-[15px] text-secondary">
          {t("propNotConfiguredBefore")}{" "}
          <a href="/admin/properties" className="font-semibold text-accent hover:underline">
            {t("propNotConfiguredLink")}
          </a>{" "}
          {t("propNotConfiguredAfter")}
        </p>
      </div>
    );
  }

  const { overrides, settings, googleReadiness, isPublic, canConfigure, host, lang, mapKey } = loaderData;

  // "Find coordinates" — geocodes the address fields (reading their CURRENT
  // values from the form, unsaved edits included) and fills lat/long in place.
  const [geoStatus, setGeoStatus] = useState<{ kind: "busy" | "ok" | "error"; text: string } | null>(null);
  async function findCoordinates(btn: HTMLButtonElement) {
    const form = btn.form;
    if (!form || !mapKey) return;
    const val = (name: string) =>
      (form.elements.namedItem(name) as HTMLInputElement | HTMLSelectElement | null)?.value?.trim() ?? "";
    const parts = ["address", "addressCity", "addressRegion", "addressPostalCode", "addressCountry"]
      .map(val)
      .filter(Boolean);
    if (parts.length === 0) {
      setGeoStatus({ kind: "error", text: t("propGeoFillAddress") });
      return;
    }
    setGeoStatus({ kind: "busy", text: t("propGeoLooking") });
    try {
      const hit = await geocodeAddress(mapKey, parts.join(", "));
      if (!hit) {
        setGeoStatus({ kind: "error", text: t("propGeoNoMatch") });
        return;
      }
      (form.elements.namedItem("latitude") as HTMLInputElement).value = hit.lat.toFixed(6);
      (form.elements.namedItem("longitude") as HTMLInputElement).value = hit.lng.toFixed(6);
      setGeoStatus({ kind: "ok", text: t("propGeoFound", { place: hit.formatted }) });
    } catch {
      setGeoStatus({ kind: "error", text: t("propGeoFailed") });
    }
  }

  return (
    <div>
      <AdminPageHeader title={t("propTitle")} saved={Boolean(actionData?.ok)} />
      <p className="mb-6 text-[14px] text-muted">
        {t("propIntro")}
      </p>
      <TranslationNote lang={lang} />

      {actionData && "error" in actionData && actionData.error && (
        <p className="mb-4 rounded-[10px] bg-[#fdecea] px-4 py-2.5 text-[13px] font-semibold text-[#c0392b]">
          {actionData.error}
        </p>
      )}

      {/* Setup checklist — derived from the stored data every render, so it can
          never disagree with what the booking engine actually enforces. The
          go-live steps hide once every gate is open; the data check outlives
          them (a room added next year with no photos reappears here). */}
      {(!loaderData.checklist.complete || loaderData.checklist.gaps.length > 0) && (
        <section className="mb-6 rounded-[14px] border border-line bg-surface p-6">
          {!loaderData.checklist.complete && (
            <>
              <div className="mb-1 flex items-baseline justify-between gap-3">
                <h2 className="font-serif text-[18px] font-semibold">{t("suTitle")}</h2>
                <span className="text-[12px] font-semibold text-muted">
                  {t("suProgress", { done: loaderData.checklist.doneCount, total: loaderData.checklist.steps.length })}
                </span>
              </div>
              <p className="mb-4 text-[13px] text-muted">{t("suIntro")}</p>
              <ol className="flex flex-col gap-1.5">
                {loaderData.checklist.steps.map((s, i) => (
                  <li key={s.key}>
                    <Link
                      to={s.to}
                      className={`flex items-center gap-3 rounded-[10px] border px-4 py-2.5 ${
                        s.done
                          ? "border-transparent bg-surface-alt opacity-70"
                          : "border-line-alt bg-surface-alt hover:border-accent"
                      }`}
                    >
                      <span
                        className={`flex h-6 w-6 flex-none items-center justify-center rounded-full text-[12px] font-bold ${
                          s.done ? "bg-[#e8f0e6] text-[#3f7a52]" : "bg-chip text-muted"
                        }`}
                        aria-hidden
                      >
                        {s.done ? "✓" : i + 1}
                      </span>
                      <span className="flex-1">
                        <span className={`block text-[14px] font-semibold ${s.done ? "text-muted line-through" : "text-ink"}`}>
                          {t(`suStep_${s.key}`)}
                        </span>
                        {!s.done && <span className="block text-[12px] text-muted">{t(`suHint_${s.key}`)}</span>}
                      </span>
                      {!s.done && <span className="flex-none text-[14px] font-semibold text-accent">→</span>}
                    </Link>
                  </li>
                ))}
              </ol>
            </>
          )}

          {loaderData.checklist.gaps.length > 0 && (
            <div className={loaderData.checklist.complete ? "" : "mt-5 border-t border-divider pt-4"}>
              <h2 className="mb-1 font-serif text-[18px] font-semibold">{t("suGapsTitle")}</h2>
              <p className="mb-3 text-[13px] text-muted">{t("suGapsIntro")}</p>
              <ul className="flex flex-col gap-1.5">
                {loaderData.checklist.gaps.map((g) => (
                  <li key={g.key}>
                    <Link
                      to={g.to}
                      className="flex items-center gap-3 rounded-[10px] border border-line-alt bg-surface-alt px-4 py-2.5 hover:border-accent"
                    >
                      <span
                        className="flex h-6 w-6 flex-none items-center justify-center rounded-full bg-[#fdf3e0] text-[12px] font-bold text-[#a4700f]"
                        aria-hidden
                      >
                        !
                      </span>
                      <span className="flex-1 text-[13px] font-semibold text-ink">
                        {g.count !== undefined
                          ? t(`suGap_${g.key}${g.count === 1 ? "_one" : "_other"}`, { n: g.count })
                          : t(`suGap_${g.key}`)}
                      </span>
                      <span className="flex-none text-[14px] font-semibold text-accent">→</span>
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>
      )}

      <Form
        method="post"
        encType="multipart/form-data"
        key={lang}
        className="flex flex-col gap-5 rounded-[14px] border border-line bg-surface p-6"
      >
        <input type="hidden" name="lang" value={lang} />
        {/* Placeholder is the guest-side fallback for an unset name (see
            property/layout.tsx), not an invented example hotel. */}
        <Field
          name="hotelName"
          label={t("propHotelNameLabel")}
          value={overrides.hotelName}
          placeholder={t("propHotelNamePlaceholder")}
          hint={t("propHotelNameHint")}
        />

        {/* Public listing (registry flag, global — not per-language). Same
            control as the Properties page, surfaced here where it's edited. */}
        <label className="flex items-start gap-2.5 rounded-[10px] border border-line-alt bg-surface-alt px-4 py-3">
          {canConfigure ? (
            <input type="checkbox" name="public" defaultChecked={isPublic} className="mt-0.5 h-4 w-4 accent-[var(--accent)]" />
          ) : (
            <input type="checkbox" checked={isPublic} disabled className="mt-0.5 h-4 w-4 accent-[var(--accent)]" />
          )}
          <span className="text-[13px]">
            <span className="font-semibold text-ink">{t("propListedPublicly")}</span>
            <span className="mt-0.5 block text-[12px] text-muted">
              {t("propListedPubliclyHint")}
            </span>
            {!canConfigure && <span className="mt-0.5 block text-[12px] text-faint">{t("ownerOnlyHint")}</span>}
          </span>
        </label>

        {/* Logo — shown in the guest booking header in place of the diamond
            mark. The hotel name stays beside it unless "Hide name" is ticked.
            Global (not per-language). */}
        <div>
          <div className="mb-1.5 text-[13px] font-semibold text-secondary">{t("propLogoLabel")}</div>
          {settings.logoImage ? (
            <div className="mb-2 flex items-center gap-3">
              <div className="flex h-16 w-44 flex-none items-center justify-center rounded-[10px] border border-line-alt bg-chip px-3">
                <img src={settings.logoImage} alt={t("propLogoAlt")} className="max-h-12 max-w-full object-contain" />
              </div>
              <label className="flex items-center gap-2 text-[13px] text-secondary">
                <input type="checkbox" name="removeLogo" value="1" /> {t("propRemove")}
              </label>
            </div>
          ) : (
            <p className="mb-2 text-[12px] text-muted">
              {t("propLogoEmpty")}
            </p>
          )}
          <FilePicker name="logoUpload" accept="image/*" />
          <p className="mt-1 text-[11px] text-faint">
            {t("propLogoHint")}
          </p>
          {settings.logoImage && (
            <label className="mt-2.5 flex items-center gap-2 text-[13px] text-secondary">
              <input type="checkbox" name="logoHideName" value="1" defaultChecked={settings.logoHideName ?? false} />
              {t("propLogoHideName")}
            </label>
          )}
        </div>

        {/* Favicon — the browser-tab icon on this hotel's guest pages. Global
            (not per-language). Previewed at 32px on a chip because that is
            roughly the size a tab actually renders it at, where a detailed logo
            turns to mush. */}
        <div>
          <div className="mb-1.5 text-[13px] font-semibold text-secondary">{t("propFaviconLabel")}</div>
          {settings.faviconImage ? (
            <div className="mb-2 flex items-center gap-3">
              <div className="flex h-16 w-16 flex-none items-center justify-center rounded-[10px] border border-line-alt bg-chip">
                <img src={settings.faviconImage} alt={t("propFaviconAlt")} className="h-8 w-8 object-contain" />
              </div>
              <label className="flex items-center gap-2 text-[13px] text-secondary">
                <input type="checkbox" name="removeFavicon" value="1" /> {t("propRemove")}
              </label>
            </div>
          ) : (
            <p className="mb-2 text-[12px] text-muted">{t("propFaviconEmpty")}</p>
          )}
          {/* ICO and SVG alongside the usual raster types — both are ordinary
              favicon formats a hotel's designer is likely to hand them. */}
          <FilePicker
            name="faviconUpload"
            accept="image/png,image/x-icon,image/vnd.microsoft.icon,image/svg+xml,image/jpeg,image/webp"
          />
          <p className="mt-1 text-[11px] text-faint">{t("propFaviconHint")}</p>
        </div>

        {/* Cover photo — the property's image on Collections cards. Global (not
            per-language). */}
        <div>
          <div className="mb-1.5 text-[13px] font-semibold text-secondary">{t("propCoverLabel")}</div>
          {settings.coverImage ? (
            <div className="mb-2 flex items-center gap-3">
              <img
                src={settings.coverImage}
                alt={t("propCoverAlt")}
                className="h-20 w-32 flex-none rounded-[10px] border border-line-alt object-cover"
              />
              <label className="flex items-center gap-2 text-[13px] text-secondary">
                <input type="checkbox" name="removeCover" value="1" /> {t("propRemove")}
              </label>
            </div>
          ) : (
            <p className="mb-2 text-[12px] text-muted">
              {t("propCoverEmpty")}
            </p>
          )}
          <FilePicker name="coverUpload" accept="image/*" />
          <p className="mt-1 text-[11px] text-faint">{t("propCoverHint")}</p>
        </div>
        <Field
          name="propertyType"
          label={t("propTypeLabel")}
          value={overrides.propertyType}
          placeholder="Boutique hotel, Apartment, Guesthouse…"
          hint={t("propTypeHint")}
        />
        <Field name="description" label={t("propDescriptionLabel")} value={overrides.description} textarea rows={4} />
        <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
          <Field name="phone" label={t("propPhoneLabel")} value={overrides.phone} placeholder="+44 …" />
          <Field name="email" label={t("propEmailLabel")} value={overrides.email} placeholder="stay@hotel.com" />
        </div>

        {/* Amenities (global; shown to guests + sent to Google, which only
            accepts its fixed vocabulary — free-text room facilities stay
            guest-display-only). */}
        <section className="border-t border-divider pt-5">
          <div className="mb-1 text-[15px] font-semibold">{t("propAmenitiesTitle")}</div>
          <p className="mb-3 text-[13px] text-muted">
            {t("propAmenitiesIntro")}
          </p>
          <AmenitiesPicker selected={settings.vrAmenities ?? []} />
          <div className="mt-4 flex flex-wrap gap-4">
            {VR_AMENITY_ENUMS.map((def) => (
              <label key={def.key} className="block text-[13px] font-semibold text-secondary">
                {def.label}
                <select name={`enum_${def.key}`} defaultValue={settings.vrAmenityOptions?.[def.key] ?? ""} className={`${FIELD_INPUT} cursor-pointer`}>
                  <option value="">{t("propNotSpecified")}</option>
                  {def.options.map((o) => (
                    <option key={o} value={o}>
                      {o}
                    </option>
                  ))}
                </select>
              </label>
            ))}
          </div>

          {/* Unit size — single-unit properties only; required before Google
              publishes a Vacation Rentals listing. */}
          {settings.singleUnit && (
            <div className="mt-5">
              <div className="mb-2 flex flex-wrap items-center gap-2">
                <span className="text-[13px] font-semibold text-secondary">{t("propSizeLabel")}</span>
                {settings.vrBedrooms == null || settings.vrBathrooms == null || settings.vrBeds == null ? (
                  <span className="rounded-full bg-amber-50 px-2.5 py-0.5 text-[12px] font-semibold text-amber-800">
                    {t("propSizeRequiredBadge")}
                  </span>
                ) : (
                  <span className="rounded-full bg-[#e8f0e6] px-2.5 py-0.5 text-[12px] font-semibold text-[#3f7a52]">
                    {t("propSizeCompleteBadge")}
                  </span>
                )}
              </div>
              <div className="flex flex-wrap gap-4">
                {[
                  { name: "vrBedrooms", label: t("propBedroomsLabel"), value: settings.vrBedrooms, step: "1", hint: t("propBedroomsHint") },
                  { name: "vrBathrooms", label: t("propBathroomsLabel"), value: settings.vrBathrooms, step: "0.5", hint: t("propBathroomsHint") },
                  { name: "vrBeds", label: t("propBedsLabel"), value: settings.vrBeds, step: "1", hint: t("propBedsHint") },
                ].map((f) => (
                  <label key={f.name} className="block text-[13px] font-semibold text-secondary">
                    {f.label}
                    <input type="number" name={f.name} min={0} step={f.step} defaultValue={f.value ?? ""} className={`${FIELD_INPUT} w-28`} />
                    {f.hint && <span className="mt-1 block text-[11px] font-normal text-faint">{f.hint}</span>}
                  </label>
                ))}
              </div>
            </div>
          )}
        </section>

        {/* Check-in / check-out times (global; shown to guests + Google). */}
        <section className="border-t border-divider pt-5">
          <div className="mb-1 text-[15px] font-semibold">{t("propCheckinTitle")}</div>
          <p className="mb-3 text-[13px] text-muted">
            {t("propCheckinIntro")}
          </p>
          <div className="flex flex-wrap gap-4">
            <label className="block text-[13px] font-semibold text-secondary">
              {t("propCheckinFrom")}
              <input type="time" name="checkinTime" defaultValue={settings.checkinTime || "15:00"} className={FIELD_INPUT} />
            </label>
            {/* Optional: the end of the reception window. Blank keeps the
                checkout arrival list at every half hour of the day. */}
            <label className="block text-[13px] font-semibold text-secondary">
              {t("propCheckinUntil")}
              <input type="time" name="checkinUntil" defaultValue={settings.checkinUntil || ""} className={FIELD_INPUT} />
              <span className="mt-1 block text-[12px] font-normal text-muted">{t("propCheckinUntilHint")}</span>
            </label>
            <label className="block text-[13px] font-semibold text-secondary">
              {t("propCheckoutBy")}
              <input type="time" name="checkoutTime" defaultValue={settings.checkoutTime || "11:00"} className={FIELD_INPUT} />
            </label>
          </div>
        </section>

        {/* Structured location (global; powers Google matching). */}
        <section className="border-t border-divider pt-5">
          <div className="mb-1 text-[15px] font-semibold">{t("propLocationTitle")}</div>
          <p className="mb-3 text-[13px] text-muted">
            {t("propLocationIntro")}
          </p>
          <label className="mb-3 block text-[13px] font-semibold text-secondary">
            {t("propStreetLabel")}
            <input name="address" defaultValue={overrides.address} placeholder="123 High Street" className={FIELD_INPUT} />
          </label>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block text-[13px] font-semibold text-secondary">
              {t("propCityLabel")}
              <input name="addressCity" defaultValue={settings.addressCity} className={FIELD_INPUT} />
            </label>
            <label className="block text-[13px] font-semibold text-secondary">
              {t("propRegionLabel")}
              <input name="addressRegion" defaultValue={settings.addressRegion} className={FIELD_INPUT} />
            </label>
            <label className="block text-[13px] font-semibold text-secondary">
              {t("propPostalCodeLabel")}
              <input name="addressPostalCode" defaultValue={settings.addressPostalCode} className={FIELD_INPUT} />
            </label>
            <label className="block text-[13px] font-semibold text-secondary">
              {t("propCountryLabel")}
              <select name="addressCountry" defaultValue={settings.addressCountry ?? ""} className={`${FIELD_INPUT} cursor-pointer`}>
                <option value="">{t("propCountrySelect")}</option>
                {COUNTRIES.map((c) => (
                  <option key={c.code} value={c.code}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="block text-[13px] font-semibold text-secondary">
              {t("propLatitudeLabel")}
              <input name="latitude" defaultValue={settings.latitude} placeholder="51.5074" className={FIELD_INPUT} />
            </label>
            <label className="block text-[13px] font-semibold text-secondary">
              {t("propLongitudeLabel")}
              <input name="longitude" defaultValue={settings.longitude} placeholder="-0.1278" className={FIELD_INPUT} />
            </label>
          </div>
          {mapKey && (
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={(e) => findCoordinates(e.currentTarget)}
                disabled={geoStatus?.kind === "busy"}
                className="rounded-[10px] border border-line-alt bg-surface px-4 py-2 text-[13px] font-semibold text-secondary hover:border-accent hover:text-accent disabled:opacity-60"
              >
                {geoStatus?.kind === "busy" ? t("propGeoLooking") : t("propGeoButton")}
              </button>
              {geoStatus && geoStatus.kind !== "busy" && (
                <span className={`text-[12px] ${geoStatus.kind === "ok" ? "text-[#3f7a52]" : "text-[#c0392b]"}`}>
                  {geoStatus.text}
                </span>
              )}
            </div>
          )}
        </section>

        {/* Google Hotels (global). */}
        <section className="border-t border-divider pt-5">
          <div className="mb-1 text-[15px] font-semibold">{t("propGoogleTitle")}</div>
          <p className="mb-3 text-[13px] text-muted">
            {t("propGoogleIntro")}
          </p>
          <p className="mb-3 text-[12px] text-muted">
            {t("propGoogleFeedLabel")}{" "}
            <code className="rounded bg-chip px-1.5 py-0.5">
              {host ? `https://${host}` : ""}/feeds/google-hotels.xml
            </code>
          </p>

          {/* Feed readiness — Google rejects/drops listings with missing content. */}
          {googleReadiness.missingRequired.length > 0 ? (
            <div className="mb-3 rounded-[10px] border border-[#e7b4a8] bg-[#fbeae6] px-4 py-3 text-[12px] leading-[1.6] text-[#9a3b27]">
              <strong>{t("propGoogleMissingTitle")}</strong> {t("propGoogleMissingBody")}
              <ul className="mt-1.5 list-disc pl-5">
                {googleReadiness.missingRequired.map((m) => (
                  <li key={m.field}>{m.label}</li>
                ))}
              </ul>
            </div>
          ) : (
            <div className="mb-3 rounded-[10px] border border-[#bcd9c2] bg-[#eaf3ec] px-4 py-3 text-[12px] font-medium text-[#3f7a52]">
              {t("propGoogleReady")}
            </div>
          )}
          {googleReadiness.missingRecommended.length > 0 && (
            <div className="mb-3 rounded-[10px] border border-[#e7d3a3] bg-[#fbf4e6] px-4 py-3 text-[12px] leading-[1.6] text-[#8a6a23]">
              <strong>{t("propGoogleRecommendedTitle")}</strong> {t("propGoogleRecommendedBody")}
              <ul className="mt-1.5 list-disc pl-5">
                {googleReadiness.missingRecommended.map((m) => (
                  <li key={m.field}>{m.label}</li>
                ))}
              </ul>
            </div>
          )}
        </section>

        {actionData?.error && <p className="text-[13px] text-red-600">{actionData.error}</p>}
        <div>
          <button
            type="submit"
            disabled={saving}
            className="rounded-[10px] bg-accent px-6 py-3 text-[15px] font-semibold text-white hover:bg-accent-deep disabled:opacity-60"
          >
            {saving ? t("saving") : t("saveChanges")}
          </button>
        </div>
      </Form>
    </div>
  );
}
