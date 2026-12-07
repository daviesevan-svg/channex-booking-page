import { findGoogleFont } from "./google-fonts";
import { getConfigKV, getConfigKVMany } from "./config.server";
import { isSupportedCurrency } from "./currencies";
import { checkCustomCss } from "./custom-css";
import { parseHHMM } from "./dates";
import type { CityTaxConfig, FeeRule, TaxRule } from "./pricing";
import {
  bookingCutoffOf,
  cleanNameTranslations,
  DEFAULT_LANG,
  DEFAULT_PROMO_PLACEHOLDER,
  emailDef,
  isDeadlineUnit,
  isFontPairId,
  isLang,
  isThemeId,
  langFromRequest,
  normalizeHex,
  pageDef,
  searchDefaults,
  withDefaults,
  type BookingCutoff,
  type LegalLink,
  type SearchContent,
  type SiteSettings,
} from "./content";
import { withEmailDefaults } from "./email-defaults.server";
import { vivaConfigured, type VivaConfig } from "./viva.server";
import { iyzicoConfigured, type IyzicoConfig } from "./iyzico.server";
import { c2pConfigured, type C2pConfig } from "./2c2p.server";
import { ownerOnlyValue } from "./property-access";

// Localized content is stored per language: KV value is { [lang]: data }.
// Guests read their language merged over the default language; the admin edits
// one language at a time (raw values for that language).
type LangMap<T> = Record<string, T>;

async function readJson<T>(key: string): Promise<T | null> {
  const kv = getConfigKV();
  if (!kv) return null;
  const raw = await kv.get(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}
async function writeJson(key: string, value: unknown): Promise<void> {
  const kv = getConfigKV();
  if (kv) await kv.put(key, JSON.stringify(value));
}

// ===== property overrides (localized) =====
export interface PropertyOverrides {
  hotelName?: string;
  /** Short type label (e.g. "Boutique hotel", "Apartment") — shown on the
   *  collection page badge. Per-language, so it can be translated. */
  propertyType?: string;
  address?: string;
  description?: string;
  phone?: string;
  email?: string;
}
const OVERRIDE_FIELDS: (keyof PropertyOverrides)[] = [
  "hotelName",
  "propertyType",
  "address",
  "description",
  "phone",
  "email",
];
const overridesKey = (pid: string) => `overrides:${pid}`;
const overridesMap = (pid: string) =>
  readJson<LangMap<PropertyOverrides>>(overridesKey(pid)).then((m) => m ?? {});

export async function getOverrides(pid: string, lang = DEFAULT_LANG): Promise<PropertyOverrides> {
  const m = await overridesMap(pid);
  return { ...(m[DEFAULT_LANG] ?? {}), ...(m[lang] ?? {}) };
}
export async function getOverridesRaw(pid: string, lang: string): Promise<PropertyOverrides> {
  return (await overridesMap(pid))[lang] ?? {};
}
export async function saveOverrides(
  pid: string,
  lang: string,
  input: Record<string, FormDataEntryValue>,
): Promise<void> {
  const next: PropertyOverrides = {};
  for (const f of OVERRIDE_FIELDS) {
    const v = String(input[f] ?? "").trim();
    if (v) next[f] = v;
  }
  const m = await overridesMap(pid);
  m[lang] = next;
  await writeJson(overridesKey(pid), m);
}

// ===== editable page content (localized) =====
interface SiteContent {
  search?: SearchContent;
  pages?: Record<string, Record<string, string>>;
  /** Free-text facility lines, one per entry. The curated facility KEYS live in
   *  settings (language-independent); only these need translating. */
  facilitiesExtra?: string[];
  /** Guest-portal copy — TRANSLATIONS ONLY (see getPortalMessage). */
  portal?: PortalContent;
}

/** Localized guest-portal copy. */
export interface PortalContent {
  afterDeadlineMessage?: string;
}
const contentKey = (pid: string) => `content:${pid}`;
const contentMap = (pid: string) =>
  readJson<LangMap<SiteContent>>(contentKey(pid)).then((m) => m ?? {});

export async function getSearchContent(pid: string, lang = DEFAULT_LANG): Promise<SearchContent> {
  const m = await contentMap(pid);
  const base = m[DEFAULT_LANG]?.search ?? {};
  const loc = m[lang]?.search ?? {};
  const d = searchDefaults(lang);
  return {
    eyebrow: loc.eyebrow ?? base.eyebrow,
    heading: loc.heading ?? base.heading ?? d.heading,
    intro: loc.intro ?? base.intro ?? d.intro,
    promoText: loc.promoText ?? base.promoText ?? d.promoText,
    promoPlaceholder: loc.promoPlaceholder ?? base.promoPlaceholder ?? DEFAULT_PROMO_PLACEHOLDER,
    searchButton: loc.searchButton ?? base.searchButton ?? d.searchButton,
    highlights: loc.highlights ?? base.highlights ?? d.highlights,
    heroImage: base.heroImage, // language-independent — always from the base entry
  };
}
export async function getSearchContentRaw(pid: string, lang: string): Promise<SearchContent> {
  return (await contentMap(pid))[lang]?.search ?? {};
}
/** The hero image lives on the default-language base entry, regardless of which
 *  language tab is being edited. */
export async function getHeroImage(pid: string): Promise<string | undefined> {
  return (await contentMap(pid))[DEFAULT_LANG]?.search?.heroImage;
}
export async function saveHeroImage(pid: string, url: string | null): Promise<void> {
  const m = await contentMap(pid);
  const base = m[DEFAULT_LANG] ?? {};
  m[DEFAULT_LANG] = {
    ...base,
    search: { ...(base.search ?? {}), heroImage: url ?? undefined },
  };
  await writeJson(contentKey(pid), m);
}
export async function saveSearchContent(
  pid: string,
  lang: string,
  search: SearchContent,
): Promise<void> {
  const m = await contentMap(pid);
  // heroImage rides on the same entry but is owned by saveHeroImage — carry it
  // over so a text-only save can't wipe a previously uploaded image.
  m[lang] = { ...(m[lang] ?? {}), search: { ...search, heroImage: m[lang]?.search?.heroImage } };
  await writeJson(contentKey(pid), m);
}

// ===== guest-portal copy (localized) =====
//
// Storage is split on purpose. The DEFAULT language's after-deadline message
// stays in `settings.afterDeadlineMessage`, where it has always lived: the
// management API reads and writes it there, and no hotel's existing copy needs
// migrating. Every OTHER language's translation lives in the content store
// beside the rest of the site's translations.
//
// So each language has exactly one writer, which is the whole point: the
// message used to be a single global field on a page that shows an "Editing:
// [language]" switcher, so typing the German version and saving overwrote the
// English one. Hotels reported that as "I can't translate this text".

/** The after-deadline message a guest reading in `lang` should see: their
 *  language's translation, else the default-language text, else undefined —
 *  and then the portal falls back to its own built-in string. */
export async function getPortalMessage(pid: string, lang = DEFAULT_LANG): Promise<string | undefined> {
  const base = (await getSettings(pid)).afterDeadlineMessage;
  if (lang === DEFAULT_LANG) return base;
  const m = await contentMap(pid);
  return m[lang]?.portal?.afterDeadlineMessage || base;
}

/** What the EDITOR shows for `lang`: the default language's stored text, or a
 *  translation — empty until translated, never prefilled with the original
 *  (see TranslationNote: a prefilled field reads as "already translated"). */
export async function getPortalMessageRaw(pid: string, lang: string): Promise<string | undefined> {
  if (lang === DEFAULT_LANG) return (await getSettings(pid)).afterDeadlineMessage;
  return (await contentMap(pid))[lang]?.portal?.afterDeadlineMessage;
}

/** Store one language's translation (blank clears it, falling back to the
 *  default language again). Never called for the default language — that text
 *  belongs to savePortalSettings. */
export async function savePortalTranslation(pid: string, lang: string, message: string): Promise<void> {
  if (lang === DEFAULT_LANG) return;
  const m = await contentMap(pid);
  const entry = m[lang] ?? {};
  const text = message.trim();
  if (text) entry.portal = { afterDeadlineMessage: text };
  else delete entry.portal;
  m[lang] = entry;
  await writeJson(contentKey(pid), m);
}

export async function getPageText(
  pid: string,
  pageId: string,
  lang = DEFAULT_LANG,
): Promise<Record<string, string>> {
  const m = await contentMap(pid);
  const base = m[DEFAULT_LANG]?.pages?.[pageId] ?? {};
  const loc = m[lang]?.pages?.[pageId] ?? {};
  return withDefaults(pageId, { ...base, ...loc }, lang);
}
/**
 * The stored overrides for a page with NO defaults merged in — the same
 * default-language-then-this-language merge `getPageText` does, so a caller can
 * tell "the hotel typed this" from "nobody typed anything and you're looking at
 * our default". Checkout needs that distinction: it substitutes the EU order-
 * button wording for OUR default only, never over the hotel's own words.
 */
export async function getPageTextRaw(
  pid: string,
  pageId: string,
  lang = DEFAULT_LANG,
): Promise<Record<string, string>> {
  const m = await contentMap(pid);
  return { ...(m[DEFAULT_LANG]?.pages?.[pageId] ?? {}), ...(m[lang]?.pages?.[pageId] ?? {}) };
}
export async function getPageOverridesRaw(
  pid: string,
  pageId: string,
  lang: string,
): Promise<Record<string, string>> {
  const m = await contentMap(pid);
  return m[lang]?.pages?.[pageId] ?? {};
}
export async function savePageContent(
  pid: string,
  pageId: string,
  lang: string,
  input: Record<string, FormDataEntryValue>,
): Promise<void> {
  const def = pageDef(pageId);
  if (!def) return;
  const data: Record<string, string> = {};
  for (const f of def.fields) {
    const v = String(input[f.key] ?? "").trim();
    if (v) data[f.key] = v;
  }
  const m = await contentMap(pid);
  const entry = m[lang] ?? {};
  entry.pages = { ...(entry.pages ?? {}), [pageId]: data };
  m[lang] = entry;
  await writeJson(contentKey(pid), m);
}

/** Free-text facility lines for `lang`, falling back to the default language as
 *  a whole list — a partial translation of a list reads worse than the original,
 *  so this one does NOT merge line by line the way single fields do. */
export async function getFacilitiesExtra(pid: string, lang = DEFAULT_LANG): Promise<string[]> {
  const m = await contentMap(pid);
  const loc = m[lang]?.facilitiesExtra;
  if (loc && loc.length) return loc;
  return m[DEFAULT_LANG]?.facilitiesExtra ?? [];
}
export async function getFacilitiesExtraRaw(pid: string, lang: string): Promise<string[]> {
  return (await contentMap(pid))[lang]?.facilitiesExtra ?? [];
}
export async function saveFacilitiesExtra(pid: string, lang: string, lines: string[]): Promise<void> {
  const m = await contentMap(pid);
  m[lang] = { ...(m[lang] ?? {}), facilitiesExtra: lines.length ? lines : undefined };
  await writeJson(contentKey(pid), m);
}

// ===== editable email templates (localized) =====
interface EmailContent {
  templates?: Record<string, Record<string, string>>;
}
const emailContentKey = (pid: string) => `email_content:${pid}`;
const emailContentMap = (pid: string) =>
  readJson<LangMap<EmailContent>>(emailContentKey(pid)).then((m) => m ?? {});

/** Merged template fields (defaults + base[en] + lang overrides). */
export async function getEmailTemplate(
  pid: string,
  id: string,
  lang = DEFAULT_LANG,
): Promise<Record<string, string>> {
  const m = await emailContentMap(pid);
  const base = m[DEFAULT_LANG]?.templates?.[id] ?? {};
  const loc = m[lang]?.templates?.[id] ?? {};
  return withEmailDefaults(id, { ...base, ...loc }, lang);
}
export async function getEmailOverridesRaw(
  pid: string,
  id: string,
  lang: string,
): Promise<Record<string, string>> {
  const m = await emailContentMap(pid);
  return m[lang]?.templates?.[id] ?? {};
}
export async function saveEmailContent(
  pid: string,
  id: string,
  lang: string,
  input: Record<string, FormDataEntryValue>,
): Promise<void> {
  const def = emailDef(id);
  if (!def) return;
  const data: Record<string, string> = {};
  for (const f of def.fields) {
    const v = String(input[f.key] ?? "").trim();
    if (v) data[f.key] = v;
  }
  const m = await emailContentMap(pid);
  const entry = m[lang] ?? {};
  entry.templates = { ...(entry.templates ?? {}), [id]: data };
  m[lang] = entry;
  await writeJson(emailContentKey(pid), m);
}

const cleanEmail = (v: FormDataEntryValue | null): string | undefined => {
  const s = String(v ?? "").trim().toLowerCase();
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s) ? s : undefined;
};

/** Email sender identity + host-notification settings. Merges into existing
 *  settings (doesn't reuse saveSettings, which would clobber other fields). */
export async function saveEmailSettings(pid: string, form: FormData): Promise<SiteSettings> {
  const existing = await getSettings(pid);
  const next: SiteSettings = {
    ...existing,
    emailFromName: String(form.get("emailFromName") ?? "").trim() || undefined,
    emailReplyTo: cleanEmail(form.get("emailReplyTo")),
    hostNotifyEmail: cleanEmail(form.get("hostNotifyEmail")),
    notifyHostOnBooking: form.get("notifyHostOnBooking") === "on",
    notifyHostOnCancel: form.get("notifyHostOnCancel") === "on",
  };
  await writeJson(settingsKey(pid), next);
  return next;
}

// ===== general site settings (global, not localized) =====
const settingsKey = (pid: string) => `settings:${pid}`;

/** Merge a partial into a property's settings (never clobbers untouched fields).
 *  Undefined values in `partial` are skipped so callers can pass sparse objects. */
export async function patchSettings(
  pid: string,
  partial: Partial<SiteSettings>,
): Promise<SiteSettings> {
  const existing = await getSettings(pid);
  const next = { ...existing };
  for (const [k, v] of Object.entries(partial)) {
    if (v === undefined) continue;
    // null = clear the field (the management API's explicit-clear contract);
    // deleted rather than stored so optional-field reads stay `undefined`.
    if (v === null) delete (next as Record<string, unknown>)[k];
    else (next as Record<string, unknown>)[k] = v;
  }
  await writeJson(settingsKey(pid), next);
  return next;
}

export async function getSettings(pid: string): Promise<SiteSettings> {
  return (await readJson<SiteSettings>(settingsKey(pid))) ?? {};
}

// Listing pages that read a key per property (collections: 144 properties on the
// superadmin account) must use the bulk reader — see getConfigKVMany.
async function readJsonMany<T>(keys: string[]): Promise<Map<string, T | null>> {
  const raw = await getConfigKVMany(keys);
  const out = new Map<string, T | null>();
  for (const [k, v] of raw) {
    let parsed: T | null = null;
    if (v) {
      try {
        parsed = JSON.parse(v) as T;
      } catch {
        parsed = null;
      }
    }
    out.set(k, parsed);
  }
  return out;
}

/** Display names for many properties at once — the same value `getOverrides`
 *  gives for `hotelName`, read in bulk. Absent = no override set. */
export async function getHotelNames(pids: string[]): Promise<Map<string, string | undefined>> {
  const maps = await readJsonMany<LangMap<PropertyOverrides>>(pids.map(overridesKey));
  return new Map(
    pids.map((pid) => {
      const m = maps.get(overridesKey(pid));
      return [pid, m?.[DEFAULT_LANG]?.hotelName || undefined] as const;
    }),
  );
}

/** Whether each property has map coordinates, read in bulk. */
export async function getHasGeo(pids: string[]): Promise<Map<string, boolean>> {
  const maps = await readJsonMany<SiteSettings>(pids.map(settingsKey));
  return new Map(
    pids.map((pid) => {
      const s = maps.get(settingsKey(pid));
      return [pid, Boolean(s?.latitude && s?.longitude)] as const;
    }),
  );
}

/** What the collection directory shows for each property — overrides, settings
 *  and hero image — in three bulk reads instead of three gets per property. */
export async function getDirectoryFields(
  pids: string[],
): Promise<Map<string, { overrides: PropertyOverrides; settings: SiteSettings; heroImage?: string }>> {
  const [ovs, sets, contents] = await Promise.all([
    readJsonMany<LangMap<PropertyOverrides>>(pids.map(overridesKey)),
    readJsonMany<SiteSettings>(pids.map(settingsKey)),
    readJsonMany<LangMap<SiteContent>>(pids.map(contentKey)),
  ]);
  return new Map(
    pids.map((pid) => [
      pid,
      {
        overrides: ovs.get(overridesKey(pid))?.[DEFAULT_LANG] ?? {},
        settings: sets.get(settingsKey(pid)) ?? {},
        heroImage: contents.get(contentKey(pid))?.[DEFAULT_LANG]?.search?.heroImage,
      },
    ]),
  );
}

/** Removes the named fields from a property's settings, leaving the rest. */
export async function clearSettingsFields(pid: string, keys: (keyof SiteSettings)[]): Promise<void> {
  const existing = await getSettings(pid);
  const next = { ...existing };
  for (const k of keys) delete next[k];
  await writeJson(settingsKey(pid), next);
}

// ===== Viva payments config (per property) =====
// Its own KV key, NOT a SiteSettings field: settings objects flow into loader
// data across the admin, and these are live credentials — one careless
// `return { settings }` would serialize the client secret into HTML.
const vivaKey = (pid: string) => `viva_config:${pid}`;

export async function getVivaConfig(pid: string): Promise<VivaConfig | null> {
  const v = await readJson<VivaConfig>(vivaKey(pid));
  return vivaConfigured(v) ? v : null;
}

/** Store (or, with null, disconnect) the property's Viva credentials. */
export async function saveVivaConfig(pid: string, config: VivaConfig | null): Promise<void> {
  const kv = getConfigKV();
  if (!kv) return;
  if (config) await writeJson(vivaKey(pid), config);
  else await kv.delete(vivaKey(pid));
}
const iyzicoKey = (pid: string) => `iyzico_config:${pid}`;

export async function getIyzicoConfig(pid: string): Promise<IyzicoConfig | null> {
  const c = await readJson<IyzicoConfig>(iyzicoKey(pid));
  return iyzicoConfigured(c) ? c : null;
}

/** Store (or, with null, disconnect) the property's iyzico credentials. Their
 *  own KV key rather than the settings blob, for the same reason as Viva's: a
 *  secret key has no business riding along with every settings read. */
export async function saveIyzicoConfig(pid: string, config: IyzicoConfig | null): Promise<void> {
  const kv = getConfigKV();
  if (!kv) return;
  if (config) await writeJson(iyzicoKey(pid), config);
  else await kv.delete(iyzicoKey(pid));
}
const c2pKey = (pid: string) => `c2p_config:${pid}`;

export async function getC2pConfig(pid: string): Promise<C2pConfig | null> {
  const c = await readJson<C2pConfig>(c2pKey(pid));
  return c2pConfigured(c) ? c : null;
}

/** Store (or, with null, disconnect) the property's 2C2P credentials. Own KV
 *  key, same reason as Viva's and iyzico's: the secret key must never ride
 *  along with a settings read. */
export async function saveC2pConfig(pid: string, config: C2pConfig | null): Promise<void> {
  const kv = getConfigKV();
  if (!kv) return;
  if (config) await writeJson(c2pKey(pid), config);
  else await kv.delete(c2pKey(pid));
}

/** Accept only http(s) URLs; otherwise drop (so a bad value never becomes a link). */
function safeUrl(v: FormDataEntryValue | null): string | undefined {
  const s = String(v ?? "").trim();
  if (!s) return undefined;
  try {
    const u = new URL(s);
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** The hotel's own legal links, from the three slots on the General page.
 *  Rows are read positionally (`getAll` returns one entry per slot, including
 *  the empty ones), so the mode select must never be a checkbox — an unticked
 *  box submits nothing and would shift every later row's mode onto the wrong
 *  link. A row with no label is not a link, so it is dropped. */
function legalLinksFrom(form: FormData): LegalLink[] | undefined {
  const labels = form.getAll("legalLabel").map((v) => String(v).trim());
  const urls = form.getAll("legalUrl");
  const modes = form.getAll("legalMode").map(String);
  const rows = labels
    .map((label, i) => ({ label, url: safeUrl(urls[i] ?? null), accept: modes[i] === "accept" }))
    .filter((l) => l.label)
    .map((l) => (l.accept ? l : { label: l.label, url: l.url }));
  return rows.length ? rows : undefined;
}

/**
 * The look: brand colour and typeface.
 *
 * A MERGE, like `savePropertyMeta` — these live on the design screen beside the
 * template, not on General, so General's save must not touch them. They used to
 * be read straight out of General's form, which meant any save there rewrote
 * them from whatever fields happened to be present.
 */
export async function saveBrand(pid: string, form: FormData): Promise<SiteSettings> {
  const existing = await getSettings(pid);
  const themeRaw = String(form.get("theme") ?? "").trim();
  const font = String(form.get("themeFont") ?? "").trim();
  const next: SiteSettings = {
    ...existing,
    theme: themeRaw === "custom" || isThemeId(themeRaw) ? (themeRaw as SiteSettings["theme"]) : undefined,
    customColor: normalizeHex(String(form.get("customColor") ?? "")),
    customBg: normalizeHex(String(form.get("customBg") ?? "")),
    // Only one of the curated pairings, or unset for the default — never an
    // arbitrary family, which would be a font nobody has loaded.
    themeFont: isFontPairId(font) && font !== "default" ? font : undefined,
  };
  // Google families for headings / body. Absent field = untouched (an older
  // form); blank = back to the pair's face; a name is stored in its canonical
  // spelling, and only if it's in the catalogue. The caller has already
  // mirrored it (ensureGoogleFont) — a family with no files would render as
  // its fallback, so the action refuses to save one it couldn't copy.
  for (const [field, prop] of [["fontHeading", "fontHeading"], ["fontBody", "fontBody"]] as const) {
    const raw = form.get(field);
    if (raw === null) continue;
    const name = String(raw).trim();
    if (!name) next[prop] = undefined;
    else {
      const found = findGoogleFont(name);
      if (found) next[prop] = found.family;
    }
  }
  // The advanced stylesheet travels in the same form. Absent field = untouched
  // (an older form, or the API), so this save can't wipe a sheet it never saw;
  // present and blank = cleared. The action has already rejected an over-long
  // one, so a failed check here keeps what was stored rather than guessing.
  const cssField = form.get("customCss");
  if (cssField !== null) {
    const checked = checkCustomCss(String(cssField));
    if (checked.ok) next.customCss = checked.css || undefined;
  }
  await writeJson(settingsKey(pid), next);
  return next;
}

/** The guest default must be one of the languages being saved; anything else
 *  (a stale option, a hand-edited form) is dropped rather than stored. */
function cleanDefaultLanguage(v: FormDataEntryValue | null, languages: string[]): string | undefined {
  const code = String(v ?? "").trim();
  if (!isLang(code) || code === DEFAULT_LANG) return undefined;
  return languages.includes(code) ? code : undefined;
}

/**
 * The guest language for a request on THIS property — `langFromRequest` with
 * the property's enabled + default languages. Child loaders run in parallel with
 * the layout's, so each resolves it for itself; settings come from the
 * per-request KV cache, so the repeat reads are free.
 */
export async function guestLang(request: Request, pid: string): Promise<string> {
  return langFromRequest(request, await getSettings(pid));
}

export async function saveSettings(
  pid: string,
  form: FormData,
  opts?: { persistLive?: boolean },
): Promise<SiteSettings> {
  const existing = await getSettings(pid);
  const persistLive = opts?.persistLive !== false;
  const next: SiteSettings = {
    ...existing,
    currency: cleanCurrency(form.get("currency"), existing.currency),
    pricingMode: form.get("pricingMode") === "per_person" ? "per_person" : "per_room",
    termsUrl: safeUrl(form.get("termsUrl")),
    privacyUrl: safeUrl(form.get("privacyUrl")),
    legalLinks: legalLinksFrom(form),
    languages: form.getAll("languages").map(String),
    defaultLanguage: cleanDefaultLanguage(form.get("defaultLanguage"), form.getAll("languages").map(String)),
    liveBooking: ownerOnlyValue(existing.liveBooking, form.get("liveBooking") === "on", persistLive),
    singleUnit: form.get("singleUnit") === "on",
    timezone: cleanTimezone(form.get("timezone")),
    bookingCutoffDays: cutoffDays(form.get("bookingCutoffDays")),
    bookingCutoffTime: cleanTime(form.get("bookingCutoffTime")),
    preselectFirstAvailable: form.get("preselectFirstAvailable") === "on",
    marketingOptIn: form.get("marketingOptIn") === "on",
  };
  await writeJson(settingsKey(pid), next);
  return next;
}

/** Merge the property-level Google/location/check-in fields into settings without
 *  touching the rest (these are edited on the Property details page, not General,
 *  so we must not clobber theme/currency/etc.). */
export async function savePropertyMeta(pid: string, form: FormData): Promise<SiteSettings> {
  const existing = await getSettings(pid);
  const next: SiteSettings = {
    ...existing,
    checkinTime: cleanTime(form.get("checkinTime")),
    checkinUntil: cleanTime(form.get("checkinUntil")),
    checkoutTime: cleanTime(form.get("checkoutTime")),
    addressCity: String(form.get("addressCity") ?? "").trim() || undefined,
    addressRegion: String(form.get("addressRegion") ?? "").trim() || undefined,
    addressPostalCode: String(form.get("addressPostalCode") ?? "").trim() || undefined,
    addressCountry: String(form.get("addressCountry") ?? "").trim().toUpperCase().slice(0, 2) || undefined,
    latitude: cleanCoord(form.get("latitude")),
    longitude: cleanCoord(form.get("longitude")),
  };
  await writeJson(settingsKey(pid), next);
  return next;
}

/** A supported currency code, or the property's current one — a malformed POST
 *  must not switch a live property to a code Stripe would refuse to charge. */
function cleanCurrency(v: FormDataEntryValue | null, current: string | undefined): string | undefined {
  const s = String(v ?? "").trim().toUpperCase();
  if (!s) return undefined;
  return isSupportedCurrency(s) ? s : current;
}

/** A valid IANA timezone string, or undefined. */
function cleanTimezone(v: FormDataEntryValue | null): string | undefined {
  const s = String(v ?? "").trim();
  if (!s) return undefined;
  try {
    new Intl.DateTimeFormat("en", { timeZone: s });
    return s;
  } catch {
    return undefined;
  }
}

/** Lead-time days: "" / "off" = no limit; 0-7 = required lead (0 = same-day). */
function cutoffDays(v: FormDataEntryValue | null): number | undefined {
  const s = String(v ?? "").trim();
  if (s === "" || s === "off") return undefined;
  const n = parseInt(s, 10);
  return Number.isFinite(n) && n >= 0 && n <= 7 ? n : undefined;
}

/** Normalize an "HH:MM" time, or undefined if malformed. */
function cleanTime(v: FormDataEntryValue | null): string | undefined {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(v ?? "").trim());
  if (!m) return undefined;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return undefined;
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

/** A decimal-degrees coordinate, kept as a normalized string (or undefined). */
function cleanCoord(v: FormDataEntryValue | null): string | undefined {
  const s = String(v ?? "").trim();
  if (!s) return undefined;
  const n = Number(s);
  return Number.isFinite(n) ? String(n) : undefined;
}

/** The property's booking lead-time cutoff, for the guest-flow date guards. */
export async function getBookingCutoff(pid: string): Promise<BookingCutoff> {
  return bookingCutoffOf(await getSettings(pid));
}

/** True only when this property has explicitly selected Channex on the
 *  Connectivity page. Gates all inbound Channex sync + outbound booking push. */
export async function isChannexConnected(pid: string): Promise<boolean> {
  if (!pid) return false;
  return (await getSettings(pid)).connectedSystem === "channex";
}

/** Apply AI-generated (or manually pasted) brand theme tokens: accent + optional
 *  background hex and a curated font-pair id. Merge-safe. A valid accent switches
 *  the theme to "custom" so it takes effect; invalid/missing values are ignored
 *  (kept from existing) so a bad paste can't wipe the theme. */
export async function saveThemeTokens(
  pid: string,
  input: { accent?: string; bg?: string; font?: string },
): Promise<SiteSettings> {
  const existing = await getSettings(pid);
  const accent = normalizeHex(String(input.accent ?? ""));
  const bg = normalizeHex(String(input.bg ?? ""));
  const font = input.font && isFontPairId(input.font) ? input.font : undefined;
  const next: SiteSettings = {
    ...existing,
    theme: accent ? "custom" : existing.theme,
    customColor: accent ?? existing.customColor,
    customBg: bg ?? existing.customBg,
    themeFont: font ?? existing.themeFont,
  };
  await writeJson(settingsKey(pid), next);
  return next;
}

/** Set (or clear, with undefined) the connected channel-manager/PMS system.
 *  Merges into existing settings rather than rewriting the whole form. */
export async function saveConnectivity(pid: string, system: string | undefined): Promise<SiteSettings> {
  const existing = await getSettings(pid);
  const next: SiteSettings = { ...existing, connectedSystem: system || undefined };
  await writeJson(settingsKey(pid), next);
  return next;
}

/** Merge the Google Hotels ARI push settings (enable toggle + window). Leaves the
 *  rest of settings untouched. */
export async function saveGoogleAriSettings(
  pid: string,
  input: { push: boolean; windowDays?: number; program?: "hotels" | "vacation_rentals" },
): Promise<SiteSettings> {
  const existing = await getSettings(pid);
  const n = input.windowDays;
  const windowDays = Number.isFinite(n) && (n as number) > 0 ? Math.min(500, Math.round(n as number)) : undefined;
  // Vacation Rentals is only valid for a single-unit property; ignore the choice
  // otherwise so a multi-room property can't be pushed as a single VR listing.
  const program: "hotels" | "vacation_rentals" =
    input.program === "vacation_rentals" && existing.singleUnit ? "vacation_rentals" : "hotels";
  const next: SiteSettings = {
    ...existing,
    googleAriPush: input.push,
    googleAriWindowDays: windowDays,
    googleProgram: program,
  };
  await writeJson(settingsKey(pid), next);
  return next;
}

/** Per-property Google ARI last-sync status. Kept in its OWN KV key — never
 *  merged into settings: these writes fire from automated contexts (the cron
 *  sweep and every Channex change webhook), and a read-modify-write of the
 *  settings object there would race admin saves and silently drop fields (the
 *  classic single-KV-key clobber). Racing against itself is harmless — it's
 *  display-only status. */
export interface GoogleAriSyncStatus {
  /** ISO timestamp of the push. */
  at: string;
  /** Per-message result (property_data / rate / avail / inventory / taxes / promotions). */
  results: { kind: string; ok: boolean; detail: string }[];
}
const googleAriSyncKey = (pid: string) => `google_ari_sync:${pid}`;

/** Record the outcome of a Google ARI push so the admin can show last-sync state. */
export async function recordGoogleAriSync(pid: string, status: GoogleAriSyncStatus): Promise<void> {
  await writeJson(googleAriSyncKey(pid), status);
}

export async function getGoogleAriSync(pid: string): Promise<GoogleAriSyncStatus | null> {
  return readJson<GoogleAriSyncStatus>(googleAriSyncKey(pid));
}

/** Set/clear the property's connected Stripe account (merge-style). Passing
 *  undefined for `accountId` disconnects. */
export async function savePaymentSettings(
  pid: string,
  patch: { stripeAccountId?: string; stripeChargesEnabled?: boolean },
): Promise<SiteSettings> {
  const existing = await getSettings(pid);
  const next: SiteSettings = {
    ...existing,
    stripeAccountId: patch.stripeAccountId || undefined,
    stripeChargesEnabled: patch.stripeAccountId ? patch.stripeChargesEnabled ?? false : undefined,
  };
  await writeJson(settingsKey(pid), next);
  return next;
}

const posInt = (v: FormDataEntryValue | null): number | undefined => {
  const n = parseInt(String(v ?? ""), 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

/** Like posInt but 0 survives — for a field where zero means something. An empty
 *  box is still undefined, so "no deadline" and "0 hours" stay distinguishable. */
const nonNegInt = (v: FormDataEntryValue | null): number | undefined => {
  const raw = String(v ?? "").trim();
  if (!raw) return undefined;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
};

/** A "HH:MM" wall-clock time, or undefined when blank/malformed. */
const hhmm = (v: FormDataEntryValue | null): string | undefined => {
  const raw = String(v ?? "").trim();
  return parseHHMM(raw) == null ? undefined : raw;
};

// ===== taxes & fees =====
const num = (v: unknown, min = 0): number => {
  const n = Number(v);
  return Number.isFinite(n) && n >= min ? n : min;
};
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const rid = () => Math.random().toString(36).slice(2, 10);

function parseJson<T>(form: FormData, key: string): T[] {
  try {
    const v = JSON.parse(String(form.get(key) ?? "[]"));
    return Array.isArray(v) ? (v as T[]) : [];
  } catch {
    return [];
  }
}

/** A city-tax child age limit: whole years 1–17 (child ages run 0–17). */
function validChildAge(v: unknown): boolean {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 17;
}

/** `nameTranslations`, cleaned, as a spreadable fragment (nothing when empty). */
const withNames = (v: unknown) => {
  const names = cleanNameTranslations(v);
  return names ? { nameTranslations: names } : {};
};

export async function saveTaxSettings(pid: string, form: FormData): Promise<SiteSettings> {
  const existing = await getSettings(pid);

  const taxes: TaxRule[] = parseJson<Partial<TaxRule>>(form, "taxesJson")
    .map((t) => ({
      id: String(t.id || rid()),
      name: String(t.name ?? "").trim() || "VAT",
      rate: clamp(num(t.rate), 0, 100),
      ...withNames(t.nameTranslations),
    }))
    .filter((t) => t.rate > 0);

  const FEE_BASES = ["booking", "room", "room_night", "person", "person_night"] as const;
  const fees: FeeRule[] = parseJson<Partial<FeeRule>>(form, "feesJson")
    .map((f): FeeRule => {
      const kind = f.kind === "fixed" ? "fixed" : "percent";
      // Basis applies to fixed fees only; "booking" (flat per stay) is the
      // default and stored as absent, matching legacy configs.
      const basis =
        kind === "fixed" && f.basis && f.basis !== "booking" && (FEE_BASES as readonly string[]).includes(f.basis)
          ? f.basis
          : undefined;
      return {
        id: String(f.id || rid()),
        name: String(f.name ?? "").trim() || "Fee",
        kind,
        amount: num(f.amount),
        taxable: f.taxable === true,
        ...(basis ? { basis } : {}),
        ...withNames(f.nameTranslations),
      };
    })
    .filter((f) => f.amount > 0);

  const ctRaw = parseJson<Partial<CityTaxConfig>>(form, "cityTaxJson")[0];
  // Advanced seasonal rates: valid MM-DD bounds + a positive amount, max 3.
  // Fewer than 2 valid seasons = not seasonal (a single "season" is just the
  // base amount), so the config stays simple.
  const isMonthDay = (v: unknown): v is string => typeof v === "string" && /^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(v);
  const seasons = (Array.isArray(ctRaw?.seasons) ? ctRaw.seasons : [])
    .filter((s) => isMonthDay(s?.from) && isMonthDay(s?.to) && num(s?.amount) >= 0)
    .map((s) => ({ from: s.from, to: s.to, amount: num(s.amount) }))
    .slice(0, 3);
  const cityTax: CityTaxConfig | undefined = ctRaw
    ? {
        enabled: ctRaw.enabled === true,
        name: String(ctRaw.name ?? "").trim() || "City tax",
        amount: num(ctRaw.amount),
        basis:
          ctRaw.basis === "room_night" || ctRaw.basis === "room_stay"
            ? ctRaw.basis
            : "person_night",
        taxable: ctRaw.taxable === true,
        childrenExempt: ctRaw.childrenExempt === true,
        ...(ctRaw.childrenExempt === true && validChildAge(ctRaw.childrenExemptUnderAge)
          ? { childrenExemptUnderAge: Number(ctRaw.childrenExemptUnderAge) }
          : {}),
        maxNights: Math.round(num(ctRaw.maxNights)),
        ...(seasons.length >= 2 ? { seasons } : {}),
        ...withNames(ctRaw.nameTranslations),
      }
    : undefined;

  const next: SiteSettings = {
    ...existing,
    taxesInclusive: form.get("taxesInclusive") === "on",
    taxes,
    fees,
    cityTax,
  };
  await writeJson(settingsKey(pid), next);
  return next;
}

export async function savePortalSettings(
  pid: string,
  form: FormData,
  opts?: { persistAutoRefund?: boolean; persistMessage?: boolean },
): Promise<SiteSettings> {
  const existing = await getSettings(pid);
  const persistAutoRefund = opts?.persistAutoRefund !== false;
  // False when a TRANSLATION tab is being saved: the textarea then holds that
  // language's text, which must not land on top of the original.
  const persistMessage = opts?.persistMessage !== false;
  const unit = (k: string) => {
    const u = String(form.get(k) ?? "");
    return isDeadlineUnit(u) ? u : undefined;
  };
  const next: SiteSettings = {
    ...existing,
    allowCancel: form.get("allowCancel") === "on",
    allowModify: form.get("allowModify") === "on",
    autoRefund: ownerOnlyValue(existing.autoRefund, form.get("autoRefund") === "on", persistAutoRefund),
    // 0 is a REAL value here, not "unset": with the 18:00 anchor it means free
    // cancellation until 6pm on the day of arrival. posInt would silently turn it
    // into "no deadline at all", which is a refund promise nobody made.
    cancelDeadlineValue: nonNegInt(form.get("cancelDeadlineValue")),
    cancelDeadlineUnit: unit("cancelDeadlineUnit"),
    cancelAnchorTime: hhmm(form.get("cancelAnchorTime")),
    modifyDeadlineValue: posInt(form.get("modifyDeadlineValue")),
    modifyDeadlineUnit: unit("modifyDeadlineUnit"),
    afterDeadlineMessage: persistMessage
      ? String(form.get("afterDeadlineMessage") ?? "").trim() || undefined
      : existing.afterDeadlineMessage,
  };
  await writeJson(settingsKey(pid), next);
  return next;
}
