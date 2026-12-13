import { describe, expect, it } from "vitest";

import { contrast, parseHex, WHITE } from "./color";
import { partnerAccentVars } from "./partner-accent";

describe("partnerAccentVars", () => {
  it("returns nothing without a valid colour, so the platform accent stays", () => {
    expect(partnerAccentVars(undefined)).toBeUndefined();
    expect(partnerAccentVars("")).toBeUndefined();
    expect(partnerAccentVars("red")).toBeUndefined();
    expect(partnerAccentVars("#b82028; background:url(x)")).toBeUndefined();
  });

  it("keeps a brand red that already carries white text untouched", () => {
    const v = partnerAccentVars("#b82028")!;
    expect(v["--accent"]).toBe("#b82028");
    expect(v["--accent-soft"]).toBe("color-mix(in oklab, #b82028 8%, #ffffff)");
    expect(v["--accent-soft-strong"]).toBe("color-mix(in oklab, #b82028 20%, #ffffff)");
    // Hover is a darker step, not the same colour.
    expect(v["--accent-deep"]).not.toBe("#b82028");
  });

  it("darkens a light brand colour until the admin's white button text reads", () => {
    // Admin buttons hard-code white text: a pale yellow must not ship as-is.
    for (const input of ["#ffd60a", "#64c494", "#a0c4ff"]) {
      const out = partnerAccentVars(input)!["--accent"];
      expect(contrast(WHITE, parseHex(out)!)).toBeGreaterThanOrEqual(4.5);
    }
  });
});
