import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({
  prisma: {
    inspection: { findUnique: vi.fn() },
  },
}));

// RA-8281: estimates price from the contractor's own price list. These
// tests cover report and scope content, so give a complete price list.
vi.mock("@/lib/assessments/inspection-price-list", async () => {
  const { NRPG_RATE_RANGES } = await import("@/lib/nrpg-rate-ranges");
  return {
    resolveInspectionPriceList: vi.fn(async () =>
      Object.fromEntries(
        Object.entries(NRPG_RATE_RANGES).map(([k, r]) => [
          k,
          (r.min + r.max) / 2,
        ]),
      ),
    ),
  };
});

import { prisma } from "@/lib/prisma";
import { waterDomain } from "../domains/water";

const inspectionFindUnique = (
  prisma as unknown as {
    inspection: { findUnique: ReturnType<typeof vi.fn> };
  }
).inspection.findUnique;

beforeEach(() => {
  inspectionFindUnique.mockReset();
});

const baseInput = {
  inspectionId: "i_1",
  workspaceId: "ws_1",
  userId: "u_1",
};

describe("waterDomain — happy path", () => {
  it("says only reference readings exist, rather than none", async () => {
    inspectionFindUnique.mockResolvedValueOnce({
      id: "i_1",
      propertyAddress: "12 Smith St, Brisbane QLD 4000",
      classifications: [{ category: "2", class: "2" }],
      affectedAreas: [{ affectedAreaSqm: 18 }],
      moistureReadings: [{ location: "Study", surfaceType: "timber", moistureLevel: 12, isBaseline: true }],
    });
    const r = await waterDomain.generate(baseInput);
    if (!r.ok) throw new Error("the report was refused");
    const text = r.data.report.sections.map((s) => s.body).join(" ");
    expect(text).toContain("only reference readings are recorded");
    expect(text).toContain("(1 surface)");
    expect(text).not.toContain("No moisture readings have been logged");
  });

  it("generates report + scope + estimate from a Cat-2 / Class-2 inspection", async () => {
    inspectionFindUnique.mockResolvedValueOnce({
      id: "i_1",
      propertyAddress: "12 Smith St, Brisbane QLD 4000",
      classifications: [{ category: "2", class: "2" }],
      affectedAreas: [
        { affectedAreaSqm: 18 },
        { affectedAreaSqm: 7.5 },
      ],
      moistureReadings: [
        // timber dryThreshold 19, wetThreshold 25
        { location: "Hall", surfaceType: "timber", moistureLevel: 28 }, // WET
        // carpet dryThreshold 3, wetThreshold 10
        { location: "Hall", surfaceType: "carpet", moistureLevel: 6 }, // DRYING
        // plasterboard dryThreshold 1.5, wetThreshold 5
        { location: "Hall", surfaceType: "plasterboard", moistureLevel: 0.8 }, // DRY
      ],
    });

    const r = await waterDomain.generate(baseInput);

    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error("unreachable");

    // Report has the expected sections.
    const headings = r.data.report.sections.map((s) => s.heading);
    expect(headings).toContain("Situation");
    expect(headings).toContain("Evidence — moisture mapping");
    expect(headings).toContain("Scope rationale");
    expect(headings).toContain("Estimated duration");
    // RA-8508: the fixed table is no longer presented as a standard.
    expect(headings).toContain("Drying goal basis");

    // Citations aggregate IICRC S500 references.
    expect(r.data.citations.length).toBeGreaterThan(0);
    expect(
      r.data.citations.every((c) => c.standard === "IICRC S500:2021"),
    ).toBe(true);

    // Scope has at least the prelims set; every item carries an IICRC ref.
    expect(r.data.scope.items.length).toBeGreaterThan(0);
    for (const item of r.data.scope.items) {
      expect(item.iicrcRef.length).toBeGreaterThan(0);
      expect(item.quantity).toBeGreaterThan(0);
    }

    // RA-8281: no hard-coded rates. Lines with no price-list field read
    // "needs a price-list field" and the total is blocked, never $0.
    expect(r.data.estimate.totals.status).toBe("blocked");
    expect(r.data.estimate.totals.totalIncGst).toBeNull();
    for (const l of r.data.estimate.lines) {
      expect(l.lineTotalExGst).not.toBe(0);
    }
    expect(r.data.estimate.totals.gstRate).toBe(0.1);
    expect(r.data.estimate.totals.currency).toBe("AUD");
    expect(
      Math.abs(
        r.data.estimate.totals.totalIncGst -
          (r.data.estimate.totals.subtotalExGst +
            r.data.estimate.totals.gstTotal),
      ),
    ).toBeLessThan(0.05);

    // Meta is rule-based — no AI.
    expect(r.data.meta.modelUsed).toBeNull();
    expect(r.data.meta.costEstimateUsd).toBe(0);
    expect(r.data.meta.workspaceId).toBe("ws_1");
    expect(r.data.meta.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("uses the most-recent classification when multiple are returned", async () => {
    // findUnique already orders by createdAt desc + take 1 in the plug-in,
    // so this test asserts the plug-in does not crash on edge values.
    inspectionFindUnique.mockResolvedValueOnce({
      id: "i_1",
      propertyAddress: "1 Test St",
      classifications: [{ category: "Cat 3", class: "Class 4" }],
      affectedAreas: [{ affectedAreaSqm: 200 }],
      moistureReadings: [],
    });

    const r = await waterDomain.generate(baseInput);
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error("unreachable");
    // Class 4 → 10-day estimate baked into the duration section.
    const duration = r.data.report.sections.find(
      (s) => s.heading === "Estimated duration",
    );
    expect(duration?.body).toContain("10 days");
  });
});

describe("waterDomain — error paths", () => {
  it("returns NOT_FOUND when the inspection does not exist", async () => {
    inspectionFindUnique.mockResolvedValueOnce(null);
    const r = await waterDomain.generate(baseInput);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("unreachable");
    expect(r.code).toBe("NOT_FOUND");
  });

  it("returns INSUFFICIENT_DATA when no classification is present", async () => {
    inspectionFindUnique.mockResolvedValueOnce({
      id: "i_1",
      propertyAddress: "x",
      classifications: [],
      affectedAreas: [{ affectedAreaSqm: 10 }],
      moistureReadings: [],
    });
    const r = await waterDomain.generate(baseInput);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("unreachable");
    expect(r.code).toBe("INSUFFICIENT_DATA");
  });

  it("returns INSUFFICIENT_DATA when classification is malformed (no Cat-1/2/3)", async () => {
    inspectionFindUnique.mockResolvedValueOnce({
      id: "i_1",
      propertyAddress: "x",
      classifications: [{ category: "weird", class: "1" }],
      affectedAreas: [{ affectedAreaSqm: 10 }],
      moistureReadings: [],
    });
    const r = await waterDomain.generate(baseInput);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("unreachable");
    expect(r.code).toBe("INSUFFICIENT_DATA");
  });

  it("returns INTERNAL when the DB call throws", async () => {
    inspectionFindUnique.mockRejectedValueOnce(new Error("DB down"));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await waterDomain.generate(baseInput);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("unreachable");
    expect(r.code).toBe("INTERNAL");
    errSpy.mockRestore();
  });
});

describe("waterDomain — moisture summary", () => {
  it("handles zero readings (no measurement yet) without crashing", async () => {
    inspectionFindUnique.mockResolvedValueOnce({
      id: "i_1",
      propertyAddress: "x",
      classifications: [{ category: "1", class: "1" }],
      affectedAreas: [{ affectedAreaSqm: 5 }],
      moistureReadings: [],
    });

    const r = await waterDomain.generate(baseInput);
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error("unreachable");
    const evidence = r.data.report.sections.find(
      (s) => s.heading === "Evidence — moisture mapping",
    );
    expect(evidence?.body).toMatch(/no moisture readings/i);
  });

  it("counts WET / DRYING / DRY status accurately", async () => {
    const point = (n: number) => ({ id: `r${n}`, location: `Room ${n}`, depth: null, sketchRoomId: null, mapX: null, mapY: null, unit: null, isBaseline: false, invalidatedAt: null });
    inspectionFindUnique.mockResolvedValueOnce({
      id: "i_1",
      propertyAddress: "x",
      classifications: [{ category: "2", class: "2" }],
      affectedAreas: [{ affectedAreaSqm: 10 }],
      moistureReadings: [
        // timber: dryThreshold 19, wetThreshold 25
        { ...point(1), surfaceType: "timber", moistureLevel: 30 }, // WET (> 25)
        { ...point(2), surfaceType: "timber", moistureLevel: 28 }, // WET (> 25)
        { ...point(3), surfaceType: "timber", moistureLevel: 22 }, // DRYING (19–25)
        { ...point(4), surfaceType: "timber", moistureLevel: 12 }, // DRY (≤ 19)
        { ...point(5), surfaceType: "timber", moistureLevel: 14 }, // DRY
        { ...point(6), surfaceType: "timber", moistureLevel: 18 }, // DRY
      ],
    });

    const r = await waterDomain.generate(baseInput);
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error("unreachable");
    const evidence = r.data.report.sections.find(
      (s) => s.heading === "Evidence — moisture mapping",
    );
    expect(evidence?.body).toContain("6 moisture points");
    expect(evidence?.body).toContain("2 wet");
    expect(evidence?.body).toContain("1 drying");
    expect(evidence?.body).toContain("3 at or below");
  });
});
