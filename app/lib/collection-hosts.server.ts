// Where a collection lives, and where the links we hand out about it point.
//
// A collection belongs to whoever OWNS it, so it belongs to the owner's
// white-label partner when they have one: a myNextDays operator's collection
// is served on book.mynextdays.com, never on our shared domain. That decides
// the public page's host, its footer brand, and every link the admin shows or
// emails about it — the same "links follow the record, not the viewer" rule as
// guestHostForProperty, with the collection's owner standing in for the
// property's partnerId (collections carry no partner of their own; deriving it
// keeps a user's partner move from leaving their collections behind).

import { getConfig } from "./config.server";
import { getPartner, type Partner } from "./partners.server";
import { getUser } from "./users.server";

type Owned = { owner?: string };

/** The partner a collection belongs to: its owner's. Unset = ours. */
export async function partnerForCollection(collection: Owned): Promise<Partner | undefined> {
  if (!collection.owner) return undefined;
  return getPartner((await getUser(collection.owner))?.partnerId);
}

/** Origin for `host`, keeping the request's scheme and port so dev hosts work;
 *  no host = our configured app origin. */
export function originFor(host: string | null | undefined, request?: Request): string {
  const appUrl = getConfig().appUrl.replace(/\/+$/, "");
  if (!host) return appUrl;
  if (!request) return `https://${host}`;
  const url = new URL(request.url);
  return `${url.protocol}//${host}${url.port ? `:${url.port}` : ""}`;
}

/** Absolute public URL of a collection's page, on its partner's guest host when
 *  the partner has one. Absolute on purpose: the admin that shows it may be a
 *  partner ADMIN host, which serves no /c/ pages at all. */
export async function collectionPublicUrl(
  collection: Owned & { slug: string },
  request?: Request,
): Promise<string> {
  const partner = await partnerForCollection(collection);
  return `${originFor(partner?.guestHost, request)}/c/${collection.slug}`;
}

/** Admin origin for people who belong to `partner` — their own admin host when
 *  they have one (our hosts stop admitting them once it exists), else ours. */
export function adminOriginFor(partner: Partner | undefined, request?: Request): string {
  return originFor(partner?.adminHost, request);
}
