import { describe, expect, it, vi } from "vitest";
import { makeTestD1, seedProperties } from "./test-d1";

// A collection belongs to its OWNER's white-label partner. What these pin: the
// public page is served on that partner's guest host and nowhere else (admin
// hosts never; another partner's guest host 404s; our shared host redirects),
// its footer carries the partner's brand, member links leave the host only for
// members that live elsewhere, and the admin's links are absolute on the
// collection's host whoever is looking.

const { d1: testD1, sqlite } = makeTestD1();
const store = new Map<string, string>();
const kv = {
  get: async (k: string) => store.get(k) ?? null,
  put: async (k: string, v: string) => void store.set(k, v),
  delete: async (k: string) => void store.delete(k),
  list: async ({ prefix }: { prefix?: string } = {}) => ({
    keys: [...store.keys()].filter((k) => !prefix || k.startsWith(prefix)).map((name) => ({ name })),
    list_complete: true,
    cursor: undefined,
  }),
};

vi.mock("cloudflare:workers", () => ({
  env: { DB: testD1, CONFIG_KV: kv, APP_URL: "https://book.ours.test" },
  waitUntil: () => {},
}));

const MND = {
  id: "mnd",
  brandName: "myNextDays",
  adminHost: "admin.mnd.test",
  guestHost: "book.mnd.test",
  createdAt: 0,
};
const OTHER = { id: "other", brandName: "Other PMS", guestHost: "book.other.test", createdAt: 0 };

const collection = (slug: string, owner: string, propertyIds: string[]) => ({
  slug,
  name: slug,
  owner,
  membershipMode: "curated",
  members: propertyIds.map((propertyId) => ({
    propertyId,
    status: "active",
    initiatedBy: "collection",
    createdAt: "2026-01-01T00:00:00.000Z",
    activatedAt: "2026-01-01T00:00:00.000Z",
  })),
});

function seed() {
  store.set("collections:migrated", "1");
  store.set(`partner:${MND.id}`, JSON.stringify(MND));
  store.set(`partner:${OTHER.id}`, JSON.stringify(OTHER));
  store.set("partner-admin-host:admin.mnd.test", MND.id);
  store.set("partner-guest-host:book.mnd.test", MND.id);
  store.set("partner-guest-host:book.other.test", OTHER.id);
  store.set("user:host@mnd.test", JSON.stringify({ email: "host@mnd.test", role: "partner_admin", partnerId: MND.id }));
  store.set("user:direct@ours.test", JSON.stringify({ email: "direct@ours.test", role: "member" }));
  // A partner collection with one of its own houses and one direct hotel that
  // joined it, and a direct operator's collection.
  store.set("collection:dune", JSON.stringify(collection("dune", "host@mnd.test", ["house", "inn"])));
  store.set("collection:paxos", JSON.stringify(collection("paxos", "direct@ours.test", ["inn"])));
  const refs = [
    { id: "house", name: "Feriehus", owner: "host@mnd.test", partnerId: MND.id, public: true },
    { id: "inn", name: "Direct Inn", slug: "direct-inn", owner: "direct@ours.test", public: true },
  ];
  store.set("properties", JSON.stringify(refs));
  seedProperties(sqlite, refs);
}
seed();

async function landing(url: string) {
  const route = await import("../routes/collection.$collectionSlug");
  const slug = new URL(url).pathname.split("/")[2];
  try {
    return { data: (await route.loader({ params: { collectionSlug: slug }, request: new Request(url) } as never)) as {
      footerBrand: string;
      properties: Array<{ pid: string; href: string }>;
    } };
  } catch (e) {
    if (e instanceof Response) return { response: e };
    throw e;
  }
}

describe("collection public page host", () => {
  it("serves a partner collection on its guest host, branded, with off-host members absolute", async () => {
    const { data } = await landing("https://book.mnd.test/c/dune");
    expect(data?.footerBrand).toBe("myNextDays");
    const href = Object.fromEntries(data!.properties.map((p) => [p.pid, p.href]));
    expect(href.house).toBe("/house"); // lives here
    expect(href.inn).toBe("https://book.ours.test/direct-inn"); // a direct hotel: our host
  });

  it("moves a partner collection off our shared host to the partner's, path and query intact", async () => {
    const { response } = await landing("https://book.ours.test/c/dune?checkin=2027-01-02");
    expect(response?.status).toBe(302);
    expect(response?.headers.get("Location")).toBe("https://book.mnd.test/c/dune?checkin=2027-01-02");
  });

  it("refuses another tenant's collection on a partner guest host, and any on a partner admin host", async () => {
    expect((await landing("https://book.mnd.test/c/paxos")).response?.status).toBe(404);
    expect((await landing("https://book.other.test/c/dune")).response?.status).toBe(404);
    expect((await landing("https://admin.mnd.test/c/dune")).response?.status).toBe(404);
  });

  it("leaves a direct collection on our host exactly as before", async () => {
    const { data } = await landing("https://book.ours.test/c/paxos");
    expect(data?.footerBrand).toBe("Roompanda");
    expect(data?.properties.map((p) => p.href)).toEqual(["/direct-inn"]);
  });
});

describe("collection links shown and emailed", () => {
  it("follow the collection's partner, not the viewer's host", async () => {
    const { collectionPublicUrl, adminOriginFor, partnerForCollection } = await import("./collection-hosts.server");
    // Viewed from our shared admin (a superadmin) the partner's page is still theirs.
    const fromOurs = new Request("https://book.ours.test/admin/collections");
    expect(await collectionPublicUrl({ slug: "dune", owner: "host@mnd.test" }, fromOurs)).toBe(
      "https://book.mnd.test/c/dune",
    );
    expect(await collectionPublicUrl({ slug: "paxos", owner: "direct@ours.test" }, fromOurs)).toBe(
      "https://book.ours.test/c/paxos",
    );
    // No request (an email) still lands on the partner's host.
    expect(await collectionPublicUrl({ slug: "dune", owner: "host@mnd.test" })).toBe("https://book.mnd.test/c/dune");
    // Operators review on their partner's own admin.
    const partner = await partnerForCollection({ owner: "host@mnd.test" });
    expect(adminOriginFor(partner)).toBe("https://admin.mnd.test");
    expect(adminOriginFor(undefined)).toBe("https://book.ours.test");
  });
});
