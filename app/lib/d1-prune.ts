// Bounded DELETEs for cron retention.
//
// One unbounded DELETE on availability, rate, restriction or ari_log holds D1's
// single thread long enough to trip "too many resources consumed within a 10
// second window", and every other query in that window — including a booking
// claim — fails. Same shape as pruneCheckoutIntents: a few indexed batches per
// tick, and the next cron continues where this one stopped.
import { d1Retry } from "./d1-retry";

export const PRUNE_BATCH_SIZE = 1000;
export const PRUNE_MAX_BATCHES = 5;

const TABLES = {
  availability: "availability",
  rate: "rate",
  restriction: "restriction",
  ari_log: "ari_log",
  funnel_event: "funnel_event",
  search_event: "search_event",
  collection_event: "collection_event",
} as const;

export type PruneTable = keyof typeof TABLES;

/** `column < bound` or `column > bound`, ordered so the date/ts index is a range. */
export function rangedDeleteSql(table: PruneTable, column: "date" | "ts", op: "<" | ">"): string {
  const name = TABLES[table];
  return `DELETE FROM ${name} WHERE ${column} ${op} ? AND rowid IN (
    SELECT rowid FROM ${name} WHERE ${column} ${op} ? ORDER BY ${column} LIMIT ?
  )`;
}

/**
 * Run `statement` until a batch deletes fewer than `batchSize` rows or
 * `maxBatches` is reached. `binds` are the predicate values, in order, for
 * BOTH copies of the predicate (the DELETE and the rowid subquery). The LIMIT
 * placeholder is appended here.
 *
 * A retry after a commit-then-throw deletes the next matching batch, which is
 * still only rows the predicate names.
 */
export async function deleteInBatches(
  database: D1Database,
  statement: string,
  binds: (string | number)[],
  batchSize = PRUNE_BATCH_SIZE,
  maxBatches = PRUNE_MAX_BATCHES,
): Promise<number> {
  let deleted = 0;
  for (let batch = 0; batch < maxBatches; batch++) {
    const result = await d1Retry(() => database.prepare(statement).bind(...binds, batchSize).run());
    const count = result.meta?.changes ?? 0;
    deleted += count;
    if (count < batchSize) break;
  }
  return deleted;
}
