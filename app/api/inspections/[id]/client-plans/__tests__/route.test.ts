import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { prisma as scopePrisma } from "@/lib/prisma";

const prepareUnderlayBytes = vi.hoisted(() => vi.fn());
const storeUnderlay = vi.hoisted(() => vi.fn());
const removeStoredUnderlay = vi.hoisted(() => vi.fn());
const download = vi.hoisted(() => vi.fn());

vi.mock("server-only", () => ({}));
vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/sketch/server-underlay-import", () => ({
  prepareUnderlayBytes,
  storeUnderlay,
  removeStoredUnderlay,
}));
vi.mock("@/lib/supabase-server", () => ({
  getSupabaseServerClient: () => ({ storage: { from: () => ({ download }) } }),
}));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  writeWithinInspectionScope: async (
    _scope: unknown,
    _data: unknown,
    work: (tx: unknown) => unknown,
  ) =>
    (scopePrisma as unknown as { $transaction: (fn: (tx: unknown) => unknown) => unknown })
      .$transaction(work),
  assertInspectionReadable: vi.fn(),
  assertInspectionAssignedWrite: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: vi.fn(),
    clientPlanSubmission: { findFirst: vi.fn(), findMany: vi.fn(), update: vi.fn() },
  },
}));

import { getServerSession } from "next-auth";
import { assertInspectionAssignedWrite } from "@/lib/auth/assert-tenancy";
import { prisma } from "@/lib/prisma";
import { POST } from "../route";

const session = getServerSession as unknown as ReturnType<typeof vi.fn>;
const assignedWrite = assertInspectionAssignedWrite as unknown as ReturnType<typeof vi.fn>;
const p = prisma as unknown as {
  $transaction: ReturnType<typeof vi.fn>;
  clientPlanSubmission: {
    findFirst: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
  };
};

const params = { params: Promise.resolve({ id: "insp-1" }) };
const post = (body: unknown) =>
  new NextRequest("http://localhost/api/inspections/insp-1/client-plans", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const validBody = {
  submissionId: "cps-1",
  floorNumber: 0,
  holdsRights: true,
  compliesWithSourceTerms: true,
};

const tx = {
  claimSketch: {
    findFirst: vi.fn(async () => null),
    create: vi.fn(async () => ({ id: "sk-1" })),
    update: vi.fn(),
  },
  sketchUnderlayReference: {
    updateMany: vi.fn(),
    create: vi.fn(async () => ({ id: "ref-1" })),
  },
  auditLog: { create: vi.fn() },
  clientPlanSubmission: { update: vi.fn() },
};

beforeEach(() => {
  vi.clearAllMocks();
  session.mockResolvedValue({ user: { id: "user-a" } });
  assignedWrite.mockResolvedValue({
    ok: true,
    data: {
      inspectionWhere: { id: "insp-1" },
      inspectionManyWhere: { id: "insp-1", workspaceId: "ws-a" },
      childInspectionFilter: undefined,
      viaAssignment: false,
    },
  });
  p.clientPlanSubmission.findFirst.mockResolvedValue({
    id: "cps-1",
    storagePath: "inspections/insp-1/client-plans/abc.png",
    mimeType: "image/png",
    consentVersion: "2026-12-17",
    consentStatement: "I have the right to share this floor plan for this job",
    consentGivenByName: "Jo Homeowner",
    consentGivenAt: new Date("2026-12-17T10:00:00Z"),
  });
  download.mockResolvedValue({ data: new Blob([new Uint8Array([1, 2, 3])]), error: null });
  prepareUnderlayBytes.mockResolvedValue({
    bytes: Buffer.from([1, 2, 3]),
    mimeType: "image/png",
    contentSha256: "sha",
    sourceSizeBytes: 3,
  });
  storeUnderlay.mockResolvedValue({
    signedUrl: "https://signed",
    storagePath: "inspections/insp-1/underlays/floor-0-sha.png",
    created: true,
  });
  p.$transaction.mockImplementation(async (work: (t: unknown) => unknown) => work(tx));
});

describe("POST /api/inspections/[id]/client-plans", () => {
  it("only finds a plan that belongs to THIS job inside the caller's reach", async () => {
    await POST(post(validBody), params);
    expect(p.clientPlanSubmission.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "cps-1",
          inspectionId: "insp-1",
          inspection: { id: "insp-1", workspaceId: "ws-a" },
        },
      }),
    );
  });

  it("returns 404 for a plan from another job or business, and stores nothing", async () => {
    p.clientPlanSubmission.findFirst.mockResolvedValueOnce(null);
    const res = await POST(post(validBody), params);
    expect(res.status).toBe(404);
    expect(download).not.toHaveBeenCalled();
    expect(storeUnderlay).not.toHaveBeenCalled();
  });

  it("refuses without the staff rights statement", async () => {
    const res = await POST(post({ ...validBody, holdsRights: false }), params);
    expect(res.status).toBe(400);
    expect(p.clientPlanSubmission.findFirst).not.toHaveBeenCalled();
  });

  it("carries the homeowner's consent into the underlay custody record", async () => {
    const res = await POST(post(validBody), params);
    expect(res.status).toBe(201);
    const created = tx.sketchUnderlayReference.create.mock.calls[0][0] as {
      data: { verificationJson: { homeownerConsent: { consentGivenByName: string } } };
    };
    expect(created.data.verificationJson.homeownerConsent.consentGivenByName).toBe(
      "Jo Homeowner",
    );
    expect(tx.clientPlanSubmission.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "cps-1" } }),
    );
  });
});
