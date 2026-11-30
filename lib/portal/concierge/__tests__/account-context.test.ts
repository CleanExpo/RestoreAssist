import { describe, expect, it, vi } from "vitest";
import { buildClientAccountContext } from "../account-context";

describe("buildClientAccountContext", () => {
  it("counts only the given clientId", async () => {
    const reportCount = vi.fn(async () => 3);
    const approvalCount = vi.fn(async () => 0);
    const prisma = {
      report: { count: reportCount },
      reportApproval: { count: approvalCount },
    };

    const out = await buildClientAccountContext(prisma, "client_x");
    expect(reportCount).toHaveBeenCalledWith({ where: { clientId: "client_x" } });
    expect(approvalCount).toHaveBeenCalledWith({
      where: { status: "PENDING", report: { clientId: "client_x" } },
    });
    expect(out).toContain("3");
    expect(out).not.toMatch(/\$/);
    expect(out).not.toMatch(/address/i);
  });
});