import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    featureEntitlement: { findMany: vi.fn() },
    user: { findUnique: vi.fn().mockResolvedValue({ organizationId: "org1" }) },
    // Trial full plan (founder ruling 30/11/2026): the catalogue reads the
    // workspace owner's plan. Default: a paid (non-trial) owner, set below.
    workspace: { findUnique: vi.fn() },
  },
}));
vi.mock("@/lib/billing/technician-seats", () => ({
  technicianSeatUsage: vi.fn().mockResolvedValue({ purchased: 2, used: 1 }),
}));
vi.mock("@/lib/workspace/provider-connections", () => ({
  getWorkspaceForUser: vi.fn(),
}));
// RA-8665: the rule checkout itself calls. A pack follows getWorkspaceForUser
// (as the real rule does); a seat follows `seatAnswer`, which a test can set.
const seatRule = vi.hoisted(() => ({ seatAnswer: true }));
vi.mock("@/lib/billing/addon-checkout-workspace", async () => {
  const { getWorkspaceForUser } = await import("@/lib/workspace/provider-connections");
  return {
    addonCheckoutHasWorkspace: vi.fn(async (userId: string, perSeat: boolean) =>
      perSeat ? seatRule.seatAnswer : (await getWorkspaceForUser(userId)) !== null,
    ),
  };
});
// RA-7893: "owned" is read from the business owner's workspace.
vi.mock("@/lib/entitlements", () => ({
  getEntitlementWorkspaceForUser: vi.fn(),
}));
// RA-8466: who may buy follows refuseNonOwner's owner lookup.
vi.mock("@/lib/organization-credits", () => ({
  getOrganizationOwner: vi.fn(),
}));

import { generateKeyPairSync, sign } from "node:crypto";
import { afterEach } from "vitest";
import { GET } from "../route";
import { getServerSession } from "next-auth";
import { prisma } from "@/lib/prisma";
import { getEntitlementWorkspaceForUser } from "@/lib/entitlements";
import {
  LICENCE_PREFIX,
  resetLicenceCache,
  setLicenceStatusOptionsForTest,
  type LicencePayload,
} from "@/lib/licence/licence";

/**
 * Self-hosted copy (founder ruling 17/12/2026): the catalogue shows ownership
 * from the signed licence, the same source the add-on gate reads there, never
 * from entitlement rows the client could edit on their own server.
 * Throwaway key pair per run.
 */
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
function issue(payload: LicencePayload): string {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signed = `${LICENCE_PREFIX}.${body}`;
  return `${signed}.${sign(null, Buffer.from(signed), privateKey).toString("base64url")}`;
}
const licence = issue({
  licenceId: "lic_catalog",
  businessName: "Example Restorations Pty Ltd",
  seats: 2,
  expiresAt: "2027-06-30T23:59:59.000Z",
  plan: "standard",
  addons: [{ sku: "BOOKKEEPING", expiresAt: "2027-01-31T23:59:59.000Z" }],
});
const req = () =>
  new Request("http://localhost/api/addons/catalog") as unknown as Parameters<typeof GET>[0];

beforeEach(() => {
  vi.clearAllMocks();
  resetLicenceCache();
  (getServerSession as ReturnType<typeof vi.fn>).mockResolvedValue({ user: { id: "u1" } });
  (getEntitlementWorkspaceForUser as ReturnType<typeof vi.fn>).mockResolvedValue({ id: "ws1", name: "WS" });
  // Every pack has an ACTIVE row: the shared deployment would show them all owned.
  (prisma.featureEntitlement.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
    { sku: "VOICE" },
    { sku: "BOOKKEEPING" },
  ]);
  (prisma.workspace.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
    status: "READY",
    owner: { subscriptionStatus: "ACTIVE", trialEndsAt: null },
  });
});
afterEach(() => {
  setLicenceStatusOptionsForTest(null);
  resetLicenceCache();
});

describe("GET /api/addons/catalog on a self-hosted copy", () => {
  it("shows only the add-ons the licence carries as owned", async () => {
    setLicenceStatusOptionsForTest({
      selfHosted: "true",
      licence,
      publicKey,
      now: new Date("2026-12-20T00:00:00Z"),
    });
    const json = await (await GET(req())).json();
    expect(json.owned).toEqual(["BOOKKEEPING"]);
    expect(json.access.VOICE.holding).toBe("none");
    expect(json.access.BOOKKEEPING.holding).toBe("included");
  });

  it("shows nothing owned once the add-on has lapsed past grace", async () => {
    setLicenceStatusOptionsForTest({
      selfHosted: "true",
      licence,
      publicKey,
      now: new Date("2027-03-01T00:00:00Z"),
    });
    const json = await (await GET(req())).json();
    expect(json.owned).toEqual([]);
    expect(json.access.BOOKKEEPING).toMatchObject({ action: "none" });
    expect(json.access.BOOKKEEPING.reason).toContain("has ended");
    expect(json.access.VOICE.reason).toContain("Not part of your RestoreAssist licence");
  });

  it("keeps reading entitlement rows on the shared deployment", async () => {
    setLicenceStatusOptionsForTest({ selfHosted: undefined });
    const json = await (await GET(req())).json();
    expect(json.owned).toEqual(["VOICE", "BOOKKEEPING"]);
  });
});
