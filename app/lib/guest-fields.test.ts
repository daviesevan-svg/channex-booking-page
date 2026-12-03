import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  env: {},
  waitUntil: () => {},
}));

import { makeTranslator } from "./i18n";
import { GUEST_DICTS } from "./locales/dicts.server";
import {
  CHANNEX_NOTE_MAX,
  GUEST_LIMITS,
  apiGuestSchema,
  apiPromoCodeSchema,
  checkoutGuestSchema,
  extraInfoSchema,
  extrasInfoTooLong,
  guestFieldsTooLong,
} from "./guest-fields";

const chars = (n: number, ch = "é") => ch.repeat(n);
const emailOf = (n: number) => {
  const domain = "@example.com";
  return "a".repeat(n - domain.length) + domain;
};

const checkoutGuest = (over: Record<string, unknown> = {}) => ({
  firstName: "José",
  lastName: "O'Brien-Müller",
  email: "o'brien@example.com",
  phone: "+353 87 123 4567",
  ...over,
});

const apiGuest = (over: Record<string, unknown> = {}) => ({
  first_name: "José",
  last_name: "O'Brien-Müller",
  email: "o'brien@example.com",
  phone: "+353 87 123 4567",
  ...over,
});

function messageAt(result: { success: boolean; error?: { issues: { path: PropertyKey[]; message: string }[] } }, path: string) {
  if (result.success) return undefined;
  return result.error?.issues.find((i) => i.path.join(".") === path)?.message;
}

describe("checkout guest schema", () => {
  it("accepts names with accents and apostrophes", () => {
    expect(checkoutGuestSchema.safeParse(checkoutGuest()).success).toBe(true);
    expect(
      checkoutGuestSchema.safeParse(checkoutGuest({ firstName: "Ångström", lastName: "D'Ávila-José" })).success,
    ).toBe(true);
  });

  it("accepts each field at its limit and rejects one character over", () => {
    const cases: [string, number, (n: number) => string, string][] = [
      ["firstName", GUEST_LIMITS.firstName, (n) => chars(n), "fieldTooLong"],
      ["email", GUEST_LIMITS.email, emailOf, "fieldTooLong"],
      ["phone", GUEST_LIMITS.phone, (n) => "+" + "1".repeat(n - 1), "fieldTooLong"],
      ["arrival", GUEST_LIMITS.arrival, (n) => "a".repeat(n), "fieldTooLong"],
      ["requests", GUEST_LIMITS.requests, (n) => chars(n), "fieldTooLong"],
      ["promoCode", GUEST_LIMITS.promoCode, (n) => "A".repeat(n), "fieldTooLong"],
      ["voucherCode", GUEST_LIMITS.voucherCode, (n) => "R".repeat(n), "fieldTooLong"],
    ];
    for (const [field, limit, sample, tooLong] of cases) {
      expect(checkoutGuestSchema.safeParse(checkoutGuest({ [field]: sample(limit) })).success, field).toBe(true);
      const over = checkoutGuestSchema.safeParse(checkoutGuest({ [field]: sample(limit + 1) }));
      expect(over.success, field).toBe(false);
      expect(messageAt(over, field), field).toBe(tooLong);
    }
    const lastOk = checkoutGuestSchema.safeParse(checkoutGuest({ lastName: "O'" + chars(GUEST_LIMITS.lastName - 2, "Å") }));
    const lastBad = checkoutGuestSchema.safeParse(checkoutGuest({ lastName: "O'" + chars(GUEST_LIMITS.lastName - 1, "Å") }));
    expect(lastOk.success).toBe(true);
    expect(messageAt(lastBad, "lastName")).toBe("fieldTooLong");
  });

  it("still requires the fields it always required", () => {
    expect(messageAt(checkoutGuestSchema.safeParse(checkoutGuest({ firstName: "" })), "firstName")).toBe("fieldRequired");
    expect(messageAt(checkoutGuestSchema.safeParse(checkoutGuest({ phone: "12" })), "phone")).toBe("fieldRequired");
    expect(messageAt(checkoutGuestSchema.safeParse(checkoutGuest({ email: "not-an-email" })), "email")).toBe("invalidEmail");
  });

  it("allows a booking with no arrival, requests, promo or voucher", () => {
    expect(checkoutGuestSchema.safeParse(checkoutGuest()).success).toBe(true);
    expect(
      checkoutGuestSchema.safeParse(checkoutGuest({ arrival: "", requests: "", promoCode: "", voucherCode: "" })).success,
    ).toBe(true);
  });
});

describe("API booking schema", () => {
  it("accepts accents and apostrophes and the exact limit", () => {
    expect(apiGuestSchema.safeParse(apiGuest()).success).toBe(true);
    expect(apiGuestSchema.safeParse(apiGuest({ first_name: chars(GUEST_LIMITS.firstName) })).success).toBe(true);
    expect(apiGuestSchema.safeParse(apiGuest({ requests: chars(GUEST_LIMITS.requests) })).success).toBe(true);
    expect(apiPromoCodeSchema.safeParse("A".repeat(GUEST_LIMITS.promoCode)).success).toBe(true);
    expect(apiPromoCodeSchema.safeParse(undefined).success).toBe(true);
  });

  it("rejects one over the limit with the field and the maximum", () => {
    const over = apiGuestSchema.safeParse(
      apiGuest({
        first_name: chars(GUEST_LIMITS.firstName + 1),
        last_name: "O'Brien",
        email: emailOf(GUEST_LIMITS.email + 1),
        phone: "+" + "1".repeat(GUEST_LIMITS.phone),
        arrival: "a".repeat(GUEST_LIMITS.arrival + 1),
        requests: chars(GUEST_LIMITS.requests + 1),
      }),
    );
    expect(over.success).toBe(false);
    if (over.success) return;
    // Same joining the route uses for the 422 invalid_request body.
    const msg = over.error.issues.map((x) => `${x.path.join(".")}: ${x.message}`).join("; ");
    expect(msg).toContain(`first_name: Must be at most ${GUEST_LIMITS.firstName} characters`);
    expect(msg).toContain(`email: Must be at most ${GUEST_LIMITS.email} characters`);
    expect(msg).toContain(`phone: Must be at most ${GUEST_LIMITS.phone} characters`);
    expect(msg).toContain(`arrival: Must be at most ${GUEST_LIMITS.arrival} characters`);
    expect(msg).toContain(`requests: Must be at most ${GUEST_LIMITS.requests} characters`);

    const promo = apiPromoCodeSchema.safeParse("A".repeat(GUEST_LIMITS.promoCode + 1));
    expect(messageAt(promo, "")).toBe(`Must be at most ${GUEST_LIMITS.promoCode} characters`);
  });

  it("rejects an extra-info answer one over 500 and accepts one at 500", () => {
    expect(extraInfoSchema.safeParse({ flight: chars(GUEST_LIMITS.extraInfo), note: "Gate O'Hare — 14:30" }).success).toBe(true);
    const over = extraInfoSchema.safeParse({ flight: chars(GUEST_LIMITS.extraInfo + 1) });
    expect(messageAt(over, "flight")).toBe(`Must be at most ${GUEST_LIMITS.extraInfo} characters`);
  });
});

describe("POST /v1/bookings body", () => {
  it("rejects an over-limit guest, promo and extra answer with field paths", async () => {
    const { Body } = await import("../routes/api.v1.bookings");
    const base = {
      checkin: "2026-12-10",
      checkout: "2026-12-12",
      rooms: [{ room_id: "r", rate_id: "p", extras: [{ extra_id: "e", info: { flight: chars(GUEST_LIMITS.extraInfo) } }] }],
      extras: [{ extra_id: "b", info: { note: "Gate O'Hare" } }],
      guest: apiGuest({ requests: chars(GUEST_LIMITS.requests) }),
      promo_code: "A".repeat(GUEST_LIMITS.promoCode),
    };
    expect(Body.safeParse(base).success).toBe(true);

    const over = Body.safeParse({
      ...base,
      guest: apiGuest({ first_name: chars(GUEST_LIMITS.firstName + 1) }),
      promo_code: "A".repeat(GUEST_LIMITS.promoCode + 1),
      rooms: [{ room_id: "r", rate_id: "p", extras: [{ extra_id: "e", info: { flight: chars(GUEST_LIMITS.extraInfo + 1) } }] }],
    });
    expect(over.success).toBe(false);
    if (over.success) return;
    const msg = over.error.issues.map((x) => `${x.path.join(".")}: ${x.message}`).join("; ");
    expect(msg).toContain(`guest.first_name: Must be at most ${GUEST_LIMITS.firstName} characters`);
    expect(msg).toContain(`promo_code: Must be at most ${GUEST_LIMITS.promoCode} characters`);
    expect(msg).toContain(`rooms.0.extras.0.info.flight: Must be at most ${GUEST_LIMITS.extraInfo} characters`);
  });
});

describe("checkout extras backstop", () => {
  it("flags only an over-long answer", () => {
    const state = {
      lines: [[{ info: { flight: chars(GUEST_LIMITS.extraInfo) } }]],
      booking: [{ info: { note: "ok" } }],
    };
    expect(extrasInfoTooLong(state)).toBe(false);
    expect(extrasInfoTooLong({ lines: [], booking: [] })).toBe(false);
    expect(
      extrasInfoTooLong({
        lines: [[{ info: { flight: chars(GUEST_LIMITS.extraInfo + 1) } }]],
        booking: [],
      }),
    ).toBe(true);
  });
});

describe("Channex note cap", () => {
  it("stays 500 while a full special request is allowed on the booking", async () => {
    expect(CHANNEX_NOTE_MAX).toBe(500);
    expect(GUEST_LIMITS.requests).toBeGreaterThan(CHANNEX_NOTE_MAX);
    const { guestNoteLine } = await import("./booking-create.server");
    const requests = chars(GUEST_LIMITS.requests);
    expect(checkoutGuestSchema.safeParse(checkoutGuest({ requests })).success).toBe(true);
    const [line] = guestNoteLine("Guest requests", requests);
    const text = line!.slice("Guest requests: ".length);
    expect(text).toHaveLength(CHANNEX_NOTE_MAX);
    expect(text).toBe(chars(CHANNEX_NOTE_MAX));
  });
});

describe("other guest booking forms", () => {
  it("treats a blank phone as fine and a too-long request as not", () => {
    const guest = { firstName: "José", lastName: "O'Brien", email: "a@b.co", phone: "" };
    expect(guestFieldsTooLong(guest)).toBe(false);
    expect(guestFieldsTooLong({ ...guest, requests: chars(GUEST_LIMITS.requests) })).toBe(false);
    expect(guestFieldsTooLong({ ...guest, requests: chars(GUEST_LIMITS.requests + 1) })).toBe(true);
    expect(guestFieldsTooLong({ ...guest, firstName: chars(GUEST_LIMITS.firstName + 1) })).toBe(true);
  });
});

describe("too-long copy", () => {
  it("is translated in every guest language and fills in the limit", () => {
    for (const [lang, dict] of Object.entries(GUEST_DICTS)) {
      expect(dict.fieldTooLong, lang).toMatch(/\{max\}/);
      expect(dict.extraInfoTooLong, lang).toMatch(/\{max\}/);
      const text = makeTranslator(lang).t("fieldTooLong", { max: 100 });
      expect(text, lang).toContain("100");
      expect(text, lang).not.toContain("{max}");
    }
  });
});
