/**
 * Self-hosted add-on entitlements (founder ruling 17/12/2026: $99/month licence,
 * each add-on a fixed monthly price). On a self-hosted copy the signed licence
 * is the only source of add-on entitlement; the shared deployment keeps reading
 * FeatureEntitlement rows. Throwaway key pair per run; no real signing key exists
 * in this repository.
 */
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({
  prisma: {
    featureEntitlement: { findUnique: vi.fn() },
    user: { findUnique: vi.fn(async () => null) },
    workspace: {
      findFirst: vi.fn(),
      findUnique: vi.fn(async () => ({
        status: "READY",
        owner: { subscriptionStatus: "ACTIVE", trialEndsAt: null },
      })),
    },
  },
}));

import { prisma } from "@/lib/prisma";
import {
  GRACE_DAYS,
  LICENCE_PREFIX,
  evaluateLicence,
  licenceAddonAccess,
  resetLicenceCache,
  setLicenceStatusOptionsForTest,
  type LicencePayload,
} from "../licence";
import { requireAddonForWorkspace } from "@/lib/entitlements/require-addon";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const DAY = 24 * 60 * 60 * 1000;

function issue(payload: LicencePayload, key: KeyObject = privateKey): string {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signed = `${LICENCE_PREFIX}.${body}`;
  const sig = sign(null, Buffer.from(signed), key).toString("base64url");
  return `${signed}.${sig}`;
}

const base: LicencePayload = {
  licenceId: "lic_test_addons",
  businessName: "Example Restorations Pty Ltd",
  seats: 5,
  expiresAt: "2027-06-30T23:59:59.000Z",
  plan: "standard",
  addons: [{ sku: "BOOKKEEPING", expiresAt: "2027-01-31T23:59:59.000Z" }],
};
const addonExpiry = Date.parse("2027-01-31T23:59:59.000Z");
const mockEntitlement = prisma.featureEntitlement.findUnique as ReturnType<typeof vi.fn>;

function selfHosted(licence: string, now: Date) {
  setLicenceStatusOptionsForTest({ selfHosted: "true", licence, publicKey, now });
}

beforeEach(() => {
  vi.clearAllMocks();
  resetLicenceCache();
  // An ACTIVE entitlement row exists for every add-on: on the shared deployment
  // that grants it. A self-hosted copy must ignore it and read the licence.
  mockEntitlement.mockResolvedValue({ id: "fe_1", active: true });
});
afterEach(() => {
  setLicenceStatusOptionsForTest(null);
  resetLicenceCache();
});

describe("self-hosted add-on gate", () => {
  it("denies an add-on the licence does not carry, even with an entitlement row", async () => {
    selfHosted(issue(base), new Date("2026-12-20T00:00:00Z"));
    const gate = await requireAddonForWorkspace("ws_1", "VOICE", { access: "new_work" });
    expect(gate.allowed).toBe(false);
    if (!gate.allowed) expect(gate.response.status).toBe(402);
  });

  it("allows an add-on the licence carries", async () => {
    selfHosted(issue(base), new Date("2026-12-20T00:00:00Z"));
    const gate = await requireAddonForWorkspace("ws_1", "BOOKKEEPING", { access: "new_work" });
    expect(gate.allowed).toBe(true);
  });

  it("denies every add-on when the add-on list was tampered with", async () => {
    const good = issue(base);
    const [prefix, , sig] = good.split(".");
    const forged = Buffer.from(
      JSON.stringify({ ...base, addons: [...base.addons!, { sku: "VOICE", expiresAt: "2099-01-01T00:00:00.000Z" }] }),
    ).toString("base64url");
    selfHosted(`${prefix}.${forged}.${sig}`, new Date("2026-12-20T00:00:00Z"));
    expect((await requireAddonForWorkspace("ws_1", "VOICE", { access: "new_work" })).allowed).toBe(false);
    expect((await requireAddonForWorkspace("ws_1", "BOOKKEEPING", { access: "new_work" })).allowed).toBe(false);
  });

  it("keeps a lapsed add-on usable during grace, then read-only after it", async () => {
    selfHosted(issue(base), new Date(addonExpiry + (GRACE_DAYS - 1) * DAY));
    expect((await requireAddonForWorkspace("ws_1", "BOOKKEEPING", { access: "new_work" })).allowed).toBe(true);

    resetLicenceCache();
    selfHosted(issue(base), new Date(addonExpiry + (GRACE_DAYS + 1) * DAY));
    // New work under the add-on is refused...
    const write = await requireAddonForWorkspace("ws_1", "BOOKKEEPING", { access: "new_work" });
    expect(write.allowed).toBe(false);
    if (!write.allowed) expect(write.response.status).toBe(402);
    // ...but what it already holds can still be opened and exported.
    expect((await requireAddonForWorkspace("ws_1", "BOOKKEEPING", { access: "pack_content" })).allowed).toBe(true);
  });

  it("never grants a read of an add-on the licence never carried", async () => {
    selfHosted(issue(base), new Date("2026-12-20T00:00:00Z"));
    expect((await requireAddonForWorkspace("ws_1", "VOICE", { access: "pack_content" })).allowed).toBe(false);
  });

  it("shared deployment still reads the entitlement row", async () => {
    setLicenceStatusOptionsForTest({ selfHosted: "false" });
    expect((await requireAddonForWorkspace("ws_1", "VOICE", { access: "new_work" })).allowed).toBe(true);
    mockEntitlement.mockResolvedValue({ id: "fe_1", active: false });
    expect((await requireAddonForWorkspace("ws_1", "VOICE", { access: "new_work" })).allowed).toBe(false);
  });
});

describe("licence add-on payload", () => {
  it("rejects a malformed add-on list as a whole", () => {
    const status = evaluateLicence(
      issue({ ...base, addons: [{ sku: "BOOKKEEPING", expiresAt: "not a date" }] }),
      publicKey,
      new Date("2026-12-20T00:00:00Z"),
    );
    expect(status.state).toBe("read_only");
  });

  it("an add-on cannot outlive the licence itself", () => {
    const lic = issue({ ...base, addons: [{ sku: "VOICE", expiresAt: "2099-01-01T00:00:00.000Z" }] });
    const after = new Date(Date.parse(base.expiresAt) + (GRACE_DAYS + 1) * DAY);
    const status = evaluateLicence(lic, publicKey, after);
    expect(licenceAddonAccess(status, "VOICE", after)).toBe("read_only");
  });

  it("an older licence with no add-on list carries no add-ons", () => {
    const { addons: _omit, ...legacy } = base;
    const now = new Date("2026-12-20T00:00:00Z");
    const status = evaluateLicence(issue(legacy), publicKey, now);
    expect(status.state).toBe("valid");
    expect(licenceAddonAccess(status, "BOOKKEEPING", now)).toBe("absent");
  });
});
