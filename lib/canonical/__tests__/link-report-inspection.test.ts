import { describe, it, expect, vi, beforeEach } from "vitest";
import { linkInspectionToReport } from "../link-report-inspection";

describe("linkInspectionToReport", () => {
  const tx = {
    report: { findFirst: vi.fn() },
    client: { findFirst: vi.fn() },
    inspection: { findFirst: vi.fn(async () => ({ clientId: null })), updateMany: vi.fn() },
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns linked false when report not owned", async () => {
    tx.report.findFirst.mockResolvedValue(null);
    const result = await linkInspectionToReport(tx as never, {
      inspectionId: "i1",
      reportId: "r1",
      userId: "u1",
    });
    expect(result.linked).toBe(false);
  });

  it("links report and copies clientId from report", async () => {
    tx.report.findFirst.mockResolvedValue({ id: "r1", clientId: "c1" });
    tx.inspection.updateMany.mockResolvedValue({ count: 1 });
    const result = await linkInspectionToReport(tx as never, {
      inspectionId: "i1",
      reportId: "r1",
      userId: "u1",
    });
    expect(result.linked).toBe(true);
    expect(tx.inspection.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          reportId: "r1",
          clientId: "c1",
        }),
      }),
    );
  });

  // RA-8886: a body-supplied clientId must belong to the caller, and a refusal
  // must happen before any write.
  it("refuses a client the caller does not own and writes nothing", async () => {
    tx.report.findFirst.mockResolvedValue({ id: "r1", clientId: null });
    tx.client.findFirst.mockResolvedValue(null);
    const result = await linkInspectionToReport(tx as never, {
      inspectionId: "i1",
      reportId: "r1",
      userId: "u1",
      clientId: "client_of_business_b",
    });
    expect(result).toEqual({ linked: false });
    expect(tx.client.findFirst).toHaveBeenCalledWith({
      where: { id: "client_of_business_b", userId: "u1" },
      select: { id: true },
    });
    expect(tx.inspection.updateMany).not.toHaveBeenCalled();
  });

  it("links an owned client named in the request", async () => {
    tx.report.findFirst.mockResolvedValue({ id: "r1", clientId: "c_report" });
    tx.client.findFirst.mockResolvedValue({ id: "c_mine" });
    tx.inspection.updateMany.mockResolvedValue({ count: 1 });
    const result = await linkInspectionToReport(tx as never, {
      inspectionId: "i1",
      reportId: "r1",
      userId: "u1",
      clientId: " c_mine ",
    });
    expect(result.linked).toBe(true);
    expect(tx.client.findFirst).toHaveBeenCalledWith({
      where: { id: "c_mine", userId: "u1" },
      select: { id: true },
    });
    expect(tx.inspection.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { reportId: "r1", clientId: "c_mine", smsUpdatesEnabled: false, smsConsentMobile: null },
      }),
    );
  });

  it("treats an empty clientId as 'none named' and copies the report's client", async () => {
    tx.report.findFirst.mockResolvedValue({ id: "r1", clientId: "c_report" });
    tx.inspection.updateMany.mockResolvedValue({ count: 1 });
    const result = await linkInspectionToReport(tx as never, {
      inspectionId: "i1",
      reportId: "r1",
      userId: "u1",
      clientId: "  ",
    });
    expect(result.linked).toBe(true);
    expect(tx.client.findFirst).not.toHaveBeenCalled();
    expect(tx.inspection.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { reportId: "r1", clientId: "c_report", smsUpdatesEnabled: false, smsConsentMobile: null },
      }),
    );
  });
});
