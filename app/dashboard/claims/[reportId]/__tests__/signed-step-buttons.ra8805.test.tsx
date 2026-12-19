/**
 * RA-8805: the Claims page opens the signature pad for exactly the steps in
 * lib/progress/signed-steps.ts, with the signature kind that list gives.
 * The real page is drawn at every stage, and the actions it hands to
 * ClaimActions are compared with the list. Nothing here reads source text.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { LegalAction } from "@/components/progress/ClaimActions";

const claim = vi.hoisted(() => ({
  currentState: "INTAKE",
  drawn: [] as unknown[],
}));

vi.mock("next-auth", () => ({
  getServerSession: async () => ({ user: { id: "u_owner", role: "ADMIN" } }),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT:${url}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock("@/components/progress/ClaimActions", () => ({
  default: (props: { actions: unknown[] }) => {
    claim.drawn.push(...props.actions);
    return null;
  },
}));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  assertReportTenancy: async () => ({ ok: true, data: { id: "r_1", userId: "u_owner" } }),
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
        closedAt: null,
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
          inspection: null,
        },
      }),
    },
    progressTransition: { findMany: async () => [] },
    progressAttestation: { findMany: async () => [] },
  },
}));

import { SIGNED_STEPS } from "@/lib/progress/signed-steps";
import ClaimDetailPage from "../page";

async function actionsAt(state: string): Promise<LegalAction[]> {
  claim.currentState = state;
  claim.drawn = [];
  renderToStaticMarkup(
    await ClaimDetailPage({ params: Promise.resolve({ reportId: "r_1" }) }),
  );
  return claim.drawn as LegalAction[];
}

const STAGE_OF: [keyof typeof SIGNED_STEPS, string][] = [
  ["attest_stabilisation", "STABILISATION_ACTIVE"],
  ["approve_scope", "SCOPE_DRAFT"],
  ["certify_drying", "DRYING_ACTIVE"],
  ["issue_invoice", "CLOSEOUT"],
];

beforeEach(() => {
  claim.drawn = [];
});

describe("Claims page: which buttons ask for a signature (RA-8805)", () => {
  it("covers every signed step", () => {
    expect(STAGE_OF.map(([key]) => key).sort()).toEqual(
      Object.keys(SIGNED_STEPS).sort(),
    );
  });

  it.each(STAGE_OF)("%s asks for its signature in stage %s", async (key, stage) => {
    const action = (await actionsAt(stage)).find((a) => a.key === key);
    expect(action).toMatchObject({
      requiresAttestation: true,
      attestationType: SIGNED_STEPS[key],
    });
  });

  it("every other button asks for none", async () => {
    let plain = 0;
    for (const stage of ["INTAKE", "DRYING_CERTIFIED", ...STAGE_OF.map(([, s]) => s)]) {
      for (const a of await actionsAt(stage)) {
        if (a.key in SIGNED_STEPS) continue;
        plain += 1;
        expect(a.requiresAttestation, a.key).toBe(false);
        expect(a.attestationType, a.key).toBeUndefined();
      }
    }
    expect(plain).toBeGreaterThan(3);
  });
});
