import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  GRACE_DAYS,
  LICENCE_PREFIX,
  RECHECK_INTERVAL_MS,
  evaluateLicence,
  getLicenceStatus,
  isAllowedWhenReadOnly,
  resetLicenceCache,
  type LicencePayload,
} from "../licence";
import { licenceReadOnlyResponse } from "../proxy-gate";

// Throwaway key pair, generated per test run. No real signing key exists in
// this repository; the real private key is held by the owner only.
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const other = generateKeyPairSync("ed25519");

const DAY = 24 * 60 * 60 * 1000;

function issue(payload: LicencePayload, key: KeyObject = privateKey): string {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signed = `${LICENCE_PREFIX}.${body}`;
  const sig = sign(null, Buffer.from(signed), key).toString("base64url");
  return `${signed}.${sig}`;
}

const payload: LicencePayload = {
  licenceId: "lic_test_0001",
  businessName: "Example Restorations Pty Ltd",
  seats: 5,
  expiresAt: "2027-06-30T23:59:59.000Z",
  plan: "standard",
};
const expiry = new Date(payload.expiresAt).getTime();

describe("evaluateLicence", () => {
  it("accepts a correctly signed, current licence", () => {
    const s = evaluateLicence(issue(payload), publicKey, new Date(expiry - DAY));
    expect(s.state).toBe("valid");
    expect(s.writable).toBe(true);
    expect(s.licence?.businessName).toBe(payload.businessName);
  });

  it("rejects a licence whose details were changed after signing", () => {
    const [prefix, , sig] = issue(payload).split(".");
    const forged = Buffer.from(
      JSON.stringify({ ...payload, seats: 500, expiresAt: "2099-01-01T00:00:00.000Z" }),
    ).toString("base64url");
    const s = evaluateLicence(`${prefix}.${forged}.${sig}`, publicKey, new Date(expiry - DAY));
    expect(s.state).toBe("read_only");
    expect(s.writable).toBe(false);
    expect(s.message).toMatch(/could not be verified/);
  });

  it("rejects a licence signed by any other key", () => {
    const s = evaluateLicence(issue(payload, other.privateKey), publicKey, new Date(expiry - DAY));
    expect(s.state).toBe("read_only");
  });

  it("gives 14 days' grace after expiry, still writable, with a reminder", () => {
    const s = evaluateLicence(issue(payload), publicKey, new Date(expiry + 3 * DAY));
    expect(s.state).toBe("grace");
    expect(s.writable).toBe(true);
    expect(s.graceDaysLeft).toBe(GRACE_DAYS - 3);
    expect(s.message).toMatch(/Renew within 11 days/);
  });

  it("goes read-only after the grace period, never locking data away", () => {
    const s = evaluateLicence(issue(payload), publicKey, new Date(expiry + (GRACE_DAYS + 1) * DAY));
    expect(s.state).toBe("read_only");
    expect(s.writable).toBe(false);
    expect(s.message).toMatch(/view, print and export/);
  });

  it("explains a missing licence clearly", () => {
    const s = evaluateLicence("", publicKey);
    expect(s.state).toBe("read_only");
    expect(s.message).toMatch(/RESTOREASSIST_LICENCE/);
  });

  it("is read-only with a clear reason when no public key is configured", () => {
    const s = evaluateLicence(issue(payload), null);
    expect(s.state).toBe("read_only");
    expect(s.message).toMatch(/not configured/);
  });

  it.each([
    ["an empty plan", { plan: "" }],
    ["a seat count too large to be exact", { seats: Number.MAX_SAFE_INTEGER + 2 }],
    ["one add-on listed twice", {
      addons: [
        { sku: "BOOKKEEPING", expiresAt: "2027-01-01T00:00:00.000Z" },
        { sku: "BOOKKEEPING", expiresAt: "2020-01-01T00:00:00.000Z" },
      ],
    }],
  ])("rejects a signed licence with %s", (_name, change) => {
    expect(evaluateLicence(issue({ ...payload, ...change }), publicKey, new Date(expiry - DAY)).state).toBe("read_only");
  });

  it("rejects malformed input without throwing", () => {
    for (const bad of ["RA1", "RA2.a.b", "RA1.!!!.???", "x.y.z.w"]) {
      expect(evaluateLicence(bad, publicKey).state).toBe("read_only");
    }
  });
});

describe("getLicenceStatus", () => {
  beforeEach(() => resetLicenceCache());
  afterEach(() => vi.unstubAllEnvs());

  it("never applies to the shared deployment", () => {
    const s = getLicenceStatus({ selfHosted: undefined, publicKey: null });
    expect(s.writable).toBe(true);
  });

  it("reads SELF_HOSTED and RESTOREASSIST_LICENCE from the server settings by default", () => {
    vi.stubEnv("SELF_HOSTED", undefined);
    expect(getLicenceStatus({ publicKey }).writable).toBe(true);

    vi.stubEnv("SELF_HOSTED", "true");
    vi.stubEnv("RESTOREASSIST_LICENCE", undefined);
    const now = new Date(expiry - DAY);
    expect(getLicenceStatus({ publicKey, now }).state).toBe("read_only");

    resetLicenceCache();
    vi.stubEnv("RESTOREASSIST_LICENCE", issue(payload));
    const s = getLicenceStatus({ publicKey, now });
    expect(s.state).toBe("valid");
    expect(s.licence?.licenceId).toBe(payload.licenceId);
  });

  it("re-checks at most once a day on a self-hosted copy", () => {
    const env = { selfHosted: "true", licence: issue(payload) };
    const first = new Date(expiry - DAY / 2);
    expect(getLicenceStatus({ ...env, now: first, publicKey }).state).toBe("valid");
    // Within 24 hours the cached result stands even though the licence has now expired.
    const sameDay = new Date(first.getTime() + RECHECK_INTERVAL_MS - 1);
    expect(getLicenceStatus({ ...env, now: sameDay, publicKey }).state).toBe("valid");
    // After 24 hours it is checked again.
    const nextDay = new Date(expiry + (GRACE_DAYS + 2) * DAY);
    expect(getLicenceStatus({ ...env, now: nextDay, publicKey }).state).toBe("read_only");
  });
});

describe("read-only gate", () => {
  beforeEach(() => resetLicenceCache());

  it("always lets reads, sign-in and exports through", () => {
    expect(isAllowedWhenReadOnly("GET", "/api/inspections")).toBe(true);
    expect(isAllowedWhenReadOnly("POST", "/api/auth/callback/credentials")).toBe(true);
    expect(isAllowedWhenReadOnly("GET", "/api/reports/abc/export-excel")).toBe(true);
    expect(isAllowedWhenReadOnly("POST", "/api/analytics/export")).toBe(true);
  });

  it("refuses new work once read-only", () => {
    expect(isAllowedWhenReadOnly("POST", "/api/inspections")).toBe(false);
    expect(isAllowedWhenReadOnly("DELETE", "/api/inspections/abc")).toBe(false);
    // "export" in an address opens nothing by itself: each route is listed.
    expect(isAllowedWhenReadOnly("POST", "/api/inspections/abc/export")).toBe(false);
    expect(isAllowedWhenReadOnly("DELETE", "/api/export/settings")).toBe(false);
  });

  it("proxy returns 403 for a write on an unlicensed self-hosted copy, and nothing on the shared deployment", async () => {
    const selfHosted = { selfHosted: "true", licence: undefined };
    const blocked = licenceReadOnlyResponse("POST", "/api/inspections", selfHosted);
    expect(blocked?.status).toBe(403);
    const body = await blocked!.json();
    expect(body.error.code).toBe("LICENCE_READ_ONLY");

    resetLicenceCache();
    expect(licenceReadOnlyResponse("POST", "/api/inspections", { selfHosted: undefined })).toBeNull();
    resetLicenceCache();
    expect(licenceReadOnlyResponse("GET", "/api/inspections", selfHosted)).toBeNull();
  });
});
