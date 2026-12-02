import { beforeEach, describe, expect, it, vi } from "vitest";

import { makeTestD1 } from "./test-d1";

const { sqlite, d1 } = makeTestD1();
vi.mock("cloudflare:workers", () => ({ env: { DB: d1 }, waitUntil: () => {} }));

const day = (offset: number) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
};

beforeEach(() => {
  for (const table of ["availability", "rate", "restriction", "ari_log"]) {
    try {
      sqlite.exec(`DELETE FROM ${table}`);
    } catch {
      // Schema is created by the first prune, not by the harness.
    }
  }
});

describe("pruneAri", () => {
  it("drops dates outside the window in batches and keeps a current stay", async () => {
    const { ensureSchema } = await import("./ari/schema.server");
    const { pruneAri } = await import("./ari/admin.server");
    await ensureSchema();
    const insertAvail = sqlite.prepare(
      `INSERT INTO availability (hotel_code, room_type_id, date, avail) VALUES ('h', 'r', ?, 1)`,
    );
    insertAvail.run(day(-30));
    insertAvail.run(day(0));
    insertAvail.run(day(800));
    sqlite
      .prepare(
        `INSERT INTO ari_log (hotel_code, ts, source, actor, kind, room_type_id, date, field)
         VALUES ('h', ?, 'channex', 'Channex', 'availability', 'r', ?, 'avail')`,
      )
      .run(Date.now() - 40 * 86_400_000, day(-40));
    sqlite
      .prepare(
        `INSERT INTO ari_log (hotel_code, ts, source, actor, kind, room_type_id, date, field)
         VALUES ('h', ?, 'channex', 'Channex', 'availability', 'r', ?, 'avail')`,
      )
      .run(Date.now(), day(0));

    const deleted = await pruneAri();

    expect(deleted.availability).toBe(2);
    expect(deleted.log).toBe(1);
    const left = sqlite.prepare(`SELECT date FROM availability ORDER BY date`).all() as { date: string }[];
    expect(left.map((r) => r.date)).toEqual([day(0)]);
    expect((sqlite.prepare(`SELECT COUNT(*) AS n FROM ari_log`).get() as { n: number }).n).toBe(1);
  });

  it("stops after the batch cap so one tick cannot empty a large table", async () => {
    const { deleteInBatches, rangedDeleteSql } = await import("./d1-prune");
    sqlite.exec(
      `CREATE TABLE IF NOT EXISTS availability (
        hotel_code TEXT NOT NULL, room_type_id TEXT NOT NULL, date TEXT NOT NULL, avail INTEGER NOT NULL,
        PRIMARY KEY (hotel_code, room_type_id, date)
      )`,
    );
    const insert = sqlite.prepare(
      `INSERT INTO availability (hotel_code, room_type_id, date, avail) VALUES ('h', ?, '2000-01-01', 1)`,
    );
    for (let i = 0; i < 5; i++) insert.run(`room-${i}`);
    const removed = await deleteInBatches(d1, rangedDeleteSql("availability", "date", "<"), ["2020-01-01", "2020-01-01"], 2, 1);
    expect(removed).toBe(2);
    expect((sqlite.prepare(`SELECT COUNT(*) AS n FROM availability`).get() as { n: number }).n).toBe(3);
  });
});
