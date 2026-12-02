import { addDays, format, parseISO } from "date-fns";
import type { ClickAttribution } from "./tracking";

import type { CancellationSnapshot } from "./policy.server";
import type { AppliedPromo } from "./promotions";
import type { ResolvedExtra } from "./extras";
import { getConfigKV } from "./config.server";
import { db, d1Retry, schemaOnce } from "./d1.server";
import { succeedOnce } from "./succeed-once.server";
import { BOOKING_TRACE_EVENTS, logBookingTrace, safeTraceError, traceErrorKind } from "./booking-trace";

/** Per-(room, night) availability units a stay occupies — for decrement on
 *  booking and restore on cancel. */
export function stayAvailabilityItems(
  rooms: { roomId: string }[],
  checkin: string,
  nights: number,
): { roomId: string; date: string; by: number }[] {
  const dates = Array.from({ length: Math.max(1, nights) }, (_, i) =>
    format(addDays(parseISO(checkin), i), "yyyy-MM-dd"),
  );
  const byRoom = new Map<string, number>();
  for (const r of rooms) byRoom.set(r.roomId, (byRoom.get(r.roomId) ?? 0) + 1);
  return [...byRoom].flatMap(([roomId, by]) => dates.map((date) => ({ roomId, date, by })));
}

export type BookingStatus = "confirmed" | "simulated" | "failed";
export type BookingLifecycle = "active" | "cancelled";

/** Payment outcome stored on a booking. `mode:"payment"` = a charge was
 *  taken (deposit/prepay); `mode:"setup"` = a guarantee card saved on file
 *  (Stripe only — Viva has no card-on-file mode). */
export interface PaymentInfo {
  /** "voucher" = the stay was prepaid by redeeming a package voucher. */
  provider: "stripe" | "viva" | "iyzico" | "2c2p" | "voucher";
  mode: "payment" | "setup";
  /** Stripe: the connected account id. Viva/iyzico/2C2P: the merchant id. */
  accountId: string;
  /** Stripe: the Checkout Session id. Viva: the payment order code. 2C2P: the
   *  invoice number (= our reference). */
  sessionId: string;
  /** Amount captured in major units (mode: payment). */
  amount?: number;
  currency?: string;
  paymentIntentId?: string;
  /** Viva transaction id (uuid) — what refunds are issued against. iyzico:
   *  the payment id. 2C2P: tranRef, for their support desk. */
  transactionId?: string;
  /** Guarantee card on file (mode: setup) — for charging a no-show later. */
  customerId?: string;
  paymentMethodId?: string;
  cardLast4?: string;
  cardBrand?: string;
  /** Set once the charge has been refunded (full or partial). `by` is the admin
   *  who issued it, or an "auto …" marker for automatic refunds. `manual`: the
   *  hotel refunded it in the gateway's own panel and confirmed it here (iyzico,
   *  2C2P); `id` is then the reference they gave, or "manual". */
  refund?: { id: string; amount: number; currency?: string; at: string; by?: string; manual?: boolean };
}

export interface BookingRoom {
  roomId: string;
  roomTitle: string;
  rateId: string;
  rateTitle: string;
  adults: number;
  children: number;
  total: number;
}

export interface BookingRecord {
  /** Internal record id (URL + storage key) — stable even if Channex returns no id. */
  id: string;
  /** Guest-facing reference shown on the confirmation page. */
  reference: string;
  /** Channex reservation id, when the booking was pushed live. */
  channexId?: string;
  status: BookingStatus;
  /** Failure reason from Channex, when status is "failed". */
  error?: string;
  /** The Open Channel payload, stored only while status is "failed" so an admin
   *  can retry the exact push. Cleared once the booking succeeds. */
  channexPayload?: unknown;
  /** Where the booking is in its life: active or cancelled. Defaults to active. */
  lifecycle?: BookingLifecycle;
  cancelledAt?: string;
  /** Who cancelled: an admin email for a manual cancel; unset = guest self-cancel. */
  cancelledBy?: string;
  /** Cancellation policy resolved at booking time (drives the guest cancel button). */
  cancellation?: CancellationSnapshot;
  /** Promo code applied at checkout, if any. `total` is the post-discount total. */
  promo?: AppliedPromo;
  /** Automatic offer baked into the room prices for this stay, if any. */
  offer?: AppliedPromo;
  /**
   * Value-added offers the stay qualified for — what was PROMISED, not what the
   * rules would say today.
   *
   * Its own field rather than part of `promo`/`offer`: there can be several and
   * they carry no money. Snapshotted at creation and never recomputed, so editing
   * or deleting the offer afterwards can't quietly rewrite what a guest was told
   * they'd get. Reception reads this at 6pm on arrival day.
   */
  valueAdds?: { name: string; inclusions: string[] }[];
  /** Taxes & fees breakdown snapshotted at booking time — the amounts charged on
   *  top of the room prices (fees, city tax, cleaning, on-top VAT) plus the VAT
   *  share already inside inclusive prices. Absent on legacy bookings. */
  pricing?: {
    charges: { label: string; amount: number; kind?: "fee" | "tax" }[];
    taxLines: { label: string; amount: number }[];
    taxIncluded: number;
  };
  /** True once the booking has decremented inventory (so cancel restores it once). */
  inventoryHeld?: boolean;
  /** Review-request emails sent so far (max 3; stops once a review exists). */
  reviewRequests?: { count: number; lastAt: string };
  /** Voucher involvement: a redeemed package (code + title) or a gift voucher
   *  applied at checkout (code + amount covered). */
  voucher?: { code: string; title?: string; amount?: number };
  /** Admin edits to guest details, oldest first — an audit trail, so the record
   *  as consented at checkout stays reconstructible (dispute defence). */
  edits?: {
    at: string;
    /** Admin email who made the edit. */
    by?: string;
    changes: { field: string; from: string; to: string }[];
  }[];
  createdAt: string;
  /** Guest's language at booking time — drives confirmation/cancellation email
   *  language. Absent on legacy bookings (falls back to the default). */
  lang?: string;
  currency: string;
  checkin: string;
  checkout: string;
  nights: number;
  total: number;
  guest: {
    firstName: string;
    lastName: string;
    email: string;
    phone: string;
    arrival?: string;
    requests?: string;
  };
  rooms: BookingRoom[];
  /** Stripe payment captured at checkout, or a guarantee card saved on file. */
  payment?: PaymentInfo;
  /** Extras ("Enhance your stay") purchased, priced at booking time. */
  extras?: ResolvedExtra[];
  /**
   * Where the booking came from: the click ID and campaign parameters on the
   * URL the guest first landed on, snapshotted at checkout.
   *
   * Only present when the guest allowed advertising — before that the click ID
   * is never written down (see lib/attribution.ts). Its job is the one thing
   * the live conversion tag cannot do: match a booking to its ad AFTER the
   * fact, for a hotel importing offline conversions or reconciling by hand.
   */
  attribution?: ClickAttribution;
  /** Consent captured at checkout — the defence for disputes/chargebacks. */
  consent?: {
    acceptedAt: string;
    ip?: string;
    userAgent?: string;
    /** The exact policy text shown to the guest when they agreed. */
    policyText: string[];
    /** Amount the guest acknowledged as due today. */
    dueNow?: number;
    /** Distinct acknowledgment ticked for non-refundable / charged-today rates. */
    nonRefundableAck?: boolean;
    /** Labels of the hotel's own policies the guest ticked (house rules and the
     *  like), worded as they were shown — the setting can be edited later. */
    acceptedPolicies?: string[];
    marketingOptIn: boolean;
  };
}

// Bookings live in D1 (atomic writes + immediate consistency), NOT a single KV
// key. The old KV list was read-modify-write, so concurrent finalizes (the
// Stripe return URL and the webhook) could double-write or lose a paid record.
// D1 lets us claim a reference atomically = finalize-once (see claimBooking).
const bookingsKey = (pid: string) => `bookings:${pid}`;

// One batch, not sequential .run() calls: the table previously went live
// before its UNIQUE booking_ref index existed, and a failure between the two
// left that window open for a concurrent isolate to insert a duplicate
// reference — the exact thing the finalize-once latch relies on being
// impossible (see claimBooking).
const ensureBookingSchema = schemaOnce((d) => [
  d.prepare(
    `CREATE TABLE IF NOT EXISTS booking (
        pid TEXT NOT NULL, id TEXT NOT NULL, reference TEXT NOT NULL,
        email TEXT NOT NULL, created_at TEXT NOT NULL,
        lifecycle TEXT NOT NULL DEFAULT 'active', json TEXT NOT NULL,
        status TEXT, checkout TEXT,
        PRIMARY KEY (pid, id)
      )`,
  ),
  d.prepare(`CREATE UNIQUE INDEX IF NOT EXISTS booking_ref ON booking(pid, reference)`),
  d.prepare(`CREATE INDEX IF NOT EXISTS booking_email ON booking(pid, email)`),
  // getBookingsPage orders by created_at; without this the page is a sort of
  // the property's whole history on every admin/API listing.
  d.prepare(`CREATE INDEX IF NOT EXISTS booking_created_at ON booking(pid, created_at)`),
]);

// status and checkout are real columns, copied from json on every write, so the
// review sweep can use an index instead of json_extract over the whole table.
// They are NOT in the schemaOnce batch: ALTER has no IF NOT EXISTS, and a throw
// inside that batch would roll back the booking_ref unique index with it.
// A fresh database already has the columns from CREATE TABLE above; an existing
// one gets them here. "duplicate column" is the second isolate, not a failure.
const ensureBookingColumns = succeedOnce(async () => {
  await ensureBookingSchema();
  for (const column of ["status", "checkout"]) {
    try {
      await db().prepare(`ALTER TABLE booking ADD COLUMN ${column} TEXT`).run();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/duplicate column/i.test(message)) throw error;
    }
  }
  await db().prepare(`CREATE INDEX IF NOT EXISTS booking_review_due ON booking (lifecycle, status, checkout)`).run();
  // Backfill looks up rows whose columns were never filled. Once they are, this
  // index is empty and the lookup stops scanning the table.
  await db()
    .prepare(`CREATE INDEX IF NOT EXISTS booking_status_missing ON booking (pid, id) WHERE status IS NULL`)
    .run();
});

export const BOOKING_BACKFILL_BATCH = 500;
export const BOOKING_BACKFILL_MAX_BATCHES = 20;

/** Copy status and checkout out of json for rows written before those columns
 *  existed. Bounded so a cron tick cannot rewrite the whole table at once.
 *  Returns how many rows were filled. */
export async function backfillBookingColumns(maxBatches = BOOKING_BACKFILL_MAX_BATCHES): Promise<number> {
  await ensureBookingColumns();
  let updated = 0;
  for (let batch = 0; batch < maxBatches; batch++) {
    const result = await d1Retry(() =>
      db()
        .prepare(
          `UPDATE booking SET
             status = json_extract(json, '$.status'),
             checkout = json_extract(json, '$.checkout')
           WHERE rowid IN (SELECT rowid FROM booking WHERE status IS NULL LIMIT ?)`,
        )
        .bind(BOOKING_BACKFILL_BATCH)
        .run(),
    );
    const count = result.meta?.changes ?? 0;
    updated += count;
    if (count < BOOKING_BACKFILL_BATCH) break;
  }
  return updated;
}

type Row = { json: string };
const parseRows = (rows: Row[]): BookingRecord[] =>
  rows.map((r) => JSON.parse(r.json) as BookingRecord);

/** The indexed columns extracted from a record (the full record is stored as JSON). */
function rowValues(pid: string, r: BookingRecord): [string, string, string, string, string, string, string, string, string] {
  return [pid, r.id, r.reference, norm(r.guest.email), r.createdAt, r.lifecycle ?? "active", r.status, r.checkout, JSON.stringify(r)];
}

// Crockford base32 (no I/L/O/U) — unambiguous when read aloud or typed.
const REF_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A high-entropy booking reference. This doubles as the guest's "manage my
 *  booking" credential, so it must be unguessable — never derive it from the
 *  clock or a constant. 8 chars of base32 ≈ 40 bits. (256 % 32 === 0, so the
 *  modulo below is unbiased.) */
export function generateReference(len = 8): string {
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  let out = "";
  for (const b of bytes) out += REF_ALPHABET[b % 32];
  return out;
}

const norm = (s: string) => s.trim().toLowerCase();

// One-time backfill of any legacy KV bookings into D1, per property per isolate.
const migrated = new Set<string>();
async function migrateFromKv(pid: string): Promise<void> {
  if (migrated.has(pid)) return;
  migrated.add(pid);
  const kv = getConfigKV();
  if (!kv) return;
  const raw = await kv.get(bookingsKey(pid));
  if (!raw) return;
  try {
    const arr = JSON.parse(raw) as BookingRecord[];
    if (Array.isArray(arr) && arr.length) {
      const stmt = db().prepare(
        `INSERT INTO booking (pid,id,reference,email,created_at,lifecycle,status,checkout,json)
         VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
      );
      const binds = arr.map((r) => stmt.bind(...rowValues(pid, r)));
      for (let i = 0; i < binds.length; i += 100) await db().batch(binds.slice(i, i + 100));
    }
    await kv.delete(bookingsKey(pid)); // migrated — D1 is now authoritative
  } catch {
    migrated.delete(pid); // let a later call retry
  }
}

/** Schema + legacy migration guard run before every op. */
async function ready(pid: string): Promise<void> {
  await ensureBookingSchema();
  await ensureBookingColumns();
  await migrateFromKv(pid);
}

export async function getBookings(pid: string): Promise<BookingRecord[]> {
  await ready(pid);
  const { results } = await db()
    .prepare(`SELECT json FROM booking WHERE pid=? ORDER BY created_at DESC, rowid DESC`)
    .bind(pid)
    .all<Row>();
  return parseRows(results ?? []);
}

export interface BookingPageOptions {
  limit: number;
  offset: number;
  status?: BookingStatus;
  lifecycle?: BookingLifecycle;
  checkinFrom?: string;
  checkinTo?: string;
  createdFrom?: string;
  createdTo?: string;
  /** The management API historically returned older inserts first on equal
   *  timestamps; other booking lists return newer inserts first. */
  oldestFirstAtSameTime?: boolean;
}

/** Decode only the requested page. Both queries run in one D1 batch so the
 *  count and page observe the same state if another booking arrives. Filters
 *  without dedicated columns remain SQLite JSON predicates, avoiding transfer
 *  and JS decoding of the entire property's history. */
export async function getBookingsPage(
  pid: string,
  options: BookingPageOptions,
): Promise<{ bookings: BookingRecord[]; total: number }> {
  if (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 200 ||
      !Number.isSafeInteger(options.offset) || options.offset < 0) {
    throw new RangeError("Booking page requires an integer limit (1–200) and non-negative safe offset.");
  }
  await ready(pid);
  const clauses = ["pid=?"];
  const values: (string | number)[] = [pid];
  const filter = (sql: string, value: string | undefined) => {
    if (value != null) { clauses.push(sql); values.push(value); }
  };
  filter("json_extract(json, '$.status')=?", options.status);
  filter("lifecycle=?", options.lifecycle);
  filter("json_extract(json, '$.checkin')>=?", options.checkinFrom);
  filter("json_extract(json, '$.checkin')<=?", options.checkinTo);
  filter("created_at>=?", options.createdFrom);
  // The upper bound includes every ISO timestamp on the requested day, as
  // well as legacy records that store only the date. It stays an index range.
  filter("created_at<?", options.createdTo == null ? undefined : `${options.createdTo}\uffff`);
  const where = clauses.join(" AND ");
  const tieOrder = options.oldestFirstAtSameTime ? "ASC" : "DESC";
  const d = db();
  const [page, count] = await d.batch([
    d.prepare(`SELECT json FROM booking WHERE ${where} ORDER BY created_at DESC, rowid ${tieOrder} LIMIT ? OFFSET ?`)
      .bind(...values, options.limit, options.offset),
    d.prepare(`SELECT COUNT(*) AS total FROM booking WHERE ${where}`).bind(...values),
  ]);
  return {
    bookings: parseRows((page.results ?? []) as Row[]),
    total: Number((count.results?.[0] as { total: number } | undefined)?.total ?? 0),
  };
}

export async function getBooking(pid: string, id: string): Promise<BookingRecord | undefined> {
  await ready(pid);
  const row = await db().prepare(`SELECT json FROM booking WHERE pid=? AND id=?`).bind(pid, id).first<Row>();
  return row ? (JSON.parse(row.json) as BookingRecord) : undefined;
}

/** By the guest-facing reference. The API exposes this alongside id lookup
 *  because `POST /v1/bookings` hands back a REFERENCE, so it's what a caller —
 *  or an AI agent checking whether the guest has paid yet — actually holds. */
export async function getBookingByReference(pid: string, reference: string): Promise<BookingRecord | undefined> {
  await ready(pid);
  const row = await db()
    .prepare(`SELECT json FROM booking WHERE pid=? AND reference=?`)
    .bind(pid, reference.trim().toUpperCase())
    .first<Row>();
  return row ? (JSON.parse(row.json) as BookingRecord) : undefined;
}

/** All bookings made with a given email (newest first). */
export async function getBookingsByEmail(pid: string, email: string): Promise<BookingRecord[]> {
  await ready(pid);
  const { results } = await db()
    .prepare(`SELECT json FROM booking WHERE pid=? AND email=? ORDER BY created_at DESC, rowid DESC`)
    .bind(pid, norm(email))
    .all<Row>();
  return parseRows(results ?? []);
}

/** Airline-style lookup: a booking matching both reference and email. */
export async function findBookingByRefAndEmail(
  pid: string,
  reference: string,
  email: string,
): Promise<BookingRecord | undefined> {
  await ready(pid);
  // References are uppercase base32; match case-insensitively via the stored form.
  const row = await db()
    .prepare(`SELECT json FROM booking WHERE pid=? AND reference=? AND email=?`)
    .bind(pid, reference.trim().toUpperCase(), norm(email))
    .first<Row>();
  return row ? (JSON.parse(row.json) as BookingRecord) : undefined;
}

/** Atomically claim a booking's reference. INSERTs the record iff no booking with
 *  that reference exists yet, returning whether we won. This is the finalize-once
 *  latch: only the winner runs the side effects (Channex push, inventory, email),
 *  so the Stripe return URL and webhook can both call finalize safely. */
export async function claimBooking(
  pid: string,
  record: BookingRecord,
): Promise<{ won: true } | { won: false; existing: BookingRecord | undefined }> {
  const started = Date.now();
  const trace = (outcome: "claimed" | "duplicate" | "error", error?: unknown) => {
    const message = error == null ? undefined : safeTraceError(error);
    logBookingTrace({
      event: BOOKING_TRACE_EVENTS.claim,
      reference: record.reference,
      pid,
      outcome,
      error: message,
      error_kind: error == null ? undefined : traceErrorKind(error, message),
      duration_ms: Date.now() - started,
    });
  };
  try {
    await d1Retry(() => ready(pid));
    // INSERT OR IGNORE. `won` is ONLY meta.changes === 1 on the attempt that
    // returned. A retry after a commit-then-throw sees the conflict and loses,
    // so a second caller (or this same call, retried) does not send a second
    // email or push a second Channex booking. An overload that rejects the
    // statement before commit is retried and can still win. The trace runs
    // once, after retries are exhausted or the claim settles.
    const res = await d1Retry(() =>
      db()
        .prepare(
          `INSERT INTO booking (pid,id,reference,email,created_at,lifecycle,status,checkout,json)
           VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
        )
        .bind(...rowValues(pid, record))
        .run(),
    );
    if (res.meta?.changes === 1) {
      trace("claimed");
      return { won: true };
    }
    const existing = await d1Retry(() =>
      db().prepare(`SELECT json FROM booking WHERE pid=? AND reference=?`).bind(pid, record.reference).first<Row>(),
    );
    trace("duplicate");
    return { won: false, existing: existing ? (JSON.parse(existing.json) as BookingRecord) : undefined };
  } catch (e) {
    trace("error", e);
    throw e;
  }
}

/** Patch a stored booking by id. Returns the updated record, or undefined. */
export async function updateBooking(
  pid: string,
  id: string,
  patch: Partial<BookingRecord>,
): Promise<BookingRecord | undefined> {
  await d1Retry(() => ready(pid));
  // The whole read-modify-write is retried. Patches are absolute values, so
  // applying one twice (the first UPDATE committed, then the response was
  // lost) writes the same row again. It does not increment anything.
  return d1Retry(async () => {
    const current = await getBooking(pid, id);
    if (!current) return undefined;
    const next = { ...current, ...patch };
    await db()
      .prepare(
        `UPDATE booking SET reference=?, email=?, created_at=?, lifecycle=?, status=?, checkout=?, json=? WHERE pid=? AND id=?`,
      )
      .bind(
        next.reference,
        norm(next.guest.email),
        next.createdAt,
        next.lifecycle ?? "active",
        next.status,
        next.checkout,
        JSON.stringify(next),
        pid,
        id,
      )
      .run();
    return next;
  });
}

/**
 * Moves an ACTIVE booking to `cancelled`, atomically. Returns the cancelled
 * record for the ONE caller whose write landed, undefined for everyone else —
 * including a second concurrent cancel of the same booking.
 *
 * `updateBooking` is a plain read-then-write: two cancels arriving together
 * (a guest double-submit with auto-refund on, an operator double-click) both
 * read "active" and both go on to release inventory, cancel in Channex and
 * refund. The `lifecycle` COLUMN is the fence here — `WHERE lifecycle='active'`
 * lets exactly one UPDATE change a row — so callers key every side effect on
 * getting a record back.
 */
export async function cancelBookingIfActive(
  pid: string,
  id: string,
  patch: Omit<Partial<BookingRecord>, "lifecycle">,
): Promise<BookingRecord | undefined> {
  await ready(pid);
  const current = await getBooking(pid, id);
  if (!current || (current.lifecycle ?? "active") !== "active") return undefined;
  const next: BookingRecord = { ...current, ...patch, lifecycle: "cancelled" };
  const r = await db()
    .prepare(
      `UPDATE booking SET reference=?, email=?, created_at=?, lifecycle='cancelled', status=?, checkout=?, json=?
       WHERE pid=? AND id=? AND lifecycle='active'`,
    )
    .bind(
      next.reference,
      norm(next.guest.email),
      next.createdAt,
      next.status,
      next.checkout,
      JSON.stringify(next),
      pid,
      id,
    )
    .run();
  return r.meta.changes === 1 ? next : undefined;
}
