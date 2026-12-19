import { transformNirToGuidewireClaim } from "@/lib/nir-guidewire-integration";
import { describe, expect, it, vi } from "vitest";

// The route module pulls in next-auth/prisma/idempotency at import time.
// Stub them so we can import and unit-test the pure payload builder
// (buildNirReportOutput) without a live session or database.
vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/prisma", () => ({
  prisma: { inspection: { findUnique: vi.fn() } },
}));
vi.mock("@/lib/idempotency", () => ({ withIdempotency: vi.fn() }));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  assertInspectionTenancy: vi.fn(),
}));

import { buildNirReportOutput } from "@/lib/export/guidewire-report-output";

// Minimal inspection shape matching fetchInspectionForGuidewire's projection.
function makeInspection(overrides: Record<string, unknown> = {}) {
  return {
    id: "insp_1",
    status: "COMPLETED",
    propertyPostcode: "2150",
    propertyAddress: "123 Smith St, Parramatta NSW 2150",
    inspectionDate: new Date("2026-01-01T00:00:00.000Z"),
    submittedAt: new Date("2026-01-02T00:00:00.000Z"),
    classifications: [],
    scopeItems: [],
    costEstimates: [],
    affectedAreas: [],
    moistureReadings: [],
    environmentalData: [],
    photos: [],
    ...overrides,
  } as unknown as Parameters<typeof buildNirReportOutput>[0];
}

describe("Guidewire photo manifest", () => {
  it.each([
    ["NZ", "AU", "IICRC S500"],
    [null, "NZ", "IICRC S500"],
    ["AU", "NZ", "IICRC S500"],
    [null, null, "AS-IICRC S500:2025"],
  ])("prints the wording for property %s, organisation %s and preserves evidence", (propertyCountry, country, standard) => {
    const justification = "Original assessment used ANSI/IICRC S500:2021";
    const inspection = makeInspection({
      propertyCountry,
      user: { organization: { country } },
      classifications: [{ standardReference: "ANSI/IICRC S500:2021 §7.1" }],
      scopeItems: [{ justification }],
      photos: [{ id: "p1" }],
    });
    const { scopeLineItems, ...generated } = buildNirReportOutput(inspection, "Tech", "user_1");
    expect(scopeLineItems[0].standardsJustification).toBe(justification);
    expect(generated.lossClassification.clauseRefs).toEqual([`${standard} §7.1`]);
    expect(generated.standardsCitations[0].clauseRef).toBe(`${standard} §7.1`);
    expect(generated.photoManifest.photos[0].standardRef).toBe(`${standard} §9.2.5`);
    if (standard === "IICRC S500") {
      expect(JSON.stringify(generated)).not.toMatch(/AS-IICRC|S500[:-]\d{4}/);
    }
  });

  it("tells the insurer when work is needed, and never claims compliance", () => {
    const nir = buildNirReportOutput(
      makeInspection({ classifications: [{ standardReference: "IICRC S500 §7.1" }] }),
      "Tech",
      "user_1",
    );
    const text = (complianceStatus: "COMPLIANT" | "NON_COMPLIANT") =>
      JSON.stringify(
        transformNirToGuidewireClaim(
          {
            ...nir,
            standardsCitations: nir.standardsCitations.map((c) => ({ ...c, complianceStatus })),
          },
          "POL-1",
          "waterdamage",
        ),
      );
    expect(nir.standardsCitations.length).toBeGreaterThan(0);
    expect(text("NON_COMPLIANT")).toContain("(NON_COMPLIANT)");
    expect(text("COMPLIANT")).not.toContain("COMPLIANT");
  });

  it("exports real GPS coordinates and category from damageCategory", () => {
    const inspection = makeInspection({
      photos: [
        {
          id: "photo_1",
          timestamp: new Date("2026-01-01T10:30:00.000Z"),
          gpsLatitude: -33.815,
          gpsLongitude: 151.001,
          damageCategory: "CAT_2",
        },
      ],
    });

    const out = buildNirReportOutput(inspection, "Tech Name", "user_1");
    const photo = out.photoManifest.photos[0];

    expect(out.photoManifest.totalPhotos).toBe(1);
    // Bug 1 fix: real GPS flows through (was hardcoded 0,0).
    expect(photo.latitude).toBe(-33.815);
    expect(photo.longitude).toBe(151.001);
    // Bug 2 fix: category is derived from the real damageCategory field
    // (was reading a non-existent `.category` → always undefined).
    // damageCategory holds IICRC water-category codes (CAT_1..CAT_3), which
    // are not Guidewire photo-type values, so mapPhotoCategory maps them to
    // the "damage" default — but the read is now live, not dead.
    expect(photo.category).toBe("damage");
    expect(photo.photoId).toBe("photo_1");
    expect(photo.sequenceNumber).toBe(1);
    expect(photo.capturedAt).toBe("2026-01-01T10:30:00.000Z");
    // Citation consistency: the insurer payload cites AS-IICRC S500:2025, not
    // the legacy year-less "IICRC S500 §12.2" form (CLAUDE.md rule #12, RA-6793).
    expect(photo.standardRef).toBe("AS-IICRC S500:2025 §9.2.5");
  });

  it("does not stamp capture time with now when timestamp is missing (RA-7880)", () => {
    const before = Date.now();
    const out = buildNirReportOutput(
      makeInspection({
        photos: [
          {
            id: "photo_no_ts",
            timestamp: null,
            gpsLatitude: null,
            gpsLongitude: null,
            damageCategory: null,
          },
        ],
      }),
      "Tech",
      "user_1",
    );
    const photo = out.photoManifest.photos[0];
    expect(photo.capturedAt).toBeNull();
    expect(out.submittedAt).toBe("2026-01-02T00:00:00.000Z");
    const noSubmit = buildNirReportOutput(
      makeInspection({ submittedAt: null, photos: [] }),
      "Tech",
      "user_1",
    );
    expect(noSubmit.submittedAt).toBeNull();
    expect(Date.now() - before).toBeLessThan(60_000);
  });

  it("reports null, not 0, when the photo carries no GPS fix", () => {
    const inspection = makeInspection({
      photos: [
        {
          id: "photo_2",
          timestamp: new Date("2026-01-01T11:00:00.000Z"),
          gpsLatitude: null,
          gpsLongitude: null,
          damageCategory: null,
        },
      ],
    });

    const photo = buildNirReportOutput(inspection, "Tech", "user_1")
      .photoManifest.photos[0];

    // `gpsLatitude/gpsLongitude` are nullable and are only written when a
    // capture supplies them, so this is the COMMON path, not an edge case.
    // Substituting 0 published 0N 0E - a real point off West Africa - to the
    // insurer as the location of Australian claim evidence.
    expect(photo.latitude).toBeNull();
    expect(photo.longitude).toBeNull();
    expect(photo.latitude).not.toBe(0);
    expect(photo.longitude).not.toBe(0);
    expect(photo.category).toBe("damage");
  });

  // Both directions, deliberately. A single-direction test leaves the other
  // axis's guard un-killable: an independent reviewer found exactly that hole
  // when only the longitude-missing case was covered.
  it.each([
    {
      axis: "longitude",
      gpsLatitude: -33.815,
      gpsLongitude: null,
      expectLatitude: -33.815,
      expectLongitude: null,
    },
    {
      axis: "latitude",
      gpsLatitude: null,
      gpsLongitude: 151.001,
      expectLatitude: null,
      expectLongitude: 151.001,
    },
  ])(
    "does not substitute a coordinate when only $axis is missing",
    ({ gpsLatitude, gpsLongitude, expectLatitude, expectLongitude }) => {
      const inspection = makeInspection({
        photos: [
          {
            id: "photo_3",
            timestamp: new Date("2026-01-01T12:00:00.000Z"),
            gpsLatitude,
            gpsLongitude,
            damageCategory: null,
          },
        ],
      });

      const photo = buildNirReportOutput(inspection, "Tech", "user_1")
        .photoManifest.photos[0];

      // A half-known fix must not become a whole coordinate: -33.815, 0 is a
      // point in the South Atlantic, and reads as a measurement.
      expect(photo.latitude).toBe(expectLatitude);
      expect(photo.longitude).toBe(expectLongitude);
    },
  );

  it("preserves a genuine zero coordinate rather than treating it as absent", () => {
    const inspection = makeInspection({
      photos: [
        {
          id: "photo_4",
          timestamp: new Date("2026-01-01T13:00:00.000Z"),
          gpsLatitude: 0,
          gpsLongitude: 0,
          damageCategory: null,
        },
      ],
    });

    const photo = buildNirReportOutput(inspection, "Tech", "user_1")
      .photoManifest.photos[0];

    // The distinction the fix exists to make runs both ways: a recorded 0 is
    // data. `??` (not `||`) is what keeps this true.
    expect(photo.latitude).toBe(0);
    expect(photo.longitude).toBe(0);
  });
});

// Inspection.inspectionDate is nullable: a job nobody attended has no date.
// The builder used to substitute the wall clock, publishing a fabricated
// attendance date to the insurer.
describe("Guidewire attendance date", () => {
  it("never invents an attendance date when none is recorded", () => {
    const inspection = makeInspection({ inspectionDate: null });

    expect(() => buildNirReportOutput(inspection, "Tech", "user_1")).toThrow(
      /attendance date/,
    );
  });

  it("exports the recorded attendance date unchanged", () => {
    const out = buildNirReportOutput(makeInspection(), "Tech", "user_1");

    expect(out.inspectionDate).toBe("2026-01-01T00:00:00.000Z");
  });

  it("the route refuses with 422 instead of exporting a null attendance", async () => {
    const { getServerSession } = await import("next-auth");
    const { prisma } = await import("@/lib/prisma");
    const { assertInspectionTenancy } = await import(
      "@/lib/auth/assert-tenancy"
    );
    vi.mocked(getServerSession).mockResolvedValue({
      user: { id: "user_1", name: "Tech" },
    } as never);
    vi.mocked(assertInspectionTenancy).mockResolvedValue({ ok: true } as never);
    vi.mocked(prisma.inspection.findUnique).mockResolvedValue(
      makeInspection({ inspectionDate: null }) as never,
    );
    const { GET } = await import("../guidewire/route");
    const { NextRequest } = await import("next/server");

    const res = await GET(
      new NextRequest("http://localhost/api/inspections/insp_1/guidewire"),
      { params: Promise.resolve({ id: "insp_1" }) },
    );

    expect(res.status).toBe(422);
    const body = await res.json();
    expect(JSON.stringify(body)).toMatch(/attendance date/);
    expect(JSON.stringify(body)).not.toMatch(/claimPayload/);
  });
});
