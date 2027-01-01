import { describe, it, expect } from "vitest";
import { buildStructuredBasicReport } from "../build-structured-report";
import { getStateInfo } from "@/lib/state-detection";
import { auQldLinkHits, auQldStatuteHits } from "@/lib/__tests__/au-qld-law-scan";

// RA-6687 (pt 2): DB-free unit tests for the primary report data-shaping module
// lib/reports/build-structured-report.ts. buildStructuredBasicReport is a pure
// function whose only dependency is the in-memory equipment matrix lookup — no
// Prisma, no AI, no PDF. These tests cover section assembly, cost/numeric maths,
// photo/area extraction priority, hazard inference, compliance standards, and
// null/empty handling.

// Minimal report stub — only `id` is structurally required (used to derive a
// fallback report number).
const baseReport = (overrides: Record<string, unknown> = {}) => ({
  id: "abcdef1234567890",
  ...overrides,
});

const build = (data: Record<string, unknown> = {}) =>
  buildStructuredBasicReport({
    report: baseReport(),
    analysis: null,
    stateInfo: null,
    ...data,
  } as Parameters<typeof buildStructuredBasicReport>[0]);

describe("buildStructuredBasicReport — envelope & defaults", () => {
  it("keeps work and hire that were set to none at none", () => {
    const line = { description: "Air movers", quantity: 0, unit: "day" };
    const result = build({
      inspectionData: {
        scopeItems: [{ ...line, isSelected: true }],
        costEstimates: [{ ...line, rate: 40, subtotal: 0, total: 0 }],
      },
    });
    expect(result.scopeItems[0].quantity).toBe(0);
    expect(result.costEstimates[0]).toMatchObject({ quantity: 0, total: 0 });
  });

  it("returns a typed envelope with version and report type", () => {
    const result = build();
    expect(result.type).toBe("restoration_inspection_report");
    expect(result.version).toBe("1.0");
    expect(typeof result.generatedAt).toBe("string");
  });

  it("defaults business name to RestoreAssist when no businessInfo", () => {
    expect(build().header.businessName).toBe("RestoreAssist");
  });

  it("derives a report number from the id when none supplied", () => {
    // id.substring(0, 8).toUpperCase() => "ABCDEF12"
    expect(build().header.reportNumber).toBe("RPT-ABCDEF12");
  });

  it("prefers an explicit reportNumber over the derived fallback", () => {
    const result = buildStructuredBasicReport({
      report: baseReport({ reportNumber: "RA-2026-001" }),
      analysis: null,
      stateInfo: null,
    } as Parameters<typeof buildStructuredBasicReport>[0]);
    expect(result.header.reportNumber).toBe("RA-2026-001");
  });

  it("produces empty collections and null sections for empty input", () => {
    const result = build();
    expect(result.affectedAreas).toEqual([]);
    expect(result.photos).toEqual([]);
    expect(result.scopeItems).toEqual([]);
    expect(result.costEstimates).toEqual([]);
    expect(result.equipment).toEqual([]);
    expect(result.classification).toBeNull();
    expect(result.environmental).toBeNull();
    expect(result.psychrometric).toBeNull();
    expect(result.summary.averageMoisture).toBeNull();
    expect(result.summary.totalCost).toBe(0);
    expect(result.summary.roomsAffected).toBe(0);
  });
});

describe("buildStructuredBasicReport — business info passthrough", () => {
  it("threads business identity (incl. ABN) into the header", () => {
    const result = buildStructuredBasicReport({
      report: baseReport(),
      analysis: null,
      stateInfo: null,
      businessInfo: {
        businessName: "Acme Restoration",
        businessABN: "95 691 477 844",
        businessPhone: "0400 000 000",
        businessEmail: "ops@acme.test",
      },
    } as Parameters<typeof buildStructuredBasicReport>[0]);
    expect(result.header.businessName).toBe("Acme Restoration");
    expect(result.header.businessABN).toBe("95 691 477 844");
    expect(result.header.businessPhone).toBe("0400 000 000");
    expect(result.header.businessEmail).toBe("ops@acme.test");
  });
});

describe("buildStructuredBasicReport — scope areas (priority 1)", () => {
  const scopeAreas = [
    { name: "Kitchen", length: 4, width: 3, height: 2.5, wetPercentage: 50 },
  ];

  it("computes volume and wet area from dimensions", () => {
    const result = build({ scopeAreas });
    const area = result.affectedAreas[0];
    expect(area.name).toBe("Kitchen");
    expect(area.volume).toBe(4 * 3 * 2.5); // 30
    expect(area.wetArea).toBe(4 * 3 * 0.5); // 6
    expect(area.dimensions).toEqual({ length: 4, width: 3, height: 2.5 });
    expect(area.wetPercentage).toBe(50);
  });

  it("counts rooms affected from scope areas in the summary", () => {
    expect(build({ scopeAreas }).summary.roomsAffected).toBe(1);
  });

  it("emits a metric (m × m × m) dimension description", () => {
    const desc = build({ scopeAreas }).affectedAreas[0].description as string;
    expect(desc).toContain("4m × 3m × 2.5m");
    expect(desc).toContain("Wet: 50%");
  });
});

describe("buildStructuredBasicReport — photo extraction", () => {
  it("normalises NIR photos and falls back thumbnailUrl to the main url", () => {
    const result = build({
      inspectionData: { photos: [{ url: "https://x/a.jpg" }] },
    });
    expect(result.photos).toHaveLength(1);
    expect(result.photos[0].url).toBe("https://x/a.jpg");
    expect(result.photos[0].thumbnailUrl).toBe("https://x/a.jpg");
  });

  it("dedupes analysis photos already present from NIR data", () => {
    const result = build({
      inspectionData: { photos: [{ url: "https://x/a.jpg" }] },
      analysis: { photos: [{ url: "https://x/a.jpg" }, { url: "https://x/b.jpg" }] },
    });
    const urls = result.photos.map((p: { url: string }) => p.url);
    expect(urls).toEqual(["https://x/a.jpg", "https://x/b.jpg"]);
  });

  it("parses legacy JSON-string photos stored on the report", () => {
    const result = buildStructuredBasicReport({
      report: baseReport({
        photos: JSON.stringify([{ secure_url: "https://x/legacy.jpg" }]),
      }),
      analysis: null,
      stateInfo: null,
    } as Parameters<typeof buildStructuredBasicReport>[0]);
    expect(result.photos[0].url).toBe("https://x/legacy.jpg");
  });
});

describe("buildStructuredBasicReport — cost estimates & numeric maths", () => {
  it("derives subtotal and total from quantity × rate when absent", () => {
    const result = build({
      inspectionData: {
        costEstimates: [{ description: "Drying", quantity: 3, rate: 100 }],
      },
    });
    const cost = result.costEstimates[0];
    expect(cost.subtotal).toBe(300);
    expect(cost.total).toBe(300);
    expect(result.summary.totalCost).toBe(300);
  });

  it("coerces string numerics on cost items", () => {
    const result = build({
      inspectionData: {
        costEstimates: [{ description: "Labour", quantity: "2", rate: "50" }],
      },
    });
    expect(result.costEstimates[0].subtotal).toBe(100);
  });

  it("synthesises cost estimates from equipment selection × duration", () => {
    const result = build({
      report: baseReport({ estimatedDryingDuration: 5 }),
      equipmentSelection: [
        { groupId: "lgr-55", dailyRate: 60, quantity: 2 },
      ],
      // RA-8281 B1: priced from the current price list, never the cached rate.
      pricingConfig: { dehumidifierLGRDailyRate: 60 },
    });
    // 60 * 2 * 5 = 600
    expect(result.costEstimates).toHaveLength(1);
    expect(result.costEstimates[0].total).toBe(600);
    expect(result.summary.totalCost).toBe(600);
  });

  it("maps a known equipment group id to its matrix name and type", () => {
    const result = build({
      report: baseReport({ estimatedDryingDuration: 1 }),
      equipmentSelection: [{ groupId: "lgr-55", dailyRate: 60, quantity: 1 }],
      // RA-8281 B1: priced from the current price list, never the cached rate.
      pricingConfig: { dehumidifierLGRDailyRate: 60 },
    });
    const eq = result.equipment[0];
    expect(eq.type).toBe("LGR_DEHUMIDIFIER");
    expect(eq.name).not.toBe("lgr-55"); // resolved to the matrix display name
    expect(eq.totalCost).toBe(60);
  });
});

describe("buildStructuredBasicReport — moisture readings", () => {
  it("computes the average moisture across readings", () => {
    const result = build({
      inspectionData: {
        moistureReadings: [
          { location: "A", moistureLevel: 10 },
          { location: "B", moistureLevel: 30 },
        ],
      },
    });
    expect(result.summary.averageMoisture).toBe(20);
    expect(result.moistureReadings).toHaveLength(2);
    expect(result.moistureReadings[0].unit).toBe("%");
  });
});

describe("buildStructuredBasicReport — hazards (building age inference)", () => {
  it("flags a 1975 building for asbestos but NOT for lead", () => {
    // Was `toBe("PRE-1990_BUILDING")`. That assertion pinned the defect: the
    // wrong threshold was inside the value, so the test passing was the reason
    // nobody noticed. Updated deliberately, and this is the ONE kind of test
    // edit that is a fix rather than a dodge -- the assertion described the
    // behaviour being removed. The building is still flagged; only the year the
    // flag names has changed, and it now comes from the registry.
    const result = buildStructuredBasicReport({
      report: baseReport({ buildingAge: "1975" }),
      analysis: null,
      stateInfo: null,
    } as Parameters<typeof buildStructuredBasicReport>[0]);
    expect(result.hazards.asbestosRisk).toBe("PRE-2004_BUILDING");
    // The concrete case the shared flag got wrong. 1975 sits inside Australia's
    // asbestos presumption and outside its lead one, so the old code reported a
    // lead risk on an asbestos ban's authority -- for every building from the
    // lead year through to 2003.
    //
    // But NOT null either. Null would say the same thing as "we do not know the
    // year", and the cited guidance is explicit that a later build year is not a
    // clearance. The flag has to distinguish the two.
    expect(result.hazards.leadRisk).toBe("POST-1970_NOT_CLEARED");
  });

  it("flags a genuinely pre-lead-era building for lead, with the lead year", () => {
    // The other half of the same property: lead must still fire when it should,
    // and the year in the value must be the LEAD one. Asserting only the null
    // above would pass against code that had simply deleted the lead flag.
    const result = buildStructuredBasicReport({
      report: baseReport({ buildingAge: "1965" }),
      analysis: null,
      stateInfo: null,
    } as Parameters<typeof buildStructuredBasicReport>[0]);
    expect(result.hazards.leadRisk).toBe("PRE-1970_BUILDING");
    expect(result.hazards.asbestosRisk).toBe("PRE-2004_BUILDING");
    // Exact, not truthy: the two flags must not converge on one value again.
    expect(result.hazards.leadRisk).not.toBe(result.hazards.asbestosRisk);
  });

  it("does not presume asbestos or lead for a post-presumption-year building", () => {
    const result = buildStructuredBasicReport({
      report: baseReport({ buildingAge: "2005" }),
      analysis: null,
      stateInfo: null,
    } as Parameters<typeof buildStructuredBasicReport>[0]);
    // Asbestos rests on a ban with a commencement date, so after it there is
    // genuinely nothing to say from age alone: null.
    expect(result.hazards.asbestosRisk).toBeNull();
    // Lead does not. Its instrument refuses to treat a later build year as a
    // clearance, so the flag carries that instead of falling silent.
    expect(result.hazards.leadRisk).toBe("POST-1970_NOT_CLEARED");
  });
});

describe("buildStructuredBasicReport — the asbestos era comes from the registry", () => {
  /**
   * These flagged on `< 1990`, which is the Queensland asbestos-REGISTER
   * exemption date. lib/compliance/regulatory-registry/asbestos.ts records it as
   * an administrative record-keeping rule and states that applying it as a
   * national safety threshold is the defect that registry exists to stop.
   * Australia's presumption year is 2004 — the ban took effect 31 December 2003.
   *
   * So every building from 1990 to 2003 came back with asbestosRisk: null, and
   * a null here is not "unknown", it is "no risk identified" — printed as such
   * by components/RestorationInspectionReportViewer.tsx.
   */
  it("flags a 1995 building, which the 1990 rule cleared", () => {
    const result = buildStructuredBasicReport({
      report: baseReport({ buildingAge: "1995" }),
      analysis: null,
      stateInfo: null,
    } as Parameters<typeof buildStructuredBasicReport>[0]);
    // Exact, not truthy. `toBeTruthy()` accepts "PRE-1990_BUILDING" — the very
    // value being removed — so it would have passed against the defect.
    expect(result.hazards.asbestosRisk).toBe("PRE-2004_BUILDING");
    expect(result.hazards.leadRisk).toBe("POST-1970_NOT_CLEARED");
  });

  it("flags a 2003 building — the ban took effect 31 December 2003", () => {
    const result = buildStructuredBasicReport({
      report: baseReport({ buildingAge: "2003" }),
      analysis: null,
      stateInfo: null,
    } as Parameters<typeof buildStructuredBasicReport>[0]);
    expect(result.hazards.asbestosRisk).toBe("PRE-2004_BUILDING");
    expect(result.hazards.leadRisk).toBe("POST-1970_NOT_CLEARED");
  });

  it("keeps null for lead ONLY when the build year is unknown", () => {
    // Three states, and this is the one that earns the third. Before this, a
    // 1975 building and a building with no recorded year both came back null,
    // so the report said nothing at all about lead in either case -- and for
    // the 1975 one the guidance says something specific: not presumed, and not
    // cleared.
    const unknown = buildStructuredBasicReport({
      report: baseReport({ buildingAge: "" }),
      analysis: null,
      stateInfo: null,
    } as Parameters<typeof buildStructuredBasicReport>[0]);
    expect(unknown.hazards.leadRisk).toBeNull();
    expect(unknown.hazards.asbestosRisk).toBeNull();
  });

  it("does not carry a stale year in the flag's own value", () => {
    // The value was the literal string "PRE-1990_BUILDING", so the wrong
    // threshold travelled downstream inside the answer itself.
    const result = buildStructuredBasicReport({
      report: baseReport({ buildingAge: "1975" }),
      analysis: null,
      stateInfo: null,
    } as Parameters<typeof buildStructuredBasicReport>[0]);
    expect(result.hazards.asbestosRisk).not.toContain("1990");
    expect(result.hazards.asbestosRisk).toContain("2004");
  });
});

describe("buildStructuredBasicReport — compliance & stabilisation terminology", () => {
  it("always includes the core IICRC S500/S520 standards", () => {
    const standards = build().compliance.standards as string[];
    expect(standards).toContain("IICRC S500 (Water Damage Restoration)");
    expect(standards).toContain("IICRC S520 (Mould Remediation)");
  });

  it("uses jurisdictional standards from stateInfo when present", () => {
    const result = buildStructuredBasicReport({
      report: baseReport(),
      analysis: null,
      stateInfo: {
        name: "Queensland",
        whsAct: "WHS Act QLD 2011",
        buildingCode: "QDC",
      },
    } as Parameters<typeof buildStructuredBasicReport>[0]);
    expect(result.compliance.state).toBe("Queensland");
    expect(result.compliance.standards).toContain("WHS Act QLD 2011");
    expect(result.compliance.standards).toContain("QDC");
  });

  it("does not invent Australian or Queensland law when stateInfo is missing", () => {
    const result = build();
    expect(auQldStatuteHits(result.compliance)).toEqual([]);
    expect(auQldLinkHits(result.compliance)).toEqual([]);
  });

  it("NZ jobs cite HSWA 2015 only — no Australian or Queensland statute or link", () => {
    const qld = buildStructuredBasicReport({
      report: baseReport(),
      analysis: null,
      stateInfo: getStateInfo("QLD"),
    } as Parameters<typeof buildStructuredBasicReport>[0]);
    expect(
      auQldStatuteHits(qld.compliance),
      "AU control: a QLD structured report must still carry Australian/Queensland statutes so the NZ scan can fail",
    ).not.toEqual([]);

    const result = buildStructuredBasicReport({
      report: baseReport(),
      analysis: null,
      stateInfo: getStateInfo("NZ"),
    } as Parameters<typeof buildStructuredBasicReport>[0]);

    const standards = result.compliance.standards as string[];
    expect(standards).toContain("Health and Safety at Work Act 2015 (NZ)");
    expect(result.compliance.state).toBe("New Zealand");
    expect(result.compliance.workSafetyAuthority).toBe("WorkSafe New Zealand");
    expect(auQldStatuteHits(result)).toEqual([]);
    expect(auQldLinkHits(result)).toEqual([]);
  });

  it("labels phase 1 timeline using ANSI/IICRC S500 'Stabilisation' terminology", () => {
    expect(build().timeline.phase1.description).toBe("Stabilisation (Make-Safe)");
  });
});

describe("buildStructuredBasicReport — classification mapping", () => {
  it("maps the first IICRC classification into the classification section", () => {
    const result = build({
      inspectionData: {
        classifications: [
          {
            category: "Category 2",
            class: "Class 3",
            justification: "Grey water, large volume",
            standardReference: "IICRC S500 §10.5",
          },
        ],
      },
    });
    expect(result.classification).toEqual({
      category: "Category 2",
      class: "Class 3",
      justification: "Grey water, large volume",
      standardReference: "IICRC S500 §10.5",
    });
    // Classification also feeds the incident water category/class.
    expect(result.incident.waterCategory).toBe("Category 2");
    expect(result.incident.waterClass).toBe("Class 3");
  });
});

describe("buildStructuredBasicReport — environmental fallback", () => {
  it("prefers NIR environmental data when present", () => {
    const result = build({
      inspectionData: {
        environmentalData: {
          ambientTemperature: 24,
          humidityLevel: 60,
          dewPoint: 15,
          airCirculation: true,
        },
      },
    });
    expect(result.environmental).toEqual({
      ambientTemperature: 24,
      humidityLevel: 60,
      dewPoint: 15,
      airCirculation: true,
    });
  });

  it("derives a dew point from psychrometric data when no NIR env data", () => {
    const result = build({
      psychrometricAssessment: { temperature: 25, humidity: 50 },
    });
    // dewPoint = 25 - (100 - 50) / 5 = 15
    expect(result.environmental?.ambientTemperature).toBe(25);
    expect(result.environmental?.humidityLevel).toBe(50);
    expect(result.environmental?.dewPoint).toBe(15);
  });
});

// RA-7006 Gap 3 + Gap 5 — liability-locking regression tests.
describe("buildStructuredBasicReport — mould-detected flag gates air movers (Gap 3)", () => {
  it("biologicalMouldDetected=true forces a mould-safe Phase 1 (no air movers)", () => {
    const result = buildStructuredBasicReport({
      report: { id: "r1", biologicalMouldDetected: true },
      analysis: null,
      stateInfo: {},
      scopeAreas: [{ name: "Lounge", length: 6, width: 5, wetPercentage: 100 }],
    });
    const plan = result.equipmentPlan;
    expect(plan).toBeTruthy();
    const phase1 = plan.phases[0];
    expect(phase1.airMoversAllowed).toBe(false);
    expect(
      phase1.lines.some((l: any) => l.kind === "air_mover"),
    ).toBe(false);
  });
});

describe("buildStructuredBasicReport — contents manifest surfaced (Gap 5)", () => {
  it("passes the contents manifest through to the report data", () => {
    const manifest = { items: [{ description: "Sofa", estimatedValueAud: 1200 }] };
    const result = buildStructuredBasicReport({
      report: { id: "r1" },
      analysis: null,
      stateInfo: {},
      contentsManifest: manifest,
    });
    expect(result.contentsManifest).toEqual(manifest);
  });
});
