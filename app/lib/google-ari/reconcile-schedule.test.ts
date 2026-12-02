import { describe, expect, it, vi } from "vitest";

const submit = vi.hoisted(() => vi.fn(async () => []));
vi.mock("cloudflare:workers", () => ({ env: {}, waitUntil: () => {} }));
vi.mock("../properties.server", () => ({
  getProperties: async () => [{ id: "b" }, { id: "a" }, { id: "off" }],
}));
vi.mock("../overrides.server", () => ({
  getSettings: async (id: string) => ({ googleAriPush: id !== "off" }),
}));
vi.mock("./queue-client.server", () => ({ submitGoogleAriWork: submit }));

import { GOOGLE_ARI_RECONCILE_GAP_MS, GOOGLE_ARI_RECONCILE_START_MS, scheduledGoogleAriSync } from "./push.server";

describe("monthly Google reconciliation", () => {
  it("queues enabled properties in id order, one alarm slot apart", async () => {
    submit.mockClear();
    await scheduledGoogleAriSync();
    const kinds = ["property_data", "ari", "taxes", "promotions"];
    expect(submit.mock.calls.map((call) => [call[0], call[1], call[2]])).toEqual([
      [{ pid: "a", kinds }, false, GOOGLE_ARI_RECONCILE_START_MS],
      [{ pid: "b", kinds }, false, GOOGLE_ARI_RECONCILE_START_MS + GOOGLE_ARI_RECONCILE_GAP_MS],
    ]);
  });
});
