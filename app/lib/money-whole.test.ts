import { describe, expect, it } from "vitest";

import { formatMoneyWhole } from "./money";

const plain = (s: string) => s.replace(/\u00a0/g, " ");

describe("formatMoneyWhole", () => {
  it("drops the minor units and never understates the price", () => {
    expect(plain(formatMoneyWhole(748.75, "DKK"))).toBe("DKK 749");
    expect(formatMoneyWhole(1723.1, "EUR")).toBe("€1,724");
  });
  it("leaves whole prices alone, float noise included", () => {
    expect(formatMoneyWhole(95, "EUR")).toBe("€95");
    expect(formatMoneyWhole(615.0000001, "EUR")).toBe("€615");
  });
  it("keeps the guest's separators and symbol position", () => {
    expect(plain(formatMoneyWhole(1723.75, "EUR", "de"))).toBe("1.724 €");
  });
  it("does not eat a thousands group in a currency without minor units", () => {
    expect(formatMoneyWhole(12345, "JPY")).toBe("¥12,345");
  });
});
