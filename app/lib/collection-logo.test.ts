import { beforeEach, describe, expect, it, vi } from "vitest";

import { propertyImageOwner } from "./image-paths";

// The real collection store over an in-memory KV: the logo has to survive the
// hydrate/dehydrate round trip and clear on an empty value, the same contract
// the editor's other optional fields follow.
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
// properties.server pulls in the Worker runtime; only its slug helpers are used.
vi.mock("./properties.server", () => ({
  isValidSlugFormat: () => true,
  normalizeSlug: (s: string) => s.trim().toLowerCase(),
  RESERVED_SLUGS: new Set<string>(),
  slugify: (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-"),
}));

const { createCollection, getCollectionBySlug, updateCollection } = await import("./collections.server");

beforeEach(() => {
  kv.clear();
  kv.set("collections:migrated", "x");
});

describe("collection logo", () => {
  it("stores the logo and the hide-name flag, and clears both", async () => {
    const c = await createCollection("Island Stays", "owner@example.test");
    expect(c.logoImage).toBeUndefined();

    await updateCollection(c.slug, { logoImage: "/images/collections/logo/abc.png", logoHideName: true });
    let saved = await getCollectionBySlug(c.slug);
    expect(saved?.logoImage).toBe("/images/collections/logo/abc.png");
    expect(saved?.logoHideName).toBe(true);

    await updateCollection(c.slug, { logoImage: "", logoHideName: false });
    saved = await getCollectionBySlug(c.slug);
    expect(saved?.logoImage).toBeUndefined();
    expect(saved?.logoHideName).toBeUndefined();
  });

  it("leaves the logo alone when a save doesn't mention it", async () => {
    const c = await createCollection("Island Stays", "owner@example.test");
    await updateCollection(c.slug, { logoImage: "/images/collections/logo/abc.png" });
    await updateCollection(c.slug, { intro: "New intro" });
    expect((await getCollectionBySlug(c.slug))?.logoImage).toBe("/images/collections/logo/abc.png");
  });

  it("is not a property's image, so the property image GC can never delete it", () => {
    expect(propertyImageOwner("collections/logo/abc.png")).toBeNull();
  });
});
