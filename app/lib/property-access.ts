// Pure property-access rules. Server wrappers in properties.server.ts load the
// actor + property and call these; unit tests cover the decisions without KV.

export type AccessActor = {
  email: string;
  role?: string;
  partnerId?: string;
  superadmin?: boolean;
};

export type AccessProperty = {
  owner?: string;
  partnerId?: string;
  /** Teammates granted "full access" on the Team page. They may change every
   *  booking-engine setting the owner can (canConfigureProperty) and operate
   *  the manager pages (canManageProperty). They cannot hand the grant on. */
  fullAccess?: string[];
};

function hasFullAccess(actor: AccessActor, property: AccessProperty | undefined): boolean {
  return Boolean(actor.email && property?.fullAccess?.includes(actor.email));
}

/** Hotel owner or platform superadmin. This is literal ownership, not the
 *  settings gate: transferring ownership is superadmin-only, and handing out
 *  Full Access (canGrantFullAccess) starts here so a full-access teammate
 *  cannot pass the grant on. Teammates and partner_admins who do not
 *  personally own the hotel fail. */
export function canOwnProperty(actor: AccessActor, property: AccessProperty | undefined): boolean {
  if (!actor.email) return false;
  if (actor.superadmin) return true;
  return Boolean(property && property.owner === actor.email);
}

/** Who may hand out (or take back) full access: the owner, the hotel's partner
 *  admin, or a superadmin. A teammate who was GIVEN full access cannot pass it
 *  on — otherwise one grant would fan out past the owner's say-so. */
export function canGrantFullAccess(actor: AccessActor, property: AccessProperty | undefined): boolean {
  if (canOwnProperty(actor, property)) return true;
  if (!property?.partnerId) return false;
  return actor.role === "partner_admin" && actor.partnerId === property.partnerId;
}

/** Owner, superadmin, or a teammate granted Full Access on this property.
 *  Booking-engine settings that used to be owner-only: live booking, the
 *  booking link, public listing, portal auto-refund, reviews, and delete /
 *  clone / rename / public toggle. partner_admin is not included unless they
 *  personally own the hotel or were granted Full Access. Does not include
 *  transferring ownership or granting Full Access. */
export function canConfigureProperty(actor: AccessActor, property: AccessProperty | undefined): boolean {
  if (canOwnProperty(actor, property)) return true;
  return hasFullAccess(actor, property);
}

/** Owner, partner_admin of that hotel's partner, superadmin, or a teammate
 *  granted full access. Ordinary teammates fail. Does not consult member-area
 *  hide or partner hiddenPages — those overlays never apply to partner_admin.
 *  Manager pages (team, keys, webhooks, refunds, widget). Property settings
 *  that used to be owner-only are canConfigureProperty, not this. */
export function canManageProperty(actor: AccessActor, property: AccessProperty | undefined): boolean {
  if (canGrantFullAccess(actor, property)) return true;
  return hasFullAccess(actor, property);
}

/** Keep the stored value unless the actor may persist the field (live booking,
 *  auto-refund). A POST from someone who may not change it must not. Callers
 *  pass canConfigureProperty. */
export function ownerOnlyValue<T>(existing: T, proposed: T, canChange: boolean): T {
  return canChange ? proposed : existing;
}
