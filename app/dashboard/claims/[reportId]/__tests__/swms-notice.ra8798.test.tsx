/**
 * RA-8798: the Claims page tells the person why "Attest stabilisation" will
 * be refused and links to the job's SWMS panel. It decides with the same
 * owner the guard uses, so the notice shows exactly when the guard refuses
 * for this reason.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("next-auth", () => ({
  getServerSession: async () => ({ user: { id: "u_owner", role: "ADMIN" } }),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("next/navigation", () => ({
  redirect: vi.fn((url: string) => {
    throw new Error(`REDIRECT:${url}`);
  }),
  notFound: vi.fn(() => {
    throw new Error("NOT_FOUND");
  }),
}));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock("@/components/progress/ClaimActions", () => ({ default: () => null }));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  assertReportTenancy: async () => ({ ok: true, data: { id: "r_1", userId: "u_owner" } }),
}));

const swmsFindFirst = vi.fn();
const claim = vi.hoisted(() => ({
  currentState: "STABILISATION_ACTIVE",
  closedAt: null as Date | null,
  inspection: { id: "insp_9", inspectionNumber: "NIR-9" } as
    | { id: string; inspectionNumber: string }
    | null,
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: async () => ({ isJuniorTechnician: false }) },
    claimProgress: {
      findUnique: async () => ({
        id: "cp_1",
        reportId: "r_1",
        currentState: claim.currentState,
        previousState: null,
        version: 3,
        closedAt: claim.closedAt,
        managerReviewRequired: false,
        createdAt: new Date("2026-11-30T00:00:00Z"),
        updatedAt: new Date("2026-11-30T00:00:00Z"),
        report: {
          id: "r_1",
          userId: "u_owner",
          title: "Claim",
          propertyAddress: "1 Test St",
          hazardType: "WATER",
          insuranceType: "HOME",
          inspection: claim.inspection,
        },
      }),
    },
    swmsDraft: { findFirst: (...a: unknown[]) => swmsFindFirst(...a) },
    progressTransition: { findMany: async () => [] },
    progressAttestation: { findMany: async () => [] },
  },
}));

import ClaimDetailPage from "../page";

async function html(): Promise<string> {
  return renderToStaticMarkup(
    await ClaimDetailPage({ params: Promise.resolve({ reportId: "r_1" }) }),
  );
}

const NOTICE = "needs a signed SWMS";

beforeEach(() => {
  vi.clearAllMocks();
  claim.currentState = "STABILISATION_ACTIVE";
  claim.closedAt = null;
  claim.inspection = { id: "insp_9", inspectionNumber: "NIR-9" };
  swmsFindFirst.mockResolvedValue(null);
});

describe("Claims page SWMS notice (RA-8798)", () => {
  it("no SWMS: shows the notice with a link to the job's SWMS panel", async () => {
    const page = await html();
    expect(page).toContain(NOTICE);
    expect(page).toContain("This job has no SWMS yet.");
    expect(page).toContain('href="/dashboard/inspections/insp_9#swms"');
    expect(swmsFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { inspectionId: "insp_9" } }),
    );
  });

  it("SWMS not signed: says it has not been signed", async () => {
    swmsFindFirst.mockResolvedValue({ id: "s_1", signedAt: null });
    const page = await html();
    expect(page).toContain(NOTICE);
    expect(page).toContain("has not been signed yet.");
  });

  it("SWMS signed: no notice", async () => {
    swmsFindFirst.mockResolvedValue({ id: "s_1", signedAt: new Date() });
    expect(await html()).not.toContain(NOTICE);
  });

  it("another stage: no notice and the SWMS is not read", async () => {
    claim.currentState = "SCOPE_DRAFT";
    expect(await html()).not.toContain(NOTICE);
    expect(swmsFindFirst).not.toHaveBeenCalled();
  });

  it("a closed claim: no notice", async () => {
    claim.closedAt = new Date("2026-12-01T00:00:00Z");
    expect(await html()).not.toContain(NOTICE);
    expect(swmsFindFirst).not.toHaveBeenCalled();
  });

  it("a claim with no linked job: no notice", async () => {
    claim.inspection = null;
    expect(await html()).not.toContain(NOTICE);
    expect(swmsFindFirst).not.toHaveBeenCalled();
  });
});
