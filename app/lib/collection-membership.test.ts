import { beforeEach, describe, expect, it, vi } from "vitest";

// Who may move a membership where. The admin hides the wrong buttons, but a
// hand-made request reaches these functions directly.
const kv = new Map<string, string>();
vi.mock("./config.server", () => ({
  getConfigKV: () => ({
    get: async (k: string) => kv.get(k) ?? null,
    put: async (k: string, v: string) => void kv.set(k, v),
    delete: async (k: string) => void kv.delete(k),
    list: async ({ prefix }: { prefix: string }) => ({
      keys: [...kv.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })),
      list_complete: true,
    }),
  }),
}));
vi.mock("./auth.server", () => ({ getAdminEmail: async () => null }));
vi.mock("./users.server", () => ({ isSuperadmin: () => false }));
vi.mock("./properties.server", () => ({
  isValidSlugFormat: () => true,
  normalizeSlug: (s: string) => s.trim().toLowerCase(),
  RESERVED_SLUGS: new Set<string>(),
  slugify: (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-"),
}));

const {
  addMemberByCollection,
  createCollection,
  endMembership,
  getCollectionBySlug,
  requestToJoin,
  resolveMembership,
  updateCollection,
} = await import("./collections.server");

let slug: string;
const statusOf = async (id: string) =>
  (await getCollectionBySlug(slug))?.members.find((m) => m.propertyId === id)?.status;

async function collection(membershipMode: "curated" | "official") {
  slug = (await createCollection("Island Stays", "owner@example.test")).slug;
  await updateCollection(slug, { membershipMode });
}

beforeEach(() => {
  kv.clear();
  kv.set("collections:migrated", "x");
});

describe("collection membership", () => {
  it("lets only the operator answer a request to join", async () => {
    await collection("curated");
    await requestToJoin(slug, "hotel");
    expect(await resolveMembership(slug, "hotel", true, "property")).toBe(false);
    expect(await statusOf("hotel")).toBe("requested");
    expect(await resolveMembership(slug, "hotel", true, "collection")).toBe(true);
    expect(await statusOf("hotel")).toBe("active");
  });

  it("lets only the property answer an invitation", async () => {
    await collection("official");
    await addMemberByCollection(slug, "hotel");
    expect(await resolveMembership(slug, "hotel", true, "collection")).toBe(false);
    expect(await statusOf("hotel")).toBe("invited");
    expect(await resolveMembership(slug, "hotel", true, "property")).toBe(true);
    expect(await statusOf("hotel")).toBe("active");
  });

  it("keeps a property's block when the operator removes it", async () => {
    await collection("curated");
    await addMemberByCollection(slug, "hotel");
    await endMembership(slug, "hotel", true);
    expect(await endMembership(slug, "hotel")).toBe(false);
    expect(await statusOf("hotel")).toBe("declined");
    expect(await addMemberByCollection(slug, "hotel")).toEqual({ error: "blocked" });
  });

  it("still lets either side withdraw something waiting, and re-add one that left", async () => {
    await collection("official");
    await addMemberByCollection(slug, "hotel");
    expect(await endMembership(slug, "hotel")).toBe(true);
    expect(await statusOf("hotel")).toBe("left");
    expect(await addMemberByCollection(slug, "hotel")).toEqual({ ok: true, status: "invited" });
  });
});
