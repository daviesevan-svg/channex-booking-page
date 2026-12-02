// Open Channel ARI store. Channex pushes availability/rates/restrictions to
// POST /api/changes; we upsert them into D1 and read slices on demand at search
// time. See https://docs.channex.io/for-ota/open-channel-api.
//
// This module owns the D1 schema — the table DDL and the create-once latch —
// plus the row shapes shared across the ari/ modules. Everything that touches
// these tables must await the SAME ensureSchema below; a second latch would
// fire its own CREATE batch.
import { schemaOnce } from "../d1.server";

/** Idempotently create the ARI tables. Cheap to call per request; runs once per
 *  isolate. (Formal D1 migrations can replace this for production.) */
export const ensureSchema = schemaOnce((d) => [
  d.prepare(
    // Availability is per room-type (rate plans of a room share inventory).
    `CREATE TABLE IF NOT EXISTS availability (
      hotel_code TEXT NOT NULL, room_type_id TEXT NOT NULL,
      date TEXT NOT NULL, avail INTEGER NOT NULL,
      PRIMARY KEY (hotel_code, room_type_id, date)
    )`,
  ),
  d.prepare(
    `CREATE TABLE IF NOT EXISTS rate (
      hotel_code TEXT NOT NULL, room_type_id TEXT NOT NULL, rate_plan_id TEXT NOT NULL,
      date TEXT NOT NULL, occupancy INTEGER NOT NULL DEFAULT 0,
      price_minor INTEGER NOT NULL, currency TEXT NOT NULL, fraction_size INTEGER NOT NULL DEFAULT 2,
      PRIMARY KEY (hotel_code, room_type_id, rate_plan_id, date, occupancy)
    )`,
  ),
  d.prepare(
    `CREATE TABLE IF NOT EXISTS restriction (
      hotel_code TEXT NOT NULL, room_type_id TEXT NOT NULL, rate_plan_id TEXT NOT NULL,
      date TEXT NOT NULL,
      stop_sell INTEGER NOT NULL DEFAULT 0, closed_to_arrival INTEGER NOT NULL DEFAULT 0,
      closed_to_departure INTEGER NOT NULL DEFAULT 0, min_stay_arrival INTEGER NOT NULL DEFAULT 0,
      min_stay_through INTEGER NOT NULL DEFAULT 0, max_stay INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (hotel_code, room_type_id, rate_plan_id, date)
    )`,
  ),
  d.prepare(
    `CREATE TABLE IF NOT EXISTS catalog (
      hotel_code TEXT NOT NULL, room_type_id TEXT NOT NULL, room_title TEXT,
      rate_plan_id TEXT NOT NULL, rate_title TEXT, sell_mode TEXT, max_persons INTEGER,
      currency TEXT, read_only INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (hotel_code, room_type_id, rate_plan_id)
    )`,
  ),
  d.prepare(
    // Audit trail: one row per changed value (availability / price /
    // restriction), recording who changed it (a user email or "Channex") and
    // when. Only real changes are logged (see diffInventory in
    // write.server.ts). `ts` is epoch ms.
    `CREATE TABLE IF NOT EXISTS ari_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      hotel_code TEXT NOT NULL, ts INTEGER NOT NULL,
      source TEXT NOT NULL, actor TEXT NOT NULL,
      kind TEXT NOT NULL, room_type_id TEXT NOT NULL, rate_plan_id TEXT,
      date TEXT NOT NULL, field TEXT NOT NULL,
      old_value TEXT, new_value TEXT
    )`,
  ),
  d.prepare(
    `CREATE INDEX IF NOT EXISTS ari_log_search ON ari_log (hotel_code, date, room_type_id, rate_plan_id)`,
  ),
  d.prepare(`CREATE INDEX IF NOT EXISTS ari_log_recent ON ari_log (hotel_code, ts)`),
  // Every inventory read filters on (hotel_code, date) — see readInventory in
  // read.server.ts — but the three primary keys above put the room/rate ids
  // BETWEEN those two columns, so a date predicate can only use the hotel_code
  // prefix. One property's whole stored history (we hold ~2 years) then gets
  // scanned to answer a 8-date stay. These indexes match the predicate the
  // reader actually issues.
  //
  // They pay off most where it matters: on a 20-room / 3-rate / 730-day
  // fixture, a 7-night read went from ~1.59M SQLite VM steps to ~26k. A
  // full-horizon calendar read is unchanged — at that width the work is
  // fetching the rows, not finding them.
  d.prepare(`CREATE INDEX IF NOT EXISTS availability_hotel_date ON availability (hotel_code, date)`),
  d.prepare(`CREATE INDEX IF NOT EXISTS rate_hotel_date ON rate (hotel_code, date)`),
  d.prepare(`CREATE INDEX IF NOT EXISTS restriction_hotel_date ON restriction (hotel_code, date)`),
  // pruneAri deletes by date alone (`date < today` / `date > horizon`). The
  // hotel_code indexes above can't serve that, so the cron was scanning every
  // property's history in one statement.
  d.prepare(`CREATE INDEX IF NOT EXISTS availability_by_date ON availability (date)`),
  d.prepare(`CREATE INDEX IF NOT EXISTS rate_by_date ON rate (date)`),
  d.prepare(`CREATE INDEX IF NOT EXISTS restriction_by_date ON restriction (date)`),
  d.prepare(`CREATE INDEX IF NOT EXISTS ari_log_ts ON ari_log (ts)`),
  // Google ARI enqueue-repair marker (google-ari/repair.server.ts). It is
  // written in the SAME batch as the ARI upserts in applyChanges, so it must
  // be created by the same latch: this repo deploys on merge with no step
  // that could run migrations/*.sql, and a missing table here would fail
  // every Channex webhook batch, not just the Google push.
  d.prepare(
    `CREATE TABLE IF NOT EXISTS google_ari_repair (
      pid TEXT PRIMARY KEY,
      revision TEXT NOT NULL,
      next_attempt INTEGER NOT NULL DEFAULT 0
    )`,
  ),
  d.prepare(`CREATE INDEX IF NOT EXISTS google_ari_repair_due ON google_ari_repair (next_attempt, pid)`),
]);

export interface MappingRoomType {
  id: string;
  title: string;
  rate_plans: { id: string; title: string; sell_mode: string; max_persons: number; currency: string; read_only: boolean }[];
}

// ---- inventory grid (admin-editable ARI) ----
export interface RestrictionCell {
  stopSell: boolean;
  minStay: number;
  /** closed to arrival — can't start a stay on this date */
  cta: boolean;
  /** closed to departure — can't end a stay on this date */
  ctd: boolean;
  /** longest stay (nights) allowed for an arrival on this date; 0 = no cap */
  maxStay: number;
}

export interface InventoryData {
  /** key `${roomId}|${date}` → units available */
  availability: Record<string, number>;
  /** key `${roomId}|${rateId}|${date}` → price in major currency units */
  prices: Record<string, number>;
  /** key `${roomId}|${rateId}|${date}` → every stored price by occupancy.
   *  Occupancy ≥ 1 rows are Channex per-person pushes (price for that many
   *  adults); occupancy 0 is a manual edit. Only per-person rates read this —
   *  everything else uses the collapsed `prices` above. */
  pricesByOcc: Record<string, Record<number, number>>;
  /** key `${roomId}|${rateId}|${date}` → restriction flags */
  restrictions: Record<string, RestrictionCell>;
}
