/**
 * Self-hosted licence follow-ups (founder ruling 17/12/2026): on a self-hosted
 * copy the signed licence is the only source of technician seats, add-on reads
 * and base integration access. Entitlement rows, the trial and subscription
 * fields are editable by the client on their own server, so they are ignored.
 * Throwaway key pair per run; no real signing key exists in this repository.
 */
import { ascoraOwnerMayDispatch } from "@/lib/integrations/ascora/dispatch-gate";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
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

import { prisma } from "@/lib/prisma";
import {
  LICENCE_PREFIX,
  resetLicenceCache,
  setLicenceStatusOptionsForTest,
  type LicencePayload,
} from "../licence";
import {
  TechnicianSeatLimitReached,
  assertTechnicianSeatAvailable,
  isTrialSeatLocked,
  technicianSeatUsage,
} from "@/lib/billing/technician-seats";
import { requireAddon } from "@/lib/entitlements/require-addon";
import {
  businessOwnerHasPaidHistory,
  checkIntegrationAccess,
  decideIntegrationWork,
} from "@/lib/integrations/subscription-guard";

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
