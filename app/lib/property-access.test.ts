import { describe, expect, it } from "vitest";

import { canConfigureProperty, canGrantFullAccess, canManageProperty, canOwnProperty, ownerOnlyValue } from "./property-access";

const property = { owner: "owner@hotel.com", partnerId: "pms-a" };
const otherPartnerHotel = { owner: "owner@hotel.com", partnerId: "pms-b" };
const unpartnered = { owner: "owner@hotel.com" };

const teammate = { email: "teammate@hotel.com", role: "member" };
const owner = { email: "owner@hotel.com", role: "member" };
const partnerAdmin = { email: "admin@pms-a.com", role: "partner_admin", partnerId: "pms-a" };
const otherPartnerAdmin = { email: "admin@pms-b.com", role: "partner_admin", partnerId: "pms-b" };
const superadmin = { email: "evan@channex.io", role: "superadmin", superadmin: true };

describe("canOwnProperty", () => {
  it("denies a teammate", () => {
    expect(canOwnProperty(teammate, property)).toBe(false);
  });

  it("allows the hotel owner", () => {
    expect(canOwnProperty(owner, property)).toBe(true);
  });

  it("denies a partner_admin who does not own the hotel", () => {
    expect(canOwnProperty(partnerAdmin, property)).toBe(false);
  });

  it("allows a superadmin", () => {
    expect(canOwnProperty(superadmin, property)).toBe(true);
    expect(canOwnProperty(superadmin, undefined)).toBe(true);
  });

  it("allows a partner_admin who personally owns the hotel", () => {
    expect(canOwnProperty({ ...partnerAdmin, email: property.owner }, property)).toBe(true);
  });
});

describe("canManageProperty", () => {
  it("denies a teammate", () => {
    expect(canManageProperty(teammate, property)).toBe(false);
  });

  it("allows the hotel owner", () => {
    expect(canManageProperty(owner, property)).toBe(true);
  });

  it("allows a partner_admin of that partner", () => {
    expect(canManageProperty(partnerAdmin, property)).toBe(true);
  });

  it("denies a partner_admin of another partner", () => {
    expect(canManageProperty(otherPartnerAdmin, property)).toBe(false);
    expect(canManageProperty(partnerAdmin, otherPartnerHotel)).toBe(false);
  });

  it("denies a partner_admin on an unpartnered hotel they do not own", () => {
    expect(canManageProperty(partnerAdmin, unpartnered)).toBe(false);
  });

  it("allows a superadmin", () => {
    expect(canManageProperty(superadmin, property)).toBe(true);
    expect(canManageProperty(superadmin, undefined)).toBe(true);
  });
});

describe("ownerOnlyValue (live / autoRefund persist)", () => {
  it("ignores a teammate flip of a restricted flag", () => {
    const canChange = canConfigureProperty(teammate, property);
    expect(canChange).toBe(false);
    expect(ownerOnlyValue(true, false, canChange)).toBe(true);
    expect(ownerOnlyValue(false, true, canChange)).toBe(false);
  });

  it("persists the proposed value for the owner", () => {
    const canChange = canConfigureProperty(owner, property);
    expect(ownerOnlyValue(true, false, canChange)).toBe(false);
    expect(ownerOnlyValue(false, true, canChange)).toBe(true);
  });

  it("does not let a partner_admin persist those fields", () => {
    const canChange = canConfigureProperty(partnerAdmin, property);
    expect(canChange).toBe(false);
    expect(ownerOnlyValue(true, false, canChange)).toBe(true);
  });
});

describe("partner_admin ops (team / keys / refunds / widget)", () => {
  it("lets a partner_admin of that partner through canManageProperty", () => {
    expect(canManageProperty(partnerAdmin, property)).toBe(true);
    expect(canManageProperty(teammate, property)).toBe(false);
  });
});

describe("full access teammates", () => {
  const withFull = { ...property, fullAccess: [teammate.email] };

  it("can manage the hotel they were given full access on", () => {
    expect(canManageProperty(teammate, withFull)).toBe(true);
  });

  it("is not the owner, so they still cannot hand full access on", () => {
    expect(canOwnProperty(teammate, withFull)).toBe(false);
    expect(canGrantFullAccess(teammate, withFull)).toBe(false);
  });

  it("can change the booking-engine settings the owner can", () => {
    expect(canConfigureProperty(teammate, withFull)).toBe(true);
    expect(canConfigureProperty(owner, withFull)).toBe(true);
    expect(canConfigureProperty(superadmin, withFull)).toBe(true);
  });

  it("does not let another teammate, or a partner_admin, through that settings gate", () => {
    expect(canConfigureProperty({ email: "other@hotel.com", role: "member" }, withFull)).toBe(false);
    expect(canConfigureProperty(partnerAdmin, withFull)).toBe(false);
    expect(canConfigureProperty(teammate, property)).toBe(false);
  });

  it("only that teammate: another teammate on the same hotel stays ordinary", () => {
    expect(canManageProperty({ email: "other@hotel.com", role: "member" }, withFull)).toBe(false);
  });

  it("does not carry over to a different hotel", () => {
    expect(canManageProperty(teammate, property)).toBe(false);
  });

  it("cannot pass full access on, but the owner and partner admin can grant it", () => {
    expect(canGrantFullAccess(teammate, withFull)).toBe(false);
    expect(canGrantFullAccess(owner, withFull)).toBe(true);
    expect(canGrantFullAccess(partnerAdmin, withFull)).toBe(true);
    expect(canGrantFullAccess(otherPartnerAdmin, withFull)).toBe(false);
    expect(canGrantFullAccess(superadmin, withFull)).toBe(true);
  });
});
