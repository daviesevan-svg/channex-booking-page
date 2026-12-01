import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeTestD1 } from "./test-d1";

// "Full access" on the Team page: a teammate the owner trusts with the manager
// pages and with the booking-engine settings the owner can change, without
// making them the owner. These assert what ends up STORED and what the routes
// then return, not the shape of a redirect: the grant must land, an ordinary
// teammate must not be able to forge it or pass it on, and the settings the
// grant unlocks must actually persist.

const store = new Map<string, string>();
const kv = {
  get: async (k: string) => store.get(k) ?? null,
  put: async (k: string, v: string) => void store.set(k, v),
  delete: async (k: string) => void store.delete(k),
};

// The registry is D1 rows (KV "properties" is only the legacy snapshot it
// migrates from), so each test gets a fresh database and fresh module state.
const env = vi.hoisted(() => ({}) as Record<string, unknown>);
vi.mock("cloudflare:workers", () => ({ env, waitUntil: () => {} }));

const OWNER = "owner@example.com";
const STAFF = "staff@example.com";
const OTHER = "other@example.com";

function seed(extra: Record<string, unknown> = {}) {
  vi.resetModules();
  store.clear();
  Object.assign(env, {
    DB: makeTestD1().d1,
    CONFIG_KV: kv,
    SESSION_SECRET: "test-secret",
    SUPERADMIN_EMAILS: "boss@example.com",
    APP_URL: "http://localhost",
  });
  store.set(
    "properties",
    JSON.stringify([{ id: "p1", name: "Casa Test", owner: OWNER, members: [STAFF, OTHER], ...extra }]),
  );
  store.set("settings:p1", JSON.stringify({ currency: "EUR" }));
}

// Through the real accessor: the registry is D1 rows, the KV key is only the
// legacy snapshot it migrates from, so reading the key would assert on a stale copy.
/** Runs a route action; a thrown Response (redirect / 404) is a result, anything
 *  else is a real failure and must fail the test rather than be swallowed. */
async function run(fn: () => unknown): Promise<unknown> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof Response) return e;
    throw e;
  }
}

const registry = async () => {
  const { getProperty } = await import("./properties.server");
  return (await getProperty("p1")) as unknown as Record<string, unknown>;
};

async function cookieFor(email: string) {
  const { createAdminSession } = await import("./auth.server");
  const res = await createAdminSession(email, "/admin");
  return res.headers.get("Set-Cookie")!.split(";")[0];
}

function teamPost(cookie: string, body: Record<string, string>) {
  return new Request("http://localhost/admin/team", {
    method: "POST",
    headers: { Cookie: cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body),
  });
}

async function widgetCanManage(email: string) {
  const { loader } = await import("../routes/admin/website-widget");
  const res = (await loader({
    request: new Request("http://localhost/admin/website-widget", { headers: { Cookie: await cookieFor(email) } }),
  } as never)) as { canManage?: boolean };
  return res.canManage;
}

describe("teammate full access", () => {
  beforeEach(() => seed());

  it("an ordinary teammate cannot manage the widget; after the owner grants full access they can", async () => {
    expect(await widgetCanManage(STAFF)).toBe(false);
    const { action } = await import("../routes/admin/team");
    await run(async () => action({
      request: teamPost(await cookieFor(OWNER), { intent: "full-access", email: STAFF, on: "1" }),
    } as never));
    expect((await registry()).fullAccess).toEqual([STAFF]);
    expect(await widgetCanManage(STAFF)).toBe(true);
    // The other teammate is untouched.
    expect(await widgetCanManage(OTHER)).toBe(false);
  });

  it("granting clears a stale hide list, and a hidden area no longer binds a full-access teammate", async () => {
    seed({ memberHiddenAreas: { [STAFF]: ["pricing", "website"] } });
    const { action } = await import("../routes/admin/team");
    await run(async () => action({ request: teamPost(await cookieFor(OWNER), { intent: "full-access", email: STAFF, on: "1" }) } as never));
    expect((await registry()).memberHiddenAreas).toBeUndefined();

    // Even a hide list that sneaks back in (older write, forged POST) is ignored.
    seed({ fullAccess: [STAFF], memberHiddenAreas: { [STAFF]: ["pricing"] } });
    const { loader } = await import("../routes/admin/rates");
    const res = loader({
      request: new Request("http://localhost/admin/rates", { headers: { Cookie: await cookieFor(STAFF) } }),
    } as never);
    await expect(res).resolves.not.toMatchObject({ status: 404 });
  });

  it("a teammate cannot grant themselves full access", async () => {
    const { action } = await import("../routes/admin/team");
    // An ordinary teammate is bounced from the Team page before the intent runs.
    await run(async () => action({ request: teamPost(await cookieFor(STAFF), { intent: "full-access", email: STAFF, on: "1" }) } as never));
    expect((await registry()).fullAccess).toBeUndefined();
  });

  it("a full-access teammate can manage the team but cannot pass full access on", async () => {
    seed({ fullAccess: [STAFF] });
    const { action } = await import("../routes/admin/team");
    await run(async () => action({ request: teamPost(await cookieFor(STAFF), { intent: "full-access", email: OTHER, on: "1" }) } as never));
    expect((await registry()).fullAccess).toEqual([STAFF]);
  });

  it("is not the owner, but can change the settings the owner can", async () => {
    seed({ fullAccess: [STAFF] });
    const { canConfigureProperty, isOwnerOrSuper } = await import("./properties.server");
    const req = new Request("http://localhost/admin/general", { headers: { Cookie: await cookieFor(STAFF) } });
    expect(await isOwnerOrSuper(req, "p1")).toBe(false);
    expect(await canConfigureProperty(req, "p1")).toBe(true);

    const other = new Request("http://localhost/admin/general", { headers: { Cookie: await cookieFor(OTHER) } });
    expect(await canConfigureProperty(other, "p1")).toBe(false);
  });

  it("persists live booking, the slug, auto-refund, the public listing, rename and reviews", async () => {
    seed({ fullAccess: [STAFF], public: false });
    const cookie = await cookieFor(STAFF);

    const { action: general } = await import("../routes/admin/general");
    const saved = await general({
      request: new Request("http://localhost/admin/general", {
        method: "POST",
        headers: { Cookie: cookie, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ currency: "EUR", liveBooking: "on", slug: "casa-test" }),
      }),
    } as never);
    expect(saved).toEqual({ ok: true });
    const { getSettings } = await import("./overrides.server");
    expect((await getSettings("p1")).liveBooking).toBe(true);
    expect((await registry()).slug).toBe("casa-test");

    const { action: portal } = await import("../routes/admin/portal");
    await portal({
      request: new Request("http://localhost/admin/portal", {
        method: "POST",
        headers: { Cookie: cookie, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ lang: "en", autoRefund: "on" }),
      }),
    } as never);
    expect((await getSettings("p1")).autoRefund).toBe(true);

    const { action: properties } = await import("../routes/admin/properties");
    await run(async () =>
      properties({
        request: new Request("http://localhost/admin/properties", {
          method: "POST",
          headers: { Cookie: cookie, "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ intent: "rename", id: "p1", name: "Casa Renamed" }),
        }),
      } as never),
    );
    expect((await registry()).name).toBe("Casa Renamed");
    await run(async () =>
      properties({
        request: new Request("http://localhost/admin/properties", {
          method: "POST",
          headers: { Cookie: cookie, "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ intent: "togglePublic", id: "p1", public: "on" }),
        }),
      } as never),
    );
    expect((await registry()).public).toBe(true);

    const { action: property } = await import("../routes/admin/property");
    await property({
      request: new Request("http://localhost/admin", {
        method: "POST",
        headers: { Cookie: cookie, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ lang: "en" }),
      }),
    } as never);
    // No "public=on" in the form: a full-access save may turn the listing off.
    expect((await registry()).public).toBe(false);

    const { action: reviews } = await import("../routes/admin/reviews");
    const toggled = await reviews({
      request: new Request("http://localhost/admin/reviews", {
        method: "POST",
        headers: { Cookie: cookie, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ intent: "toggle", enabled: "1" }),
      }),
    } as never);
    expect(toggled).toEqual({ ok: true });
    expect((await getSettings("p1")).reviewsEnabled).toBe(true);
  });

  it("can clone and delete the property, which an ordinary teammate still cannot", async () => {
    seed({ fullAccess: [STAFF] });
    const { action: properties } = await import("../routes/admin/properties");
    const { getProperties } = await import("./properties.server");

    await run(async () =>
      properties({
        request: new Request("http://localhost/admin/properties", {
          method: "POST",
          headers: { Cookie: await cookieFor(OTHER), "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ intent: "clone", id: "p1" }),
        }),
      } as never),
    );
    expect(await getProperties()).toHaveLength(1);

    const cloned = await run(async () =>
      properties({
        request: new Request("http://localhost/admin/properties", {
          method: "POST",
          headers: { Cookie: await cookieFor(STAFF), "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ intent: "clone", id: "p1" }),
        }),
      } as never),
    );
    expect(cloned).toBeInstanceOf(Response);
    const list = await getProperties();
    expect(list).toHaveLength(2);
    expect(list.some((p) => p.owner === STAFF && p.id !== "p1")).toBe(true);

    await run(async () =>
      properties({
        request: new Request("http://localhost/admin/properties", {
          method: "POST",
          headers: { Cookie: await cookieFor(STAFF), "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ intent: "delete", id: "p1" }),
        }),
      } as never),
    );
    expect((await getProperties()).some((p) => p.id === "p1")).toBe(false);
  });

  it("an ordinary teammate still cannot change those settings, and full access cannot transfer ownership", async () => {
    seed({ fullAccess: [STAFF], public: true, slug: "casa-test" });
    store.set("settings:p1", JSON.stringify({ currency: "EUR", liveBooking: true, autoRefund: true, reviewsEnabled: true }));
    const cookie = await cookieFor(OTHER);

    const { action: general } = await import("../routes/admin/general");
    await general({
      request: new Request("http://localhost/admin/general", {
        method: "POST",
        headers: { Cookie: cookie, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ currency: "EUR", slug: "taken-over" }),
      }),
    } as never);
    const { getSettings } = await import("./overrides.server");
    expect((await getSettings("p1")).liveBooking).toBe(true);
    expect((await registry()).slug).toBe("casa-test");

    const { action: properties } = await import("../routes/admin/properties");
    await run(async () =>
      properties({
        request: new Request("http://localhost/admin/properties", {
          method: "POST",
          headers: { Cookie: cookie, "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ intent: "delete", id: "p1" }),
        }),
      } as never),
    );
    expect((await registry()).id).toBe("p1");

    // Full access sees the structural buttons; an ordinary teammate does not.
    const { loader } = await import("../routes/admin/properties");
    const asStaff = (await loader({
      request: new Request("http://localhost/admin/properties", { headers: { Cookie: await cookieFor(STAFF) } }),
    } as never)) as { properties: { id: string; canManage: boolean }[] };
    const asOther = (await loader({
      request: new Request("http://localhost/admin/properties", { headers: { Cookie: cookie } }),
    } as never)) as { properties: { id: string; canManage: boolean }[] };
    expect(asStaff.properties.find((p) => p.id === "p1")?.canManage).toBe(true);
    expect(asOther.properties.find((p) => p.id === "p1")?.canManage).toBe(false);

    // Reassign is superadmin-only. A full-access POST must leave the owner.
    await run(async () =>
      properties({
        request: new Request("http://localhost/admin/properties", {
          method: "POST",
          headers: { Cookie: await cookieFor(STAFF), "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ intent: "reassign", id: "p1", owner: STAFF }),
        }),
      } as never),
    );
    expect((await registry()).owner).toBe(OWNER);
  });

  it("revoking, or removing the teammate, takes the access away and leaves no stale entry", async () => {
    seed({ fullAccess: [STAFF, OTHER] });
    const { action } = await import("../routes/admin/team");
    const owner = await cookieFor(OWNER);
    await run(async () => action({ request: teamPost(owner, { intent: "full-access", email: STAFF, on: "0" }) } as never));
    expect((await registry()).fullAccess).toEqual([OTHER]);
    await run(async () => action({ request: teamPost(owner, { intent: "remove", email: OTHER }) } as never));
    expect((await registry()).fullAccess).toBeUndefined();
    expect((await registry()).members).toEqual([STAFF]);
  });

  it("full access cannot be used to add someone who is not on the team", async () => {
    const { action } = await import("../routes/admin/team");
    await run(async () => action({ request: teamPost(await cookieFor(OWNER), { intent: "full-access", email: "stranger@example.com", on: "1" }) } as never));
    expect((await registry()).fullAccess).toBeUndefined();
  });
});
