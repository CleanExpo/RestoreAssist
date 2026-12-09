/**
 * RA-8667 item 2: the floor plan fetch while "Preview as customer" is on
 * answers what a customer without the pack gets, and fetches nothing.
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
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: vi.fn(async () => null) }));
vi.mock("@/lib/idempotency", () => ({
  withIdempotency: vi.fn(
    async (req: Request, _userId: string, fn: (raw: string) => Promise<Response>) =>
      fn(await req.text()),
  ),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: vi.fn() },
    // Trial full plan (founder ruling 30/11/2026): the add-on gate also reads
    // the workspace owner's plan. A paying, non-trial owner keeps "a customer
    // without the pack" meaning what it did.
    workspace: {
      findFirst: vi.fn(),
      findUnique: vi.fn(async () => ({
        status: "READY",
        owner: { subscriptionStatus: "ACTIVE", trialEndsAt: null },
      })),
    },
    featureEntitlement: { findFirst: vi.fn(), findUnique: vi.fn() },
    propertyLookup: { findFirst: vi.fn(), upsert: vi.fn() },
  },
}));
vi.mock("@/lib/organization-credits", () => ({
  getOrganizationOwner: vi.fn(async (id: string) => id),
  getResourceTenantOwner: vi.fn(),
}));

import { getServerSession } from "next-auth";
import { prisma } from "@/lib/prisma";
import { withIdempotency } from "@/lib/idempotency";
import { ADDON_PREVIEW_COOKIE } from "@/lib/billing/addon-preview-guard";
import { POST } from "../route";

const mock = (f: unknown) => f as ReturnType<typeof vi.fn>;
const db = prisma as unknown as Record<string, Record<string, ReturnType<typeof vi.fn>>>;

const post = (cookieFor?: string) =>
  POST(
    new NextRequest("http://localhost/api/properties/scrape", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(cookieFor ? { cookie: `${ADDON_PREVIEW_COOKIE}=${cookieFor}` } : {}),
      },
      body: JSON.stringify({ address: "12 Smith St" }),
    }),
  );

/** Whether the caller's business holds the pack. */
function holds(active: boolean) {
  const row = active ? { id: "fe1", active: true } : null;
  db.featureEntitlement.findFirst.mockResolvedValue(row);
  db.featureEntitlement.findUnique.mockResolvedValue(row);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.stubEnv("NEXT_PUBLIC_UNDERLAY_URL_IMPORT", "1");
  vi.stubEnv("PLATFORM_SUPPORT_USER_IDS", "founder-1");
  mock(getServerSession).mockResolvedValue({ user: { id: "founder-1", role: "ADMIN" } });
  db.user.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) => ({
    id: where.id,
    role: "ADMIN",
    organizationId: "org1",
  }));
  db.workspace.findFirst.mockResolvedValue({ id: "ws1", name: "W" });
  db.propertyLookup.findFirst.mockResolvedValue(null);
  vi.spyOn(global, "fetch").mockImplementation(async () => {
    throw new Error("no network in this test");
  });
});

describe("POST /api/properties/scrape with the preview", () => {
  it("preview on: exactly the reply a customer without the pack gets, and no fetch", async () => {
    holds(false);
    mock(getServerSession).mockResolvedValue({ user: { id: "owner-1", role: "ADMIN" } });
    const customer = await post();
    expect(customer.status).toBe(402);
    const customerBody = await customer.json();
    expect(customerBody.code).toBe("ADDON_REQUIRED");

    vi.clearAllMocks();
    holds(true);
    mock(getServerSession).mockResolvedValue({ user: { id: "founder-1", role: "ADMIN" } });
    const preview = await post("founder-1");
    expect(preview.status).toBe(402);
    expect(await preview.json()).toEqual(customerBody);
    expect(withIdempotency).not.toHaveBeenCalled();
    expect(global.fetch).not.toHaveBeenCalled();
    expect(db.propertyLookup.upsert).not.toHaveBeenCalled();
  });

  it.each([
    ["the operator with the preview off", "founder-1", undefined],
    ["a business owner with their own cookie", "owner-1", "owner-1"],
    ["a business owner with the operator's cookie", "owner-1", "founder-1"],
  ])("%s who holds the pack: goes through as before", async (_l, id, cookieFor) => {
    holds(true);
    mock(getServerSession).mockResolvedValue({ user: { id, role: "ADMIN" } });
    await post(cookieFor).catch(() => null);
    expect(withIdempotency).toHaveBeenCalled();
  });

  it("the legal switch still comes first", async () => {
    vi.stubEnv("NEXT_PUBLIC_UNDERLAY_URL_IMPORT", "");
    expect((await post("founder-1")).status).toBe(403);
  });
});
