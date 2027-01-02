/**
 * RA-8667 item 2: GET /api/addons/catalog while "Preview as customer" is on,
 * and proof that nobody else's reply changed.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

// RA-8845: this suite exercises the Floor Plan Underlay pack as it will work
// once a fetched listing plan can be saved. Both flag exports are set to that
// state together (never one without the other); the env switch still decides.
vi.mock("@/lib/sketch/underlay-import-flag", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("@/lib/sketch/underlay-import-flag")>();
  return {
    ...real,
    UNDERLAY_URL_SAVE_BUILT: true,
    isUnderlayUrlImportEnabled: () =>
      real.parseUnderlayUrlImportEnv(
        process.env.NEXT_PUBLIC_UNDERLAY_URL_IMPORT,
      ),
  };
});
import { NextRequest } from "next/server";

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
// Any prisma call not listed here throws, so a write could not pass unseen.
vi.mock("@/lib/prisma", () => ({
  prisma: {
    featureEntitlement: { findMany: vi.fn() },
    user: { findUnique: vi.fn() },
    // Trial full plan (founder ruling 30/11/2026): the catalogue reads the
    // workspace owner's plan (a paid owner here, set in beforeEach).
    workspace: { findUnique: vi.fn() },
  },
}));
vi.mock("@/lib/stripe", () => ({
  stripe: new Proxy({}, { get: () => { throw new Error("stripe reached"); } }),
}));
vi.mock("@/lib/billing/technician-seats", () => ({
  technicianSeats: vi.fn().mockResolvedValue({
    usage: { purchased: 999, free: 0, used: 3 },
    holding: { stripePriceId: "complimentary:founding-trial", stripeSubscriptionId: null },
  }),
}));
vi.mock("@/lib/billing/addon-checkout-workspace", () => ({
  addonCheckoutHasWorkspace: vi.fn().mockResolvedValue(true),
}));
vi.mock("@/lib/entitlements", () => ({
  getEntitlementWorkspaceForUser: vi.fn().mockResolvedValue({ id: "ws1", name: "W" }),
}));
vi.mock("@/lib/organization-credits", () => ({ getOrganizationOwner: vi.fn() }));

import { getServerSession } from "next-auth";
import { prisma } from "@/lib/prisma";
import { getEntitlementWorkspaceForUser } from "@/lib/entitlements";
import { getOrganizationOwner } from "@/lib/organization-credits";
import { technicianSeats } from "@/lib/billing/technician-seats";
import { addonCheckoutHasWorkspace } from "@/lib/billing/addon-checkout-workspace";
import { RECURRING_ADDONS } from "@/lib/billing/addon-registry";
import { COMPLIMENTARY_PRICE_ID } from "@/lib/billing/founding-trial-grant";
import {
  addonAccess,
  addonControl,
  addonFeatureLive,
  type AddonAccess,
} from "@/lib/billing/addon-access";
import { ADDON_PREVIEW_COOKIE } from "@/lib/billing/addon-preview-guard";
import { GET } from "../route";

const mock = (f: unknown) => f as ReturnType<typeof vi.fn>;
const skus = Object.values(RECURRING_ADDONS).map((a) => a.sku as string);

function get(cookieFor?: string, headers: Record<string, string> = {}) {
  return GET(
    new NextRequest("http://localhost/api/addons/catalog", {
      headers: {
        ...(cookieFor ? { cookie: `${ADDON_PREVIEW_COOKIE}=${cookieFor}` } : {}),
        ...headers,
      },
    }),
  );
}
const signedIn = (id: string, role = "ADMIN") =>
  mock(getServerSession).mockResolvedValue({ user: { id, role } });

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.stubEnv("PLATFORM_SUPPORT_USER_IDS", "founder-1");
  vi.stubEnv("NEXT_PUBLIC_UNDERLAY_URL_IMPORT", "1");
  mock(prisma.user.findUnique).mockImplementation(
    async ({ where }: { where: { id: string } }) => ({
      id: where.id,
      role: "ADMIN",
      organizationId: "org1",
      subscriptionStatus: "ACTIVE",
      trialEndsAt: null,
    }),
  );
  mock(prisma.workspace.findUnique).mockResolvedValue({
    status: "READY",
    owner: { subscriptionStatus: "ACTIVE", trialEndsAt: null },
  });
  mock(getOrganizationOwner).mockImplementation(async (id: string) => id);
  mock(getEntitlementWorkspaceForUser).mockResolvedValue({ id: "ws1", name: "W" });
  // The founder holds every pack free, as on production.
  mock(prisma.featureEntitlement.findMany).mockResolvedValue(
    skus.map((sku) => ({
      sku,
      stripePriceId: COMPLIMENTARY_PRICE_ID,
      stripeSubscriptionId: null,
    })),
  );
});

describe("GET /api/addons/catalog, preview on", () => {
  it("answers addonAccess's verdicts for an owner with no packs, each marked preview", async () => {
    signedIn("founder-1");
    const res = await get("founder-1");
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(Object.keys(json.access).sort()).toEqual([...skus].sort());
    for (const a of Object.values(RECURRING_ADDONS)) {
      expect(json.access[a.sku]).toEqual({
        ...addonAccess({
          perSeat: a.perSeat ?? false,
          holding: "none",
          viewer: {
            isBillingOwner: true,
            inOrganisation: true,
            role: "ADMIN",
            subscriptionStatus: "ACTIVE",
            trialEndsAt: null,
            hasWorkspace: { pack: true, seat: true },
            canOpenBillingPages: true,
          },
          featureLive: addonFeatureLive(a.sku),
        }),
        preview: true,
      });
      expect(json.access[a.sku].action).toBe("buy");
      expect(addonControl(json.access[a.sku] as AddonAccess)).toBe("preview");
    }
    expect(json.owned).toEqual([]);
    expect(json.technicianSeats).toEqual({
      purchased: 0,
      free: 0,
      used: 0,
      unlimited: false,
    });
    expect(json.previewSwitch).toEqual({ on: true });
  });

  it("reads no entitlement, seat, workspace or owner, and only the operator's own role", async () => {
    signedIn("founder-1");
    await get("founder-1");
    expect(prisma.featureEntitlement.findMany).not.toHaveBeenCalled();
    expect(technicianSeats).not.toHaveBeenCalled();
    expect(getEntitlementWorkspaceForUser).not.toHaveBeenCalled();
    expect(prisma.workspace.findUnique).not.toHaveBeenCalled();
    expect(addonCheckoutHasWorkspace).not.toHaveBeenCalled();
    expect(getOrganizationOwner).not.toHaveBeenCalled();
    expect(prisma.user.findUnique).toHaveBeenCalledTimes(1);
  });

  it("a pack whose feature is off is shown as a customer sees it: no button", async () => {
    vi.stubEnv("NEXT_PUBLIC_UNDERLAY_URL_IMPORT", "");
    signedIn("founder-1");
    const json = await (await get("founder-1")).json();
    expect(json.access.FLOORPLAN_UNDERLAY).toMatchObject({
      action: "none",
      label: "unavailable",
      preview: true,
    });
    expect(addonControl(json.access.FLOORPLAN_UNDERLAY)).toBeNull();
  });

  it("lists the same packs at the same prices as with the preview off", async () => {
    signedIn("founder-1");
    const on = await (await get("founder-1")).json();
    const off = await (await get()).json();
    expect(on.addons).toEqual(off.addons);
  });
});

describe("GET /api/addons/catalog, preview off or not theirs", () => {
  it("the operator with no cookie: their own verdicts, plus the switch state", async () => {
    signedIn("founder-1");
    const json = await (await get()).json();
    for (const sku of skus) {
      expect(json.access[sku]).toMatchObject({ holding: "complimentary", action: "none" });
      expect(json.access[sku]).not.toHaveProperty("preview");
    }
    expect(json.owned.sort()).toEqual([...skus].sort());
    expect(json.previewSwitch).toEqual({ on: false });
  });

  it.each([
    ["a business owner", "owner-1", "ADMIN"],
    ["a manager", "manager-1", "MANAGER"],
    ["a technician", "tech-1", "USER"],
  ])("%s: the reply is the same with every cookie, and has no preview field", async (_l, id, role) => {
    signedIn(id, role);
    const plain = await (await get()).text();
    for (const cookieFor of [id, "founder-1"]) {
      expect(await (await get(cookieFor)).text()).toBe(plain);
    }
    expect(Object.keys(JSON.parse(plain)).sort()).toEqual([
      "access",
      "addons",
      "owned",
      "technicianSeats",
    ]);
    expect(plain).not.toMatch(/preview/i);
  });

  it.each<[string, () => void, Record<string, string>]>([
    ["a demoted operator", () => {
      mock(prisma.user.findUnique).mockResolvedValue({
        id: "founder-1", role: "USER", organizationId: "org1",
        subscriptionStatus: "ACTIVE", trialEndsAt: null,
      });
    }, {}],
    ["an unset allowlist", () => vi.stubEnv("PLATFORM_SUPPORT_USER_IDS", ""), {}],
    ["the iOS app", () => undefined, { "x-capacitor-platform": "ios" }],
  ])("%s with the cookie: no preview verdict and no switch", async (_l, arrange, headers) => {
    signedIn("founder-1");
    arrange();
    const text = await (await get("founder-1", headers)).text();
    expect(text).not.toMatch(/preview/i);
    expect(prisma.featureEntitlement.findMany).toHaveBeenCalled();
  });

  it("signed out with the cookie: 401", async () => {
    mock(getServerSession).mockResolvedValue(null);
    expect((await get("founder-1")).status).toBe(401);
  });
});
