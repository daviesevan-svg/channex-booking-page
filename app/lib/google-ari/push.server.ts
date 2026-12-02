// Google Hotels ARI — transport + per-property push orchestration.
//
// Push model: we POST OTA/Transaction XML to Google's whitelisted upload
// endpoints (auth is IP-whitelist based — no key/secret in the request). Google
// answers 200 with an OTA body describing success or errors. Best-effort: these
// never throw into callers; every push returns a structured result and the
// outcome is recorded on the property so the admin can show it.
import { getConfig } from "../config.server";
import type { InventoryScope } from "../ari/read.server";
import { hasAdvanceWindow } from "../advance-window";
import { localNowParts } from "../dates";
import { submitGoogleAriWork } from "./queue-client.server";
import { getRooms, getRates, rateChannexId } from "../catalog.server";
import type { SiteSettings } from "../content";
import { checkGoogleReadiness } from "../google-readiness.server";
import { getSettings, recordGoogleAriSync } from "../overrides.server";
import {
  buildAvailXml,
  buildInvCountXml,
  buildPromotionsXml,
  buildPropertyDataXml,
  buildRateAmountXml,
  buildTaxesXml,
  type AriEnvelope,
  type AvailEntry,
  type InvEntry,
  type PropertyRate,
  type PropertyRoom,
} from "./xml";
import { getProperties } from "../properties.server";
import { ariWindow, collectAri, googleTaxLines } from "./rates.server";
import { googlePromotions } from "./promotions.server";
import { gateMatchStatus } from "./status.server";

/** Google upload paths (joined onto `googleAriBaseUrl`). */
export const ARI_PATHS = {
  propertyData: "/travel/hotels/uploads/property_data",
  rate: "/travel/hotels/uploads/ota/hotel_rate_amount_notif",
  avail: "/travel/hotels/uploads/ota/hotel_avail_notif",
  inventory: "/travel/hotels/uploads/ota/hotel_inv_count_notif",
  taxes: "/travel/hotels/uploads/taxes",
  promotions: "/travel/hotels/uploads/promotions",
} as const;

export interface AriPushResult {
  /** Which message this is (e.g. "property_data"). */
  kind: string;
  ok: boolean;
  detail: string;
}

/** A short, safe message id: alphanumeric/underscore/dash only, per Google. */
function messageId(kind: string): string {
  const rand = crypto.randomUUID().replace(/-/g, "");
  return `${kind}_${rand}`;
}

function nowTimestamp(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** POST an ARI XML document to a Google upload path and interpret the reply.
 *  Google returns HTTP 200 with an OTA body; we treat a non-2xx, a fetch error,
 *  or an error/failure marker in the body as a failure. */
export async function postToGoogleAri(kind: string, path: string, xml: string): Promise<AriPushResult> {
  const { googleAriBaseUrl, googleAriProxyKey } = getConfig();
  try {
    const res = await fetch(`${googleAriBaseUrl}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/xml",
        // Authenticates us to the egress proxy (ignored on a direct-to-Google push).
        ...(googleAriProxyKey ? { "X-Ari-Proxy-Key": googleAriProxyKey } : {}),
      },
      body: xml,
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await res.text().catch(() => "")).trim();
    // Google replies with an OTA <Errors>/<Error> block or, on the proprietary
    // endpoints, <Issue status="error">. An <Issue status="warning"> means the
    // message was ACCEPTED with notes — that must not be reported as a failure.
    const errored = /<Errors[\s>]|<Error[\s>]|status="error"/i.test(body);
    const warned = /status="warning"/i.test(body);
    const ok = res.ok && !errored;
    const detail =
      `HTTP ${res.status}` +
      (ok && warned ? " (accepted with warnings)" : "") +
      (body ? ` — ${body.slice(0, 400)}` : "");
    return { kind, ok, detail };
  } catch (e) {
    return { kind, ok: false, detail: e instanceof Error ? e.message : "request failed" };
  }
}

/** The Google program a property pushes to. */
export type GoogleProgram = "hotels" | "vacation_rentals";

/** True + envelope when this property is configured and ready to push; otherwise
 *  a single failed result explaining why (so callers can short-circuit). The
 *  partner account is chosen by the property's Google program: hotels use the
 *  Hotel Center key, vacation rentals the VR key. `program` is returned so the
 *  sync functions can shape VR-specific messages (single unit, binary inventory). */
async function envelopeFor(
  pid: string,
  kind: string,
): Promise<
  | { ok: true; env: (k: string) => AriEnvelope; settings: SiteSettings; program: GoogleProgram }
  | { ok: false; result: AriPushResult }
> {
  const { googleAriPartnerKey, googleVrPartnerKey } = getConfig();
  const settings = await getSettings(pid);
  if (!settings.googleAriPush) {
    return { ok: false, result: { kind, ok: false, detail: "Google ARI push is disabled for this property." } };
  }
  const program: GoogleProgram = settings.googleProgram === "vacation_rentals" ? "vacation_rentals" : "hotels";
  const partnerKey = program === "vacation_rentals" ? googleVrPartnerKey : googleAriPartnerKey;
  if (!partnerKey) {
    const which = program === "vacation_rentals" ? "GOOGLE_VR_PARTNER_KEY" : "GOOGLE_ARI_PARTNER_KEY";
    return { ok: false, result: { kind, ok: false, detail: `${which} is not configured.` } };
  }
  const readiness = await checkGoogleReadiness(pid);
  if (!readiness.ready) {
    const missing = readiness.missingRequired.map((m) => m.label).join(", ");
    return { ok: false, result: { kind, ok: false, detail: `Property not ready — missing: ${missing}` } };
  }
  // Don't push to a property Google explicitly hasn't matched — wasted messages.
  // Fail-open: only block on a confident NOT_MATCHED; unknown/overlap/error/no
  // creds all fall through and push, so the status check can never stall ARI.
  // Cached for an hour per property (gateMatchStatus): a delivery is not the
  // moment to ask Google a question whose answer changes over days.
  const status = await gateMatchStatus(pid).catch(() => null);
  if (status && status.state === "not_matched") {
    const why = status.reasons.length ? ` (${status.reasons.join("; ")})` : "";
    return { ok: false, result: { kind, ok: false, detail: `Google hasn't matched this property yet${why}. It'll push once matched.` } };
  }
  const partner = partnerKey;
  return {
    ok: true,
    settings,
    program,
    env: (k: string) => ({ partner, hotelId: pid, id: messageId(k), timestamp: nowTimestamp() }),
  };
}

/** Property Data (Transaction): rooms + rate plans + their mapping. */
export async function syncPropertyData(pid: string): Promise<AriPushResult> {
  const gate = await envelopeFor(pid, "property_data");
  if (!gate.ok) return gate.result;

  const [allRooms, rates] = await Promise.all([getRooms(pid), getRates(pid)]);
  const settings = gate.settings; // envelopeFor already loaded them
  // Google Vacation Rentals: each listing is exactly one room of one room type.
  // A VR property is single-unit, so it has one room — take the first defensively.
  const rooms = gate.program === "vacation_rentals" ? allRooms.slice(0, 1) : allRooms;
  const active = rates.filter((r) => r.active);
  const propRooms: PropertyRoom[] = rooms.map((room) => ({
    id: room.id,
    title: room.title,
    description: room.description,
    maxAdults: room.maxAdults,
    maxGuests: room.maxGuests,
    packageIds: active.filter((r) => r.prices[room.id] !== undefined).map((r) => r.id),
  }));
  const propRates: PropertyRate[] = active
    .map((r) => ({
      id: r.id,
      title: r.title,
      roomIds: rooms.filter((room) => r.prices[room.id] !== undefined).map((room) => room.id),
    }))
    .filter((r) => r.roomIds.length > 0);

  const xml = buildPropertyDataXml(gate.env("property_data"), propRooms, propRates, {
    checkin: settings.checkinTime,
    checkout: settings.checkoutTime,
  });
  return postToGoogleAri("property_data", ARI_PATHS.propertyData, xml);
}

/** Rates + availability/restrictions + inventory counts. These three are pushed
 *  together (one inventory read) since they describe the same product grid. */
export async function syncAri(pid: string, scope?: InventoryScope): Promise<AriPushResult[]> {
  const gate = await envelopeFor(pid, "ari");
  if (!gate.ok) return [gate.result];
  const window = ariWindow(gate.settings.googleAriWindowDays ?? 365);
  const { rates, avail, inventory } = await collectAri(pid, window, scope);
  // Google Vacation Rentals expects a binary count per unit: 1 if the unit is
  // free on a date, 0 if it's booked — not a physical room count.
  const invCounts =
    gate.program === "vacation_rentals"
      ? inventory.map((e) => ({ ...e, count: e.count > 0 ? 1 : 0 }))
      : inventory;
  const out: AriPushResult[] = [];
  // Deliver closures first, but publish prices before any reopening. Failed
  // prices must not reopen a product at the last rate Google happened to hold.
  // Sparse changes omit empty message types (Google rejects empty OTA XML).
  const closes = avail.filter((entry) => entry.stopSell);
  const opens = avail.filter((entry) => !entry.stopSell);
  const zeroCounts = invCounts.filter((entry) => entry.count <= 0);
  const positiveCounts = invCounts.filter((entry) => entry.count > 0);
  if (closes.length) out.push(await postToGoogleAri("avail", ARI_PATHS.avail, buildAvailXml(gate.env("avail"), closes)));
  if (zeroCounts.length) out.push(await postToGoogleAri("inventory", ARI_PATHS.inventory, buildInvCountXml(gate.env("inventory"), zeroCounts)));
  const priceResult = rates.length ? await postToGoogleAri("rate", ARI_PATHS.rate, buildRateAmountXml(gate.env("rate"), rates)) : undefined;
  if (priceResult) out.push(priceResult);
  if (!priceResult || priceResult.ok) {
    if (opens.length) out.push(await postToGoogleAri("avail", ARI_PATHS.avail, buildAvailXml(gate.env("avail"), opens)));
    if (positiveCounts.length) out.push(await postToGoogleAri("inventory", ARI_PATHS.inventory, buildInvCountXml(gate.env("inventory"), positiveCounts)));
  }
  if (!out.length) out.push({ kind: "ari", ok: true, detail: "No affected products in the configured ARI window." });
  return out;
}

/** TaxFeeInfo: VAT + fees + city tax so Google composes the all-in price. */
export async function syncTaxes(pid: string): Promise<AriPushResult> {
  const gate = await envelopeFor(pid, "taxes");
  if (!gate.ok) return gate.result;
  // Cleaning is a per-room fee; googleTaxLines scopes each to its room type
  // (<RoomTypes>), so rooms with different cleaning fees are all represented.
  const rooms = await getRooms(pid);
  const { taxes, fees } = googleTaxLines(
    gate.settings,
    rooms.map((r) => ({ id: r.id, cleaningFee: r.cleaningFee })),
  );
  // Nothing to convey — don't POST an empty TaxFeeInfo (Google rejects a message
  // with no Tax/Fee element). VAT rides in the rate, so a property with no fees,
  // city tax or cleaning has nothing to send here.
  if (taxes.length === 0 && fees.length === 0) {
    return { kind: "taxes", ok: true, detail: "No taxes or fees to push." };
  }
  const xml = buildTaxesXml(gate.env("taxes"), taxes, fees);
  return postToGoogleAri("taxes", ARI_PATHS.taxes, xml);
}

/** Promotions: every auto-offer as a non-combinable Google promotion. */
export async function syncPromotions(pid: string): Promise<AriPushResult> {
  const gate = await envelopeFor(pid, "promotions");
  if (!gate.ok) return gate.result;
  const promos = await googlePromotions(pid);
  // No auto-offers → don't POST an empty <Promotions> (Google rejects it with
  // "Missing required element Promotion", code 8074).
  if (promos.length === 0) {
    return { kind: "promotions", ok: true, detail: "No promotions to push." };
  }
  const xml = buildPromotionsXml(gate.env("promotions"), promos);
  return postToGoogleAri("promotions", ARI_PATHS.promotions, xml);
}

/** The push groups the admin can trigger. "ari" fans out to rate/avail/inventory. */
export type SyncKind = "property_data" | "ari" | "taxes" | "promotions";
export const ALL_SYNC_KINDS: SyncKind[] = ["property_data", "ari", "taxes", "promotions"];

/** Run the given syncs, record the combined outcome on the property, and return
 *  the per-message results. */
export async function runAndRecord(pid: string, kinds: SyncKind[]): Promise<AriPushResult[]> {
  return submitGoogleAriWork({ pid, kinds }, true);
}

/** Delivery primitive: only GoogleAriQueue calls this, so manual, change-driven
 * and reconciliation pushes share one per-property order. */
export async function performGoogleAriSync(pid: string, kinds: SyncKind[], scope?: InventoryScope): Promise<AriPushResult[]> {
  const results: AriPushResult[] = [];
  for (const kind of kinds) {
    if (kind === "property_data") results.push(await syncPropertyData(pid));
    else if (kind === "ari") results.push(...(await syncAri(pid, scope)));
    else if (kind === "taxes") results.push(await syncTaxes(pid));
    else if (kind === "promotions") results.push(await syncPromotions(pid));
  }
  await recordGoogleAriSync(pid, { at: nowTimestamp(), results });
  return results;
}

/** Persist a data-change push without waiting for Google's network delivery.
 * Disabled properties need no queued work.
 *
 * Never throws: ~40 admin and /v1/manage save actions call this AFTER their
 * KV write, and before the queue existed a Google problem could not fail a
 * save that had already persisted. Returns false when admission failed so the
 * webhook keeps its repair marker (and the minute cron retries); every other
 * caller has the monthly reconciliation as its backstop. */
export async function queueGoogleAriPush(pid: string, kinds: SyncKind[], scope?: InventoryScope): Promise<boolean> {
  try {
    if (!(await getSettings(pid)).googleAriPush) return true;
    await submitGoogleAriWork({ pid, kinds, scope });
    return true;
  } catch (error) {
    console.log(`[google-ari] enqueue failed for ${pid}: ${error instanceof Error ? error.message : error}`);
    return false;
  }
}

/** Persist a full resync WITHOUT the enabled check. For the OFF→ON toggle
 *  transition: the flag was written in this same request, and re-reading it is
 *  a KV read-after-write that can return the stale "off" value — which made the
 *  re-push silently no-op. The caller just decided the flag's value; trust it. */
export async function queueGoogleAriResync(pid: string, kinds: SyncKind[]): Promise<void> {
  await submitGoogleAriWork({ pid, kinds, transition: "enable" });
}

/** Block the property on Google: zero inventory for every room plus stop-sell
 *  Close for every room × rate over the full 500-day horizon Google accepts,
 *  then an empty property-data overlay. A PropertyDataSet is "all data about
 *  the property" and overwrites what Google stored, so the empty overlay wipes
 *  every room and rate-plan definition — re-enabling later starts from a clean
 *  account, exactly like a brand-new connection (the ON path re-pushes
 *  ALL_SYNC_KINDS). Deliberately bypasses envelopeFor's gates: the push flag is
 *  already off by the time this runs, and readiness/match regressions must
 *  never stop a block — if Google never matched the property the messages are
 *  harmless no-ops. Only the partner key is a hard requirement. */
export async function blockOnGoogle(pid: string): Promise<AriPushResult[]> {
  const { googleAriPartnerKey, googleVrPartnerKey } = getConfig();
  const settings = await getSettings(pid);
  const program: GoogleProgram = settings.googleProgram === "vacation_rentals" ? "vacation_rentals" : "hotels";
  const partner = program === "vacation_rentals" ? googleVrPartnerKey : googleAriPartnerKey;
  const record = async (results: AriPushResult[]) => {
    await recordGoogleAriSync(pid, { at: nowTimestamp(), results });
    return results;
  };
  if (!partner) {
    const which = program === "vacation_rentals" ? "GOOGLE_VR_PARTNER_KEY" : "GOOGLE_ARI_PARTNER_KEY";
    return record([{ kind: "block", ok: false, detail: `${which} is not configured.` }]);
  }
  const env = (k: string): AriEnvelope => ({ partner, hotelId: pid, id: messageId(k), timestamp: nowTimestamp() });
  // Close the widest window Google accepts, NOT the configured push window —
  // earlier pushes may have covered more days than the current setting.
  const { from, to } = ariWindow(500);
  const [rooms, rates] = await Promise.all([getRooms(pid), getRates(pid)]);
  // Close every rate plan code we may ever have pushed under: rate messages use
  // the room's Channex rate id while property data uses our rate id, so cover
  // both (deduped). Inactive rates too — they may have been active and pushed.
  const avail: AvailEntry[] = rooms.flatMap((room) => {
    const rateIds = [...new Set(rates.flatMap((r) => [r.id, rateChannexId(r, room.id)]))];
    return rateIds.map((rateId) => ({
      roomId: room.id,
      rateId,
      start: from,
      end: to,
      stopSell: true,
      cta: false,
      ctd: false,
      minStay: 1,
      maxStay: 0,
    }));
  });
  const inv: InvEntry[] = rooms.map((room) => ({ roomId: room.id, start: from, end: to, count: 0 }));
  const out: AriPushResult[] = [];
  out.push(await postToGoogleAri("avail", ARI_PATHS.avail, buildAvailXml(env("avail"), avail)));
  out.push(await postToGoogleAri("inventory", ARI_PATHS.inventory, buildInvCountXml(env("inventory"), inv)));
  // Last, after the closes: an overlay with no rooms/rates erases the stored
  // definitions, so the closes above must still reference ids Google knows.
  out.push(
    await postToGoogleAri("property_data", ARI_PATHS.propertyData, buildPropertyDataXml(env("property_data"), [], [])),
  );
  return record(out);
}

/** Persist the OFF transition in the same actor as all inventory deliveries.
 * The caller waits for durable admission, not Google's network round-trip. */
export async function queueGoogleAriBlock(pid: string): Promise<void> {
  await submitGoogleAriWork({ pid, kinds: [], transition: "disable" });
}

/** First monthly alarm waits out the :00 minute-repair and image-cleanup tick. */
export const GOOGLE_ARI_RECONCILE_START_MS = 3 * 60_000;
/** One full-horizon read at a time. ~100 properties then span about 50 minutes. */
export const GOOGLE_ARI_RECONCILE_GAP_MS = 30_000;

/** Monthly cron: queue a full push for every ARI-enabled property, with alarms
 *  spread out so they do not read D1 together. Live change pushes do not use
 *  this delay. Each property is isolated so one enqueue failure doesn't stop
 *  the sweep. */
export async function scheduledGoogleAriSync(): Promise<void> {
  const enabled: string[] = [];
  for (const p of await getProperties()) {
    if ((await getSettings(p.id)).googleAriPush) enabled.push(p.id);
  }
  enabled.sort();
  for (let i = 0; i < enabled.length; i++) {
    const pid = enabled[i];
    const alarmDelayMs = GOOGLE_ARI_RECONCILE_START_MS + i * GOOGLE_ARI_RECONCILE_GAP_MS;
    try {
      await submitGoogleAriWork({ pid, kinds: ALL_SYNC_KINDS }, false, alarmDelayMs);
    } catch (e) {
      console.log(`[google-ari] scheduled sync failed for ${pid}: ${e instanceof Error ? e.message : e}`);
    }
  }
  if (enabled.length) {
    const span = GOOGLE_ARI_RECONCILE_START_MS + (enabled.length - 1) * GOOGLE_ARI_RECONCILE_GAP_MS;
    console.log(`[google-ari] monthly reconciliation queued ${enabled.length} properties over ${Math.round(span / 1000)}s`);
  }
}

/** Hourly cron: refresh the Google feed at each hotel's midnight when it sells
 *  Early Bird / Last Minute rates.
 *
 *  An advance-purchase window slides with the date — a Last Minute rate opens
 *  for a new arrival date, and an Early Bird one closes for another, at the
 *  stroke of the hotel's local midnight, with no edit to trigger a push. The
 *  monthly full sync would catch it eventually; this makes it land within the
 *  hour. Stateless: every property sees exactly one tick per day during its
 *  local hour 0 (offsets of 30/45 minutes included), so there is nothing to
 *  store and a missed tick falls back to the monthly sweep. */
export async function scheduledGoogleAriWindowSync(now: Date = new Date()): Promise<void> {
  const properties = await getProperties();
  for (const p of properties) {
    try {
      const settings = await getSettings(p.id);
      if (!settings.googleAriPush) continue;
      if (Math.floor(localNowParts(settings.timezone || "UTC", now).minutes / 60) !== 0) continue;
      if (!hasAdvanceWindow(await getRates(p.id))) continue;
      await submitGoogleAriWork({ pid: p.id, kinds: ["ari"] });
    } catch (e) {
      console.log(`[google-ari] window sync failed for ${p.id}: ${e instanceof Error ? e.message : e}`);
    }
  }
}
