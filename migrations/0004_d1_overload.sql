-- Retention and the review sweep were full-table work on the six-hour cron.
-- These indexes match the predicates those jobs actually use.
--
-- Table definitions match the runtime schemaOnce latches so this file also
-- applies on an empty local database. CREATE TABLE / CREATE INDEX are
-- idempotent. The booking ALTER and backfill are not: run this file BEFORE
-- the deploy that writes the new columns. If `status` already exists, the
-- ALTER fails and wrangler stops the file there — the runtime latch has
-- already added the columns, and the review cron backfills in batches.

CREATE TABLE IF NOT EXISTS availability (
  hotel_code TEXT NOT NULL, room_type_id TEXT NOT NULL,
  date TEXT NOT NULL, avail INTEGER NOT NULL,
  PRIMARY KEY (hotel_code, room_type_id, date)
);
CREATE TABLE IF NOT EXISTS rate (
  hotel_code TEXT NOT NULL, room_type_id TEXT NOT NULL, rate_plan_id TEXT NOT NULL,
  date TEXT NOT NULL, occupancy INTEGER NOT NULL DEFAULT 0,
  price_minor INTEGER NOT NULL, currency TEXT NOT NULL, fraction_size INTEGER NOT NULL DEFAULT 2,
  PRIMARY KEY (hotel_code, room_type_id, rate_plan_id, date, occupancy)
);
CREATE TABLE IF NOT EXISTS restriction (
  hotel_code TEXT NOT NULL, room_type_id TEXT NOT NULL, rate_plan_id TEXT NOT NULL,
  date TEXT NOT NULL,
  stop_sell INTEGER NOT NULL DEFAULT 0, closed_to_arrival INTEGER NOT NULL DEFAULT 0,
  closed_to_departure INTEGER NOT NULL DEFAULT 0, min_stay_arrival INTEGER NOT NULL DEFAULT 0,
  min_stay_through INTEGER NOT NULL DEFAULT 0, max_stay INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (hotel_code, room_type_id, rate_plan_id, date)
);
CREATE TABLE IF NOT EXISTS ari_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  hotel_code TEXT NOT NULL, ts INTEGER NOT NULL,
  source TEXT NOT NULL, actor TEXT NOT NULL,
  kind TEXT NOT NULL, room_type_id TEXT NOT NULL, rate_plan_id TEXT,
  date TEXT NOT NULL, field TEXT NOT NULL,
  old_value TEXT, new_value TEXT
);
CREATE TABLE IF NOT EXISTS funnel_event (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  property_id TEXT NOT NULL, ts INTEGER NOT NULL, visit_key TEXT NOT NULL,
  step TEXT NOT NULL, step_rank INTEGER NOT NULL, source TEXT NOT NULL,
  checkin TEXT, nights INTEGER, adults INTEGER, children INTEGER, rooms INTEGER,
  room_id TEXT, value REAL, currency TEXT, country TEXT, lang TEXT, device TEXT
);
CREATE TABLE IF NOT EXISTS search_event (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  property_id TEXT NOT NULL, ts INTEGER NOT NULL,
  checkin TEXT NOT NULL, checkout TEXT NOT NULL, nights INTEGER NOT NULL,
  lead_days INTEGER NOT NULL, adults INTEGER NOT NULL, children INTEGER NOT NULL,
  country TEXT, lang TEXT, has_availability INTEGER NOT NULL, results_count INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS collection_event (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  collection_slug TEXT NOT NULL, ts INTEGER NOT NULL, event_type TEXT NOT NULL,
  property_id TEXT, has_dates INTEGER NOT NULL, nights INTEGER, lead_days INTEGER,
  adults INTEGER, children INTEGER, available_count INTEGER, property_count INTEGER,
  country TEXT, lang TEXT
);

CREATE INDEX IF NOT EXISTS availability_by_date ON availability (date);
CREATE INDEX IF NOT EXISTS rate_by_date ON rate (date);
CREATE INDEX IF NOT EXISTS restriction_by_date ON restriction (date);
CREATE INDEX IF NOT EXISTS ari_log_ts ON ari_log (ts);

CREATE INDEX IF NOT EXISTS funnel_event_ts ON funnel_event (ts);
CREATE INDEX IF NOT EXISTS search_event_ts ON search_event (ts);
CREATE INDEX IF NOT EXISTS collection_event_ts ON collection_event (ts);

ALTER TABLE booking ADD COLUMN status TEXT;
ALTER TABLE booking ADD COLUMN checkout TEXT;

CREATE INDEX IF NOT EXISTS booking_review_due ON booking (lifecycle, status, checkout);
CREATE INDEX IF NOT EXISTS booking_status_missing ON booking (pid, id) WHERE status IS NULL;

-- No full-table UPDATE here. That statement is the overload this change
-- avoids. The review cron copies status/checkout out of json in batches of
-- 500 (at most 20 batches per tick) for rows that are still NULL.
