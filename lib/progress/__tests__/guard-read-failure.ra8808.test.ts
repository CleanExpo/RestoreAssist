/** RA-8808: a check that cannot be read refuses the step; it never throws or writes. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { findMany, $transaction, blocked, succeeded } = vi.hoisted(() => ({
  findMany: vi.fn(),
  $transaction: vi.fn(),
  blocked: vi.fn(),
  succeeded: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    claimProgress: {
      findUnique: async () => ({
        id: "cp_1",
        reportId: "r_1",
        inspectionId: "i_1",
        currentState: "WHS_HOLD",
        version: 1,
      }),
    },
    wHSIncident: { findMany },
    $transaction,
  },
}));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  assertReportTenancy: async () => ({ ok: true, data: { id: "r_1" } }),
  assertInspectionTenancy: async () => ({ ok: true, data: { id: "i_1" } }),
}));
vi.mock("@/lib/telemetry/progress", () => ({
  recordEvidenceMissing: vi.fn(),
  recordTransitionAttempt: vi.fn(),
  recordTransitionBlocked: blocked,
  recordTransitionSuccess: succeeded,
}));

import { transition } from "../service";

describe("RA-8808 a failed safety read", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns a typed refusal without the database error, and writes nothing", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    findMany.mockRejectedValue(new Error("offline db.internal"));
    const res = await transition({
      reportId: "r_1",
      key: "whs_cleared",
      actorUserId: "u_1",
      actorRole: "ADMIN",
      actorName: "Owner",
    });
    expect(res).toMatchObject({ ok: false, code: "INTERNAL" });
    expect(JSON.stringify(res)).not.toContain("offline");
    expect($transaction).not.toHaveBeenCalled();
    expect(succeeded).not.toHaveBeenCalled();
    expect(blocked).toHaveBeenCalledOnce();
  });
});
