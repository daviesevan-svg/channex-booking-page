import { createRequestHandler } from "react-router";

import { scheduledGoogleAriSync, scheduledGoogleAriWindowSync } from "../app/lib/google-ari/push.server";
import { retryGoogleAriRepairs } from "../app/lib/google-ari/repair.server";
import { recoverStuckBookings } from "../app/lib/booking-finalize.server";
import { reconcileStripePendings } from "../app/lib/stripe-reconcile.server";
import { processImageCleanup } from "../app/lib/image-gc.server";
import { refreshMergedGoogleFeed } from "../app/lib/google-merged-feed.server";
import { refreshMergedVrFeed } from "../app/lib/google-merged-vr-feed.server";
import { scheduledReviewRequests } from "../app/lib/review-requests.server";
import { refreshAllMatchStatuses } from "../app/lib/google-ari/status.server";
import { refreshPendingGoogleAdsLinks } from "../app/lib/google-ari/account-link.server";
import { pruneAri } from "../app/lib/ari/admin.server";
import { pruneSearchEvents } from "../app/lib/search-analytics.server";
import { pruneFunnelEvents } from "../app/lib/funnel-analytics.server";
import { pruneCollectionEvents } from "../app/lib/collection-analytics.server";
import { pruneCheckoutIntents } from "../app/lib/checkout-idem.server";
import { runJobsInOrder } from "../app/lib/cron-sequence";
import { activateVerifiedDomains } from "../app/lib/custom-hostnames.server";
import { getConfig } from "../app/lib/config.server";
import { httpsRedirect, withHsts } from "../app/lib/https-redirect";
import { hasInternalParams, stripInternalParams } from "../app/lib/internal-params";
import { runWithIoTrace, withRequestDeadline } from "../app/lib/io-timeout";
import { runWithRequestCache } from "../app/lib/request-cache.server";

export { GoogleAriQueue } from "../app/lib/google-ari/queue.server";

const requestHandler = createRequestHandler(
  () => import("virtual:react-router/server-build"),
  import.meta.env.MODE,
);

/**
 * Send the CNAME target's own hostname to the canonical one.
 *
 * `customers.roompanda.com` exists for hotels to point a CNAME at. Because the
 * wildcard Worker route catches every hostname on the zone, visiting it directly
 * used to serve the full guest picker and the admin login — a working duplicate
 * of book.roompanda.com that search engines can index.
 *
 * Custom-hostname traffic is unaffected: a request for a hotel's domain keeps
 * that hostname all the way through (the Worker runs before origin resolution),
 * so it never appears here as the CNAME target.
 *
 * Never throws — this is on every request, and a malformed APP_URL must degrade
 * to "no redirect" rather than 500 the whole site.
 */
function canonicalRedirect(request: Request): Response | null {
  try {
    const { customHostnameTarget, appUrl } = getConfig();
    if (!customHostnameTarget) return null;
    const url = new URL(request.url);
    if (url.hostname.toLowerCase() !== customHostnameTarget.trim().toLowerCase()) return null;
    const to = new URL(url.pathname + url.search, appUrl);
    // Don't bounce to ourselves if APP_URL somehow names this same host.
    if (to.hostname.toLowerCase() === url.hostname.toLowerCase()) return null;
    return Response.redirect(to.toString(), 301);
  } catch {
    return null;
  }
}

/**
 * Redirect document requests that carry React Router's internal `_routes`
 * param to the same URL without it.
 *
 * `_routes` belongs only to single-fetch `.data` requests — it tells the server
 * to run a subset of the matched loaders. When a URL carrying it is opened as a
 * document (copied out of devtools, indexed by a crawler, forwarded by a guest),
 * the initial HTML renders fine because document requests ignore the param —
 * but the poisoned value sits in the address bar, so the first client-side
 * navigation that copies the current search params (the language switcher, the
 * date picker) sends a `.data` request filtered to a route that may not even
 * match the page. The server then returns a payload missing the layout/root
 * data and the client crashes into the error boundary.
 *
 * Real `.data` requests keep their `_routes` untouched, and non-GET requests
 * are left alone (redirecting a POST would drop its body).
 */
function internalParamRedirect(request: Request): Response | null {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const url = new URL(request.url);
  if (url.pathname.endsWith(".data")) return null;
  if (!hasInternalParams(url.searchParams)) return null;
  stripInternalParams(url.searchParams);
  return Response.redirect(url.toString(), 301);
}

export default {
  async fetch(request) {
    // One KV-read cache per request (see request-cache.server.ts) — every
    // loader that runs for this navigation shares it, so the auth/property
    // plumbing reads each key once instead of once per loader. Cron stays
    // outside the scope on purpose: its tasks are long-lived and concurrent,
    // and read-through is the safer default there.
    return runWithIoTrace(() => runWithRequestCache(async () => {
      const { appUrl } = getConfig();
      // Plain HTTP never reaches the app: redirect first, before anything that
      // could set a cookie or render a form (see https-redirect.ts).
      const response =
        httpsRedirect(request, appUrl) ??
        canonicalRedirect(request) ??
        internalParamRedirect(request) ??
        (await withRequestDeadline(request, requestHandler(request)));
      return withHsts(response, request, appUrl);
    }));
  },
  // Cron (see wrangler.jsonc `triggers.crons`):
  //   * * * * *     minute repair of Google queue admissions (at most 25)
  //                 + every 5th minute, Stripe reconcile (stripe-reconcile.server.ts)
  //                   and stuck booking recovery (booking-finalize.server.ts)
  //   */15 * * * *  image cleanup
  //   10 * * * *    hotel-midnight Early Bird / Last Minute Google refresh
  //   0 */6 * * *   maintenance, one job at a time (not Google's full sync)
  //   0 5 1 * *     monthly Google full reconciliation, alarms staggered
  // Live inventory pushes and the minute repair cron are not on those schedules.
  async scheduled(controller, _env, ctx) {
    if (controller.cron === "* * * * *") {
      ctx.waitUntil(retryGoogleAriRepairs().catch((e) => console.error("[cron] Google ARI repair failed", e)));
      // Every fifth minute: finish Stripe bookings that were paid but that no
      // return or webhook finalized. Shares this trigger (five crons is the limit).
      if (new Date(controller.scheduledTime).getUTCMinutes() % 5 === 0) {
        ctx.waitUntil(reconcileStripePendings().catch((e) => console.error("[cron] Stripe reconcile failed", e)));
        // And bookings whose Worker died before it recorded the outcome.
        ctx.waitUntil(recoverStuckBookings().catch((e) => console.error("[cron] stuck booking recovery failed", e)));
      }
      return;
    }
    // Hotel-midnight refresh of Google for Early Bird / Last Minute rates.
    if (controller.cron === "10 * * * *") {
      ctx.waitUntil(scheduledGoogleAriWindowSync().catch((e) => console.error("[cron] Google ARI window sync failed", e)));
      return;
    }
    if (controller.cron === "*/15 * * * *") {
      ctx.waitUntil(processImageCleanup().catch((e) => console.error("[cron] image cleanup failed", e)));
      return;
    }
    // 05:00 UTC on the 1st. Enqueue only — each property's full D1 read waits
    // on its own alarm, starting three minutes later and then every 30s.
    if (controller.cron === "0 5 1 * *") {
      ctx.waitUntil(scheduledGoogleAriSync().catch((e) => console.error("[cron] Google ARI monthly sync failed", e)));
      return;
    }
    if (controller.cron !== "0 */6 * * *") {
      console.log(`[cron] unhandled schedule ${controller.cron}`);
      return;
    }
    // D1-heavy work first. External calls last, so a cron time limit cuts
    // those rather than a prune. 15s between jobs clears the 10s overload window.
    ctx.waitUntil(runJobsInOrder([
      { name: "pruneCheckoutIntents", run: () => pruneCheckoutIntents() },
      { name: "pruneSearchEvents", run: () => pruneSearchEvents() },
      { name: "pruneFunnelEvents", run: () => pruneFunnelEvents() },
      { name: "pruneCollectionEvents", run: () => pruneCollectionEvents() },
      { name: "pruneAri", run: () => pruneAri() },
      { name: "scheduledReviewRequests", run: () => scheduledReviewRequests() },
      // Feed rebuilds self-throttle to about once a day and keep the previous
      // snapshot if the source can't be reached.
      { name: "refreshMergedGoogleFeed", run: () => refreshMergedGoogleFeed() },
      { name: "refreshMergedVrFeed", run: () => refreshMergedVrFeed() },
      { name: "refreshAllMatchStatuses", run: () => refreshAllMatchStatuses() },
      { name: "refreshPendingGoogleAdsLinks", run: () => refreshPendingGoogleAdsLinks() },
      { name: "activateVerifiedDomains", run: () => activateVerifiedDomains() },
    ]));
  },
} satisfies ExportedHandler<Env>;
