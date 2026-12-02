import { beforeEach, describe, expect, it, vi } from "vitest";

// Overload must be retried by the provider. A permanent finalize error must
// not be, or Viva / 2C2P would replay a charge we already refused.
const vivaFinalize = vi.hoisted(() => vi.fn());
const c2pFinalize = vi.hoisted(() => vi.fn());

vi.mock("cloudflare:workers", () => ({ env: {}, waitUntil: () => {} }));
vi.mock("~/lib/overrides.server", () => ({
  getVivaConfig: vi.fn(async () => ({
    merchantId: "m",
    apiKey: "k",
    clientId: "c",
    clientSecret: "s",
    sourceCode: "1",
    demo: true,
  })),
}));
vi.mock("~/lib/booking-finalize.server", () => ({
  finalizeFromVivaOrder: vivaFinalize,
  finalizeFromC2pInvoice: c2pFinalize,
}));
vi.mock("~/lib/property-scope.server", () => ({
  resolveRequestPropertyOrNull: vi.fn(async () => "p1"),
}));

const overloaded = () =>
  new Error("D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.");

beforeEach(() => {
  vivaFinalize.mockReset();
  c2pFinalize.mockReset();
});

describe("payment webhooks on D1 overload", () => {
  it("tells Viva to retry with 503, and acks any other finalize error", async () => {
    const { action } = await import("~/routes/api.viva-webhook");
    const body = JSON.stringify({
      EventTypeId: 1796,
      EventData: { TransactionId: "tx-1", OrderCode: 1796123456789012 },
    });
    const post = () =>
      action({
        request: new Request("https://book.example/api/viva-webhook/p1", { method: "POST", body }),
        params: { propertyId: "p1" },
      } as never);

    vivaFinalize.mockRejectedValueOnce(overloaded());
    const retry = await post();
    expect(retry.status).toBe(503);

    vivaFinalize.mockRejectedValueOnce(new Error("amount mismatch"));
    const ack = await post();
    expect(ack.status).toBe(200);
  });

  it("tells 2C2P to retry with 503, and acks any other finalize error", async () => {
    const { action } = await import("~/routes/property/2c2p.notify");
    const post = () =>
      action({
        request: new Request("https://book.example/hotel/2c2p/notify?ref=ABCDEFGH", { method: "POST", body: "{}" }),
        params: { channelId: "hotel" },
      } as never);

    c2pFinalize.mockRejectedValueOnce(overloaded());
    expect((await post()).status).toBe(503);

    c2pFinalize.mockRejectedValueOnce(new Error("inquiry failed"));
    const ack = await post();
    expect(ack.status).toBe(200);
    await expect(ack.json()).resolves.toMatchObject({ received: true, finalized: false });
  });
});
