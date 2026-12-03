import { describe, expect, it, vi } from "vitest";
import { buildContractorOrgContext } from "../org-context";

describe("buildContractorOrgContext", () => {
  it("scopes queries to organizationId via user relation", async () => {
    const integrationFind = vi.fn(async () => [
      { provider: "XERO" },
    ]);
    const inspectionCount = vi.fn(async () => 2);
    const prisma = {
      integration: { findMany: integrationFind },
      inspection: { count: inspectionCount },
    };

    const out = await buildContractorOrgContext(prisma, "org_1");
    expect(integrationFind).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          user: { organizationId: "org_1" },
          status: "CONNECTED",
        }),
      }),
    );
    expect(inspectionCount).toHaveBeenCalled();
    expect(out).toContain("XERO");
    expect(out).toContain("2");
  });
});