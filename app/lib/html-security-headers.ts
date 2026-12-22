// Security headers for HTML documents.
//
// Applied only from entry.server.tsx — React Router's document renderer — so
// JSON/API routes, /embed.js, PDFs, feeds, and /images/* never receive an HTML
// Content-Security-Policy they do not need. Images already set their own
// `CSP: sandbox` + nosniff in routes/image.tsx; this is the matching care for
// documents that was missing.
//
// Framing is path-scoped, not one blanket DENY:
//
//  * /admin*  — `frame-ancestors 'none'` (+ X-Frame-Options: DENY). Stops a
//    third-party page from clickjacking Connect, team invite, or any other
//    admin action on book.roompanda.com.
//  * /embed/* — `frame-ancestors *` and no X-Frame-Options. Hotels drop
//    embed.js on their own site, which iframes /embed/:id; the ancestor origin
//    is unknown. The admin widget preview can also be cross-origin (partner
//    guest host ≠ admin host).
//  * everything else (guest funnel, collections, Viva return) — `'self'`
//    (+ X-Frame-Options: SAMEORIGIN). Third parties cannot frame checkout.
//    Payments themselves are not framed: Stripe Checkout and Viva Smart
//    Checkout are top-level 302s after a same-origin form POST.
//
// ONE cross-origin framing relationship is allowed, both directions of it: a
// white-label partner's back office (admin.theirpms.com) framing that same
// partner's guest host (book.theirpms.com) for the design preview. Same-origin
// was a fair assumption until partner hosts existed; on a partner it is two
// hosts, so `frame-ancestors 'self'` on the page and `frame-src 'self'` on the
// admin screen would each block it on their own. The widened value is always
// the OTHER host of the SAME partner — never anything a request can name — and
// the caller only looks it up for an admin document or a `?preview=` one, so
// ordinary guest traffic does no extra work. X-Frame-Options is dropped where a
// cross-origin ancestor is allowed: it has no allow-list value, and browsers
// that honour it would block the frame whatever CSP said (same reason /embed
// omits it).
//
// CSP exceptions that would break the existing app if omitted:
//
//  * script-src/style-src `'unsafe-inline'` — React Router hydration, the
//    inline @font-face block, JSON-adjacent inline tags, and React `style={{}}`.
//    A nonce would be tighter but would have to thread through every inline
//    emission; that is a follow-up, not this change.
//  * maps.googleapis.com / maps.gstatic.com / *.googleapis.com — Google Maps JS
//    for the admin address geocoder only.
//  * tiles.openfreemap.org (connect-src) — the guest maps' vector style, tiles,
//    sprites and glyphs (MapLibre fetches them all; see lib/maplibre-client.ts).
//    MapLibre's own code is bundled and served from 'self'; its web workers
//    run from blob: (worker-src).
//  * googletagmanager.com + the GA4 / Google Ads endpoints — a property's own
//    measurement tags. PERMITTED here for every property, LOADED only for one
//    that configured them and only after the guest consents (see
//    components/tracking-scripts.tsx). CSP is not the gate for this one and
//    can't be: the policy is a static header, the decision is per property and
//    per guest. Given script-src already carries 'unsafe-inline' for
//    hydration, a conditional header would buy nothing real here.
//    (Google's FONT hosts are a different matter and are NOT here: the
//    typefaces are mirrored into public/fonts/ and served from 'self' — see
//    scripts/fetch-fonts.mjs. Do not re-add them; a guest's browser reaching
//    Google for a font is the exposure that self-hosting exists to remove, and
//    here CSP is exactly what keeps it that way.)
//  * img-src https: — hotel-supplied photos, partner favicons, booking.com
//    import URLs.
//  * form-action Stripe + Viva hosts — Chrome applies form-action to the
//    *redirect* after a form POST. Checkout and Connect OAuth POST to us,
//    then 302 to checkout.stripe.com / connect.stripe.com /
//    (demo.)vivapayments.com. Restricting form-action to 'self' alone would
//    abort those payments in Chrome. No frame-src exception: we do not embed
//    Stripe.js / hosted fields / Viva widgets.

import { routerPath } from "./router-path";

export type FrameAncestors = "none" | "self" | "*";

/** True when `pathname` is `/segment` or `/segment/…` (not `/segment-other`). */
function atSegment(pathname: string, segment: string): boolean {
  const path = routerPath(pathname);
  return path === `/${segment}` || path.startsWith(`/${segment}/`);
}

export function frameAncestorsForPath(pathname: string): FrameAncestors {
  if (atSegment(pathname, "embed")) return "*";
  if (atSegment(pathname, "admin")) return "none";
  return "self";
}

/** The partner host this document may frame, or be framed by — see the file
 *  comment. Both are absent on our own hosts, which are single-origin. */
export type PartnerFraming = {
  /** Origin this ADMIN document may embed (the partner's guest host). */
  frames?: string;
  /** Origin that may embed this GUEST document (the partner's admin host). */
  framedBy?: string;
};

export function documentContentSecurityPolicy(pathname: string, partner: PartnerFraming = {}): string {
  const ancestors = frameAncestorsForPath(pathname);
  const framedBy = ancestors === "self" ? partner.framedBy : undefined;
  const frameAncestors =
    ancestors === "*" ? "*" : `'${ancestors}'${framedBy ? ` ${framedBy}` : ""}`;
  const frames = ancestors === "none" ? partner.frames : undefined;
  return [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    // Hydration + inline @font-face + Maps bootstrap + the tag manager.
    "script-src 'self' 'unsafe-inline' https://maps.googleapis.com https://maps.gstatic.com https://www.googletagmanager.com",
    "style-src 'self' 'unsafe-inline' https://maps.googleapis.com https://maps.gstatic.com",
    "font-src 'self' data:",
    "img-src 'self' data: blob: https:",
    "connect-src 'self' https://tiles.openfreemap.org https://maps.googleapis.com https://maps.gstatic.com https://*.googleapis.com https://www.googletagmanager.com https://*.google-analytics.com https://*.analytics.google.com https://www.google.com https://googleads.g.doubleclick.net https://pagead2.googlesyndication.com https://www.googleadservices.com",
    "worker-src 'self' blob:",
    // Design/widget preview iframes. Email preview uses srcdoc.
    `frame-src 'self'${frames ? ` ${frames}` : ""}`,
    // See file comment: Chrome walks the POST→302 chain against form-action.
    "form-action 'self' https://*.stripe.com https://*.vivapayments.com",
    `frame-ancestors ${frameAncestors}`,
  ].join("; ");
}

export function htmlSecurityHeaders(pathname: string, partner: PartnerFraming = {}): Record<string, string> {
  const ancestors = frameAncestorsForPath(pathname);
  const headers: Record<string, string> = {
    "Content-Security-Policy": documentContentSecurityPolicy(pathname, partner),
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
  };
  // X-Frame-Options has no "allow all" value — omit it on /embed/* so hotel
  // sites can frame the widget. CSP frame-ancestors is the real control.
  if (ancestors === "none") headers["X-Frame-Options"] = "DENY";
  if (ancestors === "self" && !partner.framedBy) headers["X-Frame-Options"] = "SAMEORIGIN";
  return headers;
}

export function applyHtmlSecurityHeaders(headers: Headers, request: Request, partner: PartnerFraming = {}): void {
  const { pathname } = new URL(request.url);
  for (const [name, value] of Object.entries(htmlSecurityHeaders(pathname, partner))) {
    headers.set(name, value);
  }
}
