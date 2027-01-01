/** The offline licence on a self-hosted copy. Each part keeps its own key pair and set-up. */
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({
  prisma: {
    $queryRaw: vi.fn(async () => []),
    featureEntitlement: { findUnique: vi.fn(), upsert: vi.fn() },
    organization: { findUnique: vi.fn(async () => ({ ownerId: "owner_1" })) },
    user: { findUnique: vi.fn(), count: vi.fn() },
    userInvite: { count: vi.fn() },
    workspace: {
      findFirst: vi.fn(async () => ({ id: "ws_1", name: "WS" })),
      findUnique: vi.fn(async () => ({
        status: "READY",
        owner: { subscriptionStatus: "ACTIVE", trialEndsAt: null },
      })),
    },
  },
}));
// The seat check locks the organisation row with Prisma.sql; the lock itself is
// mocked ($queryRaw), so only the tag function is needed here.
vi.mock("@prisma/client", () => ({ Prisma: { sql: (...parts: unknown[]) => parts } }));
vi.mock("@/lib/organization-credits", () => ({
  getOrganizationOwner: vi.fn(async () => "owner_1"),
  getResourceTenantOwner: vi.fn(async () => "owner_1"),
}));
vi.mock("@/lib/integrations/dev-mode", () => ({ isIntegrationDevMode: () => process.env.INTEGRATION_DEV_MODE === "true" }));

import { GRACE_DAYS, LICENCE_PREFIX, RECHECK_INTERVAL_MS, evaluateLicence, getLicenceStatus, isAllowedWhenReadOnly, resetLicenceCache, type LicencePayload, licenceAddonAccess, setLicenceStatusOptionsForTest, READ_ONLY_ALLOWED_CRONS } from "../licence";
import { licenceReadOnlyResponse } from "../proxy-gate";
import { prisma } from "@/lib/prisma";
import { requireAddonForWorkspace, requireAddon } from "@/lib/entitlements/require-addon";
import { ascoraOwnerMayDispatch } from "@/lib/integrations/ascora/dispatch-gate";
import { TechnicianSeatLimitReached, assertTechnicianSeatAvailable, isTrialSeatLocked, technicianSeatUsage } from "@/lib/billing/technician-seats";
import { businessOwnerHasPaidHistory, checkIntegrationAccess, decideIntegrationWork } from "@/lib/integrations/subscription-guard";

describe("the licence", () => {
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
});

/**
 * Self-hosted add-on entitlements (founder ruling 17/12/2026: $99/month licence,
 * each add-on a fixed monthly price). On a self-hosted copy the signed licence
 * is the only source of add-on entitlement; the shared deployment keeps reading
 * FeatureEntitlement rows. Throwaway key pair per run; no real signing key exists
 * in this repository.
 */
describe("add-ons", () => {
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
});

/**
 * Self-hosted licence follow-ups (founder ruling 17/12/2026): on a self-hosted
 * copy the signed licence is the only source of technician seats, add-on reads
 * and base integration access. Entitlement rows, the trial and subscription
 * fields are editable by the client on their own server, so they are ignored.
 * Throwaway key pair per run; no real signing key exists in this repository.
 */
describe("seats, add-on reads and integrations", () => {
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const other = generateKeyPairSync("ed25519");

function issue(payload: LicencePayload, key: KeyObject = privateKey): string {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signed = `${LICENCE_PREFIX}.${body}`;
  const sig = sign(null, Buffer.from(signed), key).toString("base64url");
  return `${signed}.${sig}`;
}

const base: LicencePayload = {
  licenceId: "lic_test_followups",
  businessName: "Example Restorations Pty Ltd",
  seats: 3,
  expiresAt: "2027-06-30T23:59:59.000Z",
  plan: "standard",
  addons: [{ sku: "BOOKKEEPING", expiresAt: "2027-01-31T23:59:59.000Z" }],
};
const IN_TERM = new Date("2026-12-20T00:00:00Z");
const AFTER_LICENCE = new Date("2027-08-01T00:00:00Z");
const ADDON_LAPSED = new Date("2027-03-01T00:00:00Z"); // add-on past its 14-day grace

const p = prisma as unknown as {
  featureEntitlement: { findUnique: ReturnType<typeof vi.fn>; upsert: ReturnType<typeof vi.fn> };
  user: { findUnique: ReturnType<typeof vi.fn>; count: ReturnType<typeof vi.fn> };
  userInvite: { count: ReturnType<typeof vi.fn> };
};

function selfHosted(licence: string, now: Date) {
  setLicenceStatusOptionsForTest({ selfHosted: "true", licence, publicKey, now });
}
function technicians(members: number, invites = 0) {
  p.user.count.mockResolvedValue(members);
  p.userInvite.count.mockResolvedValue(invites);
}

beforeEach(() => {
  vi.clearAllMocks();
  resetLicenceCache();
  // A generous seat row and an ACTIVE paid owner exist on every test: the shared
  // deployment would honour them. A self-hosted copy must not.
  p.featureEntitlement.findUnique.mockResolvedValue({
    id: "fe_1",
    active: true,
    seats: 50,
    stripePriceId: "price_paid",
  });
  p.user.findUnique.mockResolvedValue({
    id: "owner_1",
    role: "ADMIN",
    organization: null,
    subscriptionStatus: "ACTIVE",
    subscriptionPlan: "monthly",
    subscriptionEndsAt: null,
    trialEndsAt: null,
    lifetimeAccess: true,
    subscriptionId: "sub_1",
    createdAt: new Date("2026-01-01T00:00:00Z"),
  });
});
afterEach(() => {
  setLicenceStatusOptionsForTest(null);
  resetLicenceCache();
});

describe("1. technician seats come from the licence", () => {
  it("counts the licence's seats, not the 50-seat entitlement row", async () => {
    selfHosted(issue(base), IN_TERM);
    technicians(2);
    const usage = await technicianSeatUsage(prisma as never, "org_1");
    expect(usage).toEqual({ purchased: 3, free: 0, used: 2, unlimited: false });
  });

  it("refuses the technician that would exceed the licence, with a plain licence message", async () => {
    selfHosted(issue(base), IN_TERM);
    technicians(2, 1);
    const err = await assertTechnicianSeatAvailable(prisma as never, "org_1").catch((e) => e);
    expect(err).toBeInstanceOf(TechnicianSeatLimitReached);
    expect(err.message).toMatch(/licence covers 3 field technician seats/);
    expect(err.message).not.toMatch(/Add-ons page/);
    // No trial-seat marker is written on a self-hosted copy.
    expect(p.featureEntitlement.upsert).not.toHaveBeenCalled();
  });

  it("allows a technician while seats remain", async () => {
    selfHosted(issue(base), IN_TERM);
    technicians(1, 1);
    await expect(assertTechnicianSeatAvailable(prisma as never, "org_1")).resolves.toBeUndefined();
  });

  it("gives a tampered licence no seats", async () => {
    selfHosted(issue({ ...base, seats: 99 }, other.privateKey), IN_TERM);
    technicians(0);
    expect((await technicianSeatUsage(prisma as never, "org_1")).purchased).toBe(0);
    await expect(assertTechnicianSeatAvailable(prisma as never, "org_1")).rejects.toBeInstanceOf(
      TechnicianSeatLimitReached,
    );
  });

  it("gives an expired licence no seats", async () => {
    selfHosted(issue(base), AFTER_LICENCE);
    technicians(0);
    expect((await technicianSeatUsage(prisma as never, "org_1")).purchased).toBe(0);
  });

  it("never reports a trial-seat lock on a self-hosted copy", async () => {
    selfHosted(issue(base), IN_TERM);
    p.featureEntitlement.findUnique.mockResolvedValue({
      active: false,
      seats: 0,
      stripePriceId: "trial-seat",
    });
    p.user.findUnique.mockResolvedValue({
      subscriptionStatus: "CANCELED",
      trialEndsAt: null,
      createdAt: new Date("2026-01-01T00:00:00Z"),
    });
    expect(await isTrialSeatLocked(prisma as never, "org_1")).toBe(false);
  });
});

describe("3. reads and exports of a lapsed add-on stay open", () => {
  it("lets requireAddon read a lapsed add-on and refuses new work", async () => {
    selfHosted(issue(base), ADDON_LAPSED);
    expect((await requireAddon("owner_1", "BOOKKEEPING", { access: "pack_content" })).allowed).toBe(true);
    expect((await requireAddon("owner_1", "BOOKKEEPING", { access: "new_work" })).allowed).toBe(false);
  });

  it("still refuses reads of an add-on the licence never carried", async () => {
    selfHosted(issue(base), IN_TERM);
    expect((await requireAddon("owner_1", "VOICE", { access: "pack_content" })).allowed).toBe(false);
  });

  it.each([
    ["ended past grace", (): string => issue(base), AFTER_LICENCE],
    ["missing", (): string => "", IN_TERM],
    ["changed", (): string => `${issue(base)}x`, IN_TERM],
  ])("lists what a connection brought in, and nothing new (licence %s)", async (_name, licence, now) => {
    selfHosted(licence(), now);
    expect((await checkIntegrationAccess("owner_1", "XERO", "saved_records")).isAllowed).toBe(true);
    expect((await checkIntegrationAccess("owner_1", "XERO", "new_work")).isAllowed).toBe(false);
    expect((await checkIntegrationAccess("owner_1", "XERO")).isAllowed).toBe(false);
    expect((await requireAddon("owner_1", "VOICE", { access: "new_work" })).allowed).toBe(false);
  });

  it("keeps paid pack material closed on a copy with no licence", async () => {
    selfHosted("", IN_TERM);
    expect((await requireAddon("owner_1", "BOOKKEEPING", { access: "pack_content" })).allowed).toBe(false);
  });

  /**
   * What every add-on check guards, by file. The type checker makes a caller
   * choose; this makes a new or changed choice visible in review.
   */
  it("every add-on check says what it guards, and only the homeowner pages ask for less than new work", () => {
    const found: Record<string, string[]> = {};
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) {
          if (name !== "__tests__") walk(full);
        } else if (/\.tsx?$/.test(name) && !full.endsWith(join("entitlements", "require-addon.ts"))) {
          const src = readFileSync(full, "utf8");
          if (!/(requireAddon\w*|isAddonEntitled\w*)\(/.test(src)) continue;
          const file = full.slice(process.cwd().length + 1).split("\\").join("/");
          found[file] = [...src.matchAll(/access: "(new_work|pack_content)"/g)].map((m) => m[1]);
        }
      }
    };
    walk(join(process.cwd(), "app"));
    walk(join(process.cwd(), "lib"));
    expect(Object.keys(found).length).toBeGreaterThan(12);
    const lessThanNewWork = Object.entries(found).filter(([, kinds]) => kinds.some((k) => k !== "new_work"));
    expect(Object.fromEntries(lessThanNewWork)).toEqual({
      "app/portal/[token]/page.tsx": ["pack_content"],
      "app/portal/[token]/learn/page.tsx": ["pack_content"],
    });
  });
});

describe("4. integration access follows the licence", () => {
  it("allows integrations on a valid licence", async () => {
    selfHosted(issue(base), IN_TERM);
    const access = await checkIntegrationAccess("owner_1", "XERO");
    expect(access.isAllowed).toBe(true);
    expect(access.subscriptionStatus).toBe("LICENCE");
  });

  it("refuses integrations on an expired licence, even with lifetime access on the billing record", async () => {
    selfHosted(issue(base), AFTER_LICENCE);
    const access = await checkIntegrationAccess("owner_1", "XERO");
    expect(access.isAllowed).toBe(false);
    expect(access.error).toMatch(/read-only/);
  });

  it("refuses integrations on a tampered licence", async () => {
    selfHosted(issue(base, other.privateKey), IN_TERM);
    expect((await checkIntegrationAccess("owner_1", "XERO")).isAllowed).toBe(false);
  });

  it("stops background work on an expired licence, whatever the paid history says", async () => {
    selfHosted(issue(base), AFTER_LICENCE);
    const decision = await decideIntegrationWork({
      id: "int_1",
      userId: "owner_1",
      provider: "XERO",
      workspaceId: "ws_1",
    });
    expect(decision.allowed).toBe(false);
  });

  // The owner row in this file is paid, ACTIVE and lifetime on every test.
  it("paid history from the shared deployment never dispatches Ascora work", async () => {
    const row = { id: "asc_1", userId: "owner_1" };
    vi.spyOn(console, "warn").mockImplementation(() => {});
    selfHosted(issue(base), IN_TERM);
    expect(await businessOwnerHasPaidHistory("owner_1")).toBe(false);
    expect(await ascoraOwnerMayDispatch(row, "test")).toBe(false); // never carried Service CRM
    selfHosted(issue(base), AFTER_LICENCE);
    expect(await ascoraOwnerMayDispatch(row, "test")).toBe(false);
    setLicenceStatusOptionsForTest({ selfHosted: "false" });
    expect(await ascoraOwnerMayDispatch(row, "test")).toBe(true);
  });

  it("development mode does not replace the licence", async () => {
    vi.stubEnv("INTEGRATION_DEV_MODE", "true");
    try {
      selfHosted(issue(base), AFTER_LICENCE);
      expect((await checkIntegrationAccess("owner_1", "XERO")).isAllowed).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
});

/**
 * Founder ruling 17/12/2026: an unpaid licence gets 14 days' grace, then the
 * copy is read-only, and export is always allowed. An export that answers a
 * POST looks like a write to the proxy, so each one has to be on the allow-list
 * in lib/licence/licence.ts.
 *
 * This test walks every route file. A non-GET handler that could answer a file
 * must be allowed, or be listed in NOT_AN_EXPORT with the reason. A new export
 * that is neither fails here instead of failing for a client who cannot get
 * their own data out.
 */
describe("read-only exports", () => {
const APP = join(process.cwd(), "app");

/** Could answer a file but is new work, an import or not a file. Keyed "METHOD /api/path". */
const NOT_AN_EXPORT: Record<string, string> = {
  "POST /api/claims/analyze-batch": "import: reads claim PDFs with AI and saves the results",
  "POST /api/claims/drive-folders": "import: browses Google Drive to choose claim PDFs",
  "POST /api/claims/list-files": "import: lists the Google Drive PDFs to bring in",
  "POST /api/elevenlabs/sfx": "new work: pays for a generated sound",
  "POST /api/elevenlabs/voice": "new work: pays for generated speech",
  "POST /api/inspections/[id]/evidence/batch": "new work: uploads evidence",
  "POST /api/inspections/[id]/generate-scope": "new work: AI writes a scope and saves it",
  "POST /api/inspections/[id]/sketches/underlay": "new work: uploads a floor-plan underlay",
  "DELETE /api/inspections/[id]/sketches/underlay": "a delete",
  "DELETE /api/leads/[id]": "a delete; the bare response is an empty 204",
  "PATCH /api/leads/[id]": "an edit; the bare response belongs to the DELETE beside it",
  "POST /api/live-teacher/turn": "new work: a paid AI conversation turn",
  "POST /api/margot/voice": "new work: a paid AI voice reply",
  "POST /api/mcp": "public product answers for AI assistants; no sign-in and no client records",
  "POST /api/properties/scrape": "import: fetches a listing floor plan",
  "POST /api/pulse/unsubscribe": "a homeowner opting out; answers a web page, not a file",
  "POST /api/reports/parse-pdf": "import: reads an uploaded PDF",
  "POST /api/reports/upload": "import: creates a report from an uploaded PDF",
  "POST /api/self-host/beacon": "RestoreAssist's side only; the bare response is an empty 204",
  "POST /api/test/sketch-pdf-embed": "test helper, never reached by a client",
  "POST /api/trial-feedback": "feedback on RestoreAssist's own trial; answers a redirect, not a file",
};

const WRITE_METHODS = ["POST", "PUT", "PATCH", "DELETE"];
const FILE_REPLY =
  /Content-Disposition|application\/(pdf|zip|octet-stream)|spreadsheetml|text\/(csv|markdown|html)|new (Next)?Response\(/;
const EXPORT_NAME = /export|download|pdf|excel|print|csv|zip|archive|backup|-pack$/;

interface Handler {
  key: string;
  method: string;
  path: string;
  source: string;
}

function routeFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "__tests__" ? [] : routeFiles(full);
    return /^route\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

const handlers: Handler[] = routeFiles(join(APP, "api")).flatMap((file) => {
  const source = readFileSync(file, "utf8");
  const path = `/${relative(APP, file).split(sep).slice(0, -1).join("/")}`;
  return WRITE_METHODS.filter((method) =>
    new RegExp(
      `export\\s+(async\\s+function|function|const)\\s+${method}\\b|export\\s*\\{[^}]*\\b${method}\\b`,
    ).test(source),
  ).map((method) => ({ key: `${method} ${path}`, method, path, source }));
});

/** A real request path for a route pattern. */
const concrete = (path: string) => path.replace(/\[[^\]]+\]/g, "cmabc123");
const allowed = (h: { method: string; path: string }) =>
  isAllowedWhenReadOnly(h.method, concrete(h.path));
const candidates = handlers.filter((h) => FILE_REPLY.test(h.source) || EXPORT_NAME.test(h.path));

/** Every export that answers a POST today. */
const EXPORTS = [
  "POST /api/analytics/export",
  "POST /api/inspections/[id]/dispute-pack",
  "POST /api/inspections/[id]/sketches/pdf",
  "POST /api/inspections/[id]/sketches/scope-export",
  "POST /api/inspections/[id]/sketches/scope-narrative",
  "POST /api/reports/[id]/generate-detailed",
  "POST /api/reports/bulk-export-excel",
  "POST /api/reports/bulk-export-excel-list",
  "POST /api/reports/bulk-export-zip",
];

describe("read-only mode never blocks an export", () => {
  it("finds the route files (a walk that found nothing would pass everything)", () => {
    expect(handlers.length).toBeGreaterThan(200);
    const found = new Set(candidates.map((h) => h.key));
    for (const key of EXPORTS) expect(found, key).toContain(key);
  });

  it.each(EXPORTS)("allows %s", (key) => {
    const [method, path] = key.split(" ");
    expect(isAllowedWhenReadOnly(method, concrete(path))).toBe(true);
  });

  it("every non-GET handler that could answer a file is allowed or has a reason", () => {
    const missed = candidates
      .filter((h) => !allowed(h) && !(h.key in NOT_AN_EXPORT))
      .map((h) => h.key);
    expect(
      missed,
      "add an export to READ_ONLY_ALLOWED_ROUTES in lib/licence/licence.ts, or give the reason it is not one in NOT_AN_EXPORT",
    ).toEqual([]);
  });

  it("every exclusion names a real handler that is still refused", () => {
    const byKey = new Map(handlers.map((h) => [h.key, h]));
    for (const key of Object.keys(NOT_AN_EXPORT)) {
      const handler = byKey.get(key);
      expect(handler, `${key} no longer exists`).toBeDefined();
      expect(allowed(handler!), `${key} is excluded but allowed`).toBe(false);
    }
  });

  it("an allowed export writes nothing to the database", () => {
    for (const h of handlers.filter((x) => EXPORTS.includes(x.key))) {
      expect(h.source, h.key).not.toMatch(
        /\b(prisma|tx|db)(\s+as\s+any\))?\s*\.\w+\s*\.(create|update|upsert|delete)(Many)?\(/,
      );
    }
  });
});

describe("scheduled jobs in read-only mode", () => {
  /** Jobs that bring in, send or make something: refused once the licence has ended. */
  const REFUSED = [
    "advance-workflows", "backfill-progress", "board-meeting", "brand-ambassador", "cron-watchdog",
    "dead-letter-review", "design-system-onboarding", "dr-nrpg-liveness",
    "founding-trial", "founding-trial-owed", "ingest-standards",
    "override-governance", "pricing-setup-reminders", "process-emails", "provision-tenant-db",
    "pulse-digest", "reconcile-stripe", "retry-failed-webhooks", "scout", "sync-ascora-historical",
    "sync-ascora-labour", "sync-invoices", "sync-qbo-myob-payments", "sync-xero-payments",
    "trial-reminders", "winback",
  ];

  it("every job is either housekeeping or refused, and none is in both lists", () => {
    const jobs = routeFiles(join(APP, "api", "cron")).map((f) =>
      relative(join(APP, "api", "cron"), f).split(sep).slice(0, -1).join("/"),
    );
    expect([...READ_ONLY_ALLOWED_CRONS, ...REFUSED].sort()).toEqual(jobs.sort());
  });

  it("the gate answers as listed, whatever the method", () => {
    for (const method of ["GET", "POST"]) {
      for (const job of REFUSED) expect(isAllowedWhenReadOnly(method, `/api/cron/${job}`), job).toBe(false);
      for (const job of READ_ONLY_ALLOWED_CRONS) {
        expect(isAllowedWhenReadOnly(method, `/api/cron/${job}`), job).toBe(true);
      }
    }
  });
});

describe("an export is never refused for want of a plan", () => {
  const all = routeFiles(join(APP, "api")).map((file) => ({
    path: `/${relative(APP, file).split(sep).slice(0, -1).join("/")}`,
    source: readFileSync(file, "utf8"),
  }));
  /** Takes a file, but the request itself is new work. */
  const NEW_WORK = new Set([
    "/api/claims/analyze-batch",
    "/api/elevenlabs/sfx",
    "/api/elevenlabs/voice",
    "/api/reports/upload",
    "/api/reports/parse-pdf",
    "/api/live-teacher/turn",
    "/api/margot/voice",
    "/api/inspections/[id]/generate-scope",
  ]);
  const gated = /\b(hasActiveSubscription|requireActiveSubscription|isEffectivePlanCurrent|requirePaidBasePlan)\(/;

  it("every route that answers a file uses mayExport, or no plan check", () => {
    const files = all.filter((r) => FILE_REPLY.test(r.source) || EXPORT_NAME.test(r.path));
    expect(files.length).toBeGreaterThan(20);
    const wrong = files.filter((r) => gated.test(r.source) && !NEW_WORK.has(r.path)).map((r) => r.path);
    expect(wrong, "call mayExport (lib/billing/subscription-gate.ts) instead").toEqual([]);
  });

  it("the three plan-checked exports call it", () => {
    for (const path of [
      "/api/reports/[id]/download",
      "/api/reports/[id]/generate-forensic-pdf",
      "/api/reports/bulk-export-zip",
    ]) {
      expect(all.find((r) => r.path === path)?.source, path).toContain("await mayExport(");
    }
  });
});

describe("read-only mode lets the verified Stripe webhooks through", () => {
  const WEBHOOKS = ["/api/webhooks/stripe", "/api/webhooks/stripe-connect"];

  it.each(WEBHOOKS)("allows POST %s, which checks Stripe's signature itself", (path) => {
    expect(isAllowedWhenReadOnly("POST", path)).toBe(true);
    const source = handlers.find((h) => h.key === `POST ${path}`)?.source ?? "";
    expect(source).toContain("stripe.webhooks.constructEvent(");
  });

  it("opens no other webhook, and no path beside or below these two", () => {
    for (const h of handlers.filter((x) => x.path.startsWith("/api/webhooks/"))) {
      expect(allowed(h), h.key).toBe(WEBHOOKS.includes(h.path));
    }
    for (const path of ["/api/webhooks/stripe/x", "/api/webhooks/stripe-other", "/x/api/webhooks/stripe"]) {
      expect(isAllowedWhenReadOnly("POST", path), path).toBe(false);
    }
    expect(isAllowedWhenReadOnly("DELETE", "/api/webhooks/stripe")).toBe(false);
  });
});

describe("the allow-list stays narrow", () => {
  beforeEach(() => resetLicenceCache());

  it("refuses the writes beside each export", () => {
    for (const [method, path] of [
      ["POST", "/api/inspections"],
      ["PATCH", "/api/inspections/cmabc123"],
      ["POST", "/api/inspections/cmabc123/sketches"],
      ["POST", "/api/inspections/cmabc123/handover"],
      ["DELETE", "/api/inspections/cmabc123/dispute-pack"],
      ["PUT", "/api/reports/cmabc123"],
      ["POST", "/api/reports/bulk-delete"],
      ["POST", "/api/reports/bulk-export-excel/extra"],
      ["POST", "/api/reports/a/b/generate-detailed"],
    ]) {
      expect(isAllowedWhenReadOnly(method, path), `${method} ${path}`).toBe(false);
    }
  });

  it("holds at the proxy on an unlicensed self-hosted copy", () => {
    const unpaid = { selfHosted: "true", licence: undefined };
    const status = (path: string) => {
      resetLicenceCache();
      return licenceReadOnlyResponse("POST", path, unpaid)?.status ?? null;
    };
    expect(status("/api/reports/bulk-export-excel")).toBeNull();
    expect(status("/api/inspections/cmabc123/sketches/pdf")).toBeNull();
    expect(status("/api/webhooks/stripe-connect")).toBeNull();
    expect(status("/api/inspections")).toBe(403);
  });
});
});
