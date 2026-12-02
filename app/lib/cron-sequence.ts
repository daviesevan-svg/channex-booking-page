/** Quiet time between six-hour maintenance jobs. Longer than D1's 10-second
 *  overload window, so one job's queries are finished before the next starts. */
export const SIX_HOUR_JOB_GAP_MS = 15_000;

export interface SequencedJob {
  name: string;
  run: () => Promise<unknown>;
}

/** Run jobs one after another. A failure is logged and does not skip the rest.
 *  The gap is after a job returns, not overlapping it. */
export async function runJobsInOrder(
  jobs: SequencedJob[],
  gapMs = SIX_HOUR_JOB_GAP_MS,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<void> {
  for (let i = 0; i < jobs.length; i++) {
    if (i > 0 && gapMs > 0) await sleep(gapMs);
    try {
      await jobs[i].run();
    } catch (e) {
      console.log(`[cron] ${jobs[i].name} failed: ${e instanceof Error ? e.message : e}`);
    }
  }
}
