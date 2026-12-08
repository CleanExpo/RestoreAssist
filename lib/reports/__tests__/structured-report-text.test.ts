// @vitest-environment jsdom
/**
 * RA-8796: the Basic and Enhanced inspection report, printed as text.
 *
 * The data is the real builder output (buildStructuredBasicReport), not a
 * hand-made object, so builder and printer are tested together. jsdom is only
 * here so the on-screen viewer can be rendered for the wording cross-check.
 */
import "@testing-library/jest-dom/vitest";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { buildStructuredBasicReport } from "@/lib/reports/build-structured-report";
import RestorationInspectionReportViewer from "@/components/RestorationInspectionReportViewer";
import { getStateInfo } from "@/lib/state-detection";
import {
  hazardEraObservations,
  leadNotPresumedSentence,
} from "@/lib/reports/hazard-era-wording";
import {
  storedReportToPrintableText,
  structuredReportToText,
} from "@/lib/reports/structured-report-text";

afterEach(cleanup);

const LOGO = "https://cdn.example.test/brand/logo-zqx.png";
const PHOTO_URL = "https://storage.example.test/evidence/zqx-photo-1.jpg";
const FLOOR_URL = "https://storage.example.test/sketch/zqx-floor-1.png";
const FORM_URL = "https://storage.example.test/forms/zqx-signed.pdf";

type BuildInput = Parameters<typeof buildStructuredBasicReport>[0];

/** A report with every section the builder can fill. */
function fullInput(overrides: Record<string, unknown> = {}): BuildInput {
  return {
    report: {
      id: "abcdef1234567890",
      reportNumber: "RA-2026-001",
      reportDepthLevel: "Enhanced",
      clientName: "Jordan Example",
      propertyAddress: "12 Smith Street, Brisbane",
      propertyPostcode: "4000",
      buildingAge: "1950",
      structureType: "Brick veneer",
      accessNotes: "Key under the mat",
      propertyId: "PROP-77",
      jobNumber: "JOB-1042",
      incidentDate: new Date("2026-11-03T00:00:00Z"),
      technicianAttendanceDate: new Date("2026-11-04T00:00:00Z"),
      technicianName: "Sam Technician",
      claimReferenceNumber: "CLM-9001",
      insurerName: "Example Insurance",
      estimatedDryingDuration: 4,
      biologicalMouldDetected: true,
      biologicalMouldCategory: "Condition 2",
      methamphetamineScreen: "Negative",
      methamphetamineTestCount: 2,
      technicianFieldReport: "Water entered via the laundry.\nCeiling stained.",
      reportInstructions: "Inspect for the insurer.",
      lastInspectionDate: new Date("2025-05-01T00:00:00Z"),
      previousLeakage: "Yes - kitchen tap in 2024",
      builderDeveloperCompanyName: "Acme Builders",
      builderDeveloperPhone: "07 5550 0000",
      ownerManagementContactName: "Pat Owner",
      ownerManagementEmail: "pat@example.test",
    },
    analysis: { waterSource: "Burst flexi hose" },
    stateInfo: getStateInfo("QLD"),
    psychrometricAssessment: {
      waterClass: "Class 2",
      temperature: 24,
      humidity: 70,
      systemType: "LGR",
      dryingPotential: {
        dryingIndex: 62,
        status: "Good",
        recommendation: "Keep the dehumidifier running.",
      },
    },
    scopeAreas: [{ name: "Kitchen", length: 4, width: 3, height: 2.4, wetPercentage: 50 }],
    equipmentSelection: [{ groupId: "lgr-85", quantity: 2, dailyRate: 0 }],
    pricingConfig: { dehumidifierLGRDailyRate: 85 },
    inspectionData: {
      environmentalData: {
        ambientTemperature: 24,
        humidityLevel: 70,
        dewPoint: 18,
        airCirculation: true,
      },
      moistureReadings: [
        { location: "Kitchen", surfaceType: "Plasterboard", moistureLevel: 22, depth: "10mm" },
      ],
      affectedAreas: [{ roomZoneId: "Kitchen", description: "Wet floor and wall" }],
      classifications: [
        {
          category: "Category 2",
          class: "Class 3",
          justification: "Grey water",
          standardReference: "As stored on the job",
        },
      ],
      scopeItems: [
        { isSelected: true, description: "Remove wet carpet", quantity: 12, unit: "m2", justification: "Saturated" },
      ],
      costEstimates: [
        { description: "Carpet removal", quantity: 12, unit: "m2", rate: 10, total: 120 },
      ],
      photos: [{ url: PHOTO_URL, caption: "Kitchen wall", category: "site_damage" }],
    },
    floorPlans: [
      { floorNumber: 1, floorLabel: "Ground floor", imageUrl: FLOOR_URL, source: "sketch" },
    ],
    signedAuthorityForms: [
      { id: "f1", name: "Authority to proceed", pdfUrl: FORM_URL, completedAt: new Date("2026-11-04T00:00:00Z") },
    ],
    contentsManifest: {
      items: [{ description: "Sofa", category: "soft_furnishings", room: "Lounge", estimatedValueAud: 1200 }],
      totalEstimatedValueAud: 1200,
    },
    tier1: { T1_Q1_propertyType: "House", T1_Q7_hazards: ["Mould growth"] },
    tier2: { T2_Q2_waterMigrationPattern: "Towards the hallway" },
    tier3: { T3_Q1_timelineRequirements: "Within 5 days" },
    businessInfo: {
      businessName: "Example Restoration",
      businessLogo: LOGO,
      businessABN: "11 111 111 111",
      businessPhone: "07 5550 1111",
      businessEmail: "office@example.test",
    },
    ...overrides,
  } as BuildInput;
}

const build = (overrides: Record<string, unknown> = {}) =>
  buildStructuredBasicReport(fullInput(overrides));

function text(overrides: Record<string, unknown> = {}): string {
  const result = structuredReportToText(build(overrides));
  expect(result).not.toBeNull();
  return result as string;
}

const headings = (value: string) =>
  value
    .split("\n")
    .filter((line) => /^#{1,6} /.test(line))
    .map((line) => line.replace(/^#+ /, ""));

describe("structuredReportToText: only the restoration report is printable", () => {
  it("returns null for the legacy visual format, other objects and non-objects", () => {
    expect(
      structuredReportToText({ header: { title: "x" }, summaryMetrics: { a: 1 } }),
    ).toBeNull();
    expect(structuredReportToText({ type: "something_else" })).toBeNull();
    for (const value of [null, undefined, "restoration_inspection_report", 7, [], [{ type: "restoration_inspection_report" }]]) {
      expect(structuredReportToText(value)).toBeNull();
    }
  });

  it("storedReportToPrintableText parses the stored string and refuses everything else", () => {
    const json = JSON.stringify(build());
    expect(storedReportToPrintableText(json)).toBe(
      structuredReportToText(JSON.parse(json)),
    );
    expect(storedReportToPrintableText(json)).toContain("Executive Summary");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(storedReportToPrintableText("{not json")).toBeNull();
    expect(storedReportToPrintableText('{"header":{},"summaryMetrics":{}}')).toBeNull();
    expect(storedReportToPrintableText("plain text")).toBeNull();
    expect(storedReportToPrintableText(null)).toBeNull();
  });
});

describe("structuredReportToText: a full report from the real builder", () => {
  it("prints the sections in the order the screen shows them", () => {
    const order = headings(text());
    const expected = [
      "Professional Restoration Inspection Report",
      "The Following Observations are noted:",
      "Executive Summary",
      "Residential Restoration Inspection Form",
      "Inspector Information",
      "Structure Information",
      "Previous Maintenance and Repair Work",
      "Property & Incident Information",
      "Property Information",
      "Incident Details",
      "Tier 1: Critical Assessment",
      "Tier 2: Enhanced Assessment",
      "Environmental Conditions & Classification",
      "Environmental Data",
      "IICRC Classification",
      "Psychrometric Assessment",
      "Affected Areas",
      "Area 1: Kitchen",
      "Detailed Moisture Readings",
      "Hazards Assessment",
      "Equipment Deployment",
      "Compliance & Standards",
      "Contents Manifest",
      "Recommendations & Considerations",
      "Required PPE",
      "Equipment & Safety Plan",
      "Floor Plans",
      "Signed Client Authorisations",
      "Scope of Works",
      "Preliminary Cost Estimate",
      "Photographic Evidence",
      "Technician Field Notes",
    ];
    expect(order).toEqual(expected);
  });

  it("prints the named fields, in plain words", () => {
    const out = text();
    for (const expected of [
      "Business: Example Restoration",
      "Report number: RA-2026-001",
      "Prepared by: Sam Technician",
      "Prepared for: Jordan Example",
      "Job No: JOB-1042",
      "Site address: 12 Smith Street, Brisbane, 4000, Queensland",
      "Claim Reference: CLM-9001",
      "Insurer: Example Insurance",
      "Water Source: Burst flexi hose",
      "Builder/Dev company name: Acme Builders",
      "Owner/Mgmt contact: Pat Owner",
      "Was there previous leakage?: Yes - kitchen tap in 2024",
      "Property Type: House",
      "Water Migration Pattern: Towards the hallway",
      "Temperature: 24°C",
      "Drying Index: 62",
      "Recommendation: Keep the dehumidifier running.",
      "Category: Category 2",
      "Kitchen; Surface type: Plasterboard; Moisture level: 22 %; Depth: 10mm",
      "Methamphetamine Screen: Negative",
      "Sofa; Lounge; soft furnishings; $1,200.00",
      "Authority to proceed (signed ",
      "Remove wet carpet: 12 m2. Saturated",
      "Carpet removal; Quantity: 12 m2; Rate: $10.00; Total: $120.00",
      "Water entered via the laundry.",
      "Ceiling stained.",
    ]) {
      expect(out).toContain(expected);
    }
    // Tier 3 belongs to the Optimised depth only, as on the screen.
    expect(out).not.toContain("Tier 3");
  });

  it("an Optimised report also prints Tier 3", () => {
    const optimised = buildStructuredBasicReport(
      fullInput({ report: { ...fullInput().report, reportDepthLevel: "Optimised" } }),
    );
    const out = structuredReportToText(optimised) as string;
    expect(out).toContain("Tier 3: Optimised Assessment");
    expect(out).toContain("Timeline Requirements: Within 5 days");
  });

  it("contains no JSON syntax and none of the builder's key names", () => {
    const out = text();
    expect(out).not.toContain('{"');
    expect(out).not.toContain('":');
    expect(out).not.toContain("restoration_inspection_report");
    for (const key of ["businessLogo", "dateGenerated", "estimatedDuration", "ampsEach", "rateNote"]) {
      expect(out).not.toContain(key);
    }
    expect(out).not.toMatch(/\[object Object\]/);
  });

  it("is the same wording the screen shows for the hazard flags (cross-check against the viewer)", () => {
    const report = build();
    const { container } = render(
      React.createElement(RestorationInspectionReportViewer, { data: report }),
    );
    const screen = container.textContent ?? "";
    const out = structuredReportToText(report) as string;
    const sentences = [
      ...hazardEraObservations(report.hazards),
      // The screen's hazard panel: advice that follows the compliance sentence.
      "Licensed asbestos assessor consultation recommended before any demolition or structural work.",
      "Appropriate PPE and containment measures required.",
    ];
    expect(report.hazards.asbestosRisk).toMatch(/^PRE-\d{4}_BUILDING$/);
    for (const sentence of sentences) {
      // Positive control: the screen really prints it...
      expect(screen).toContain(sentence);
      // ...and so does the package text.
      expect(out).toContain(sentence);
    }
  });
});

describe("rule 1: a price that is not set is never $0.00", () => {
  const blocked = () =>
    text({ pricingConfig: { dehumidifierLGRDailyRate: null } });

  it("prints Rate not set for the equipment line", () => {
    const out = blocked();
    expect(out).toContain("Daily rate: Rate not set");
    expect(out).toContain("Total cost: Rate not set");
    expect(out).not.toContain("$0.00");
  });

  it("prints Rate not set in the cost estimate rows built from equipment", () => {
    const { costEstimates: _kept, ...withoutEstimates } = fullInput().inspectionData;
    const out = text({
      inspectionData: withoutEstimates,
      pricingConfig: { dehumidifierLGRDailyRate: null },
    });
    expect(out).toContain("Rental; Quantity: 2 unit; Rate: Rate not set; Total: Rate not set");
    expect(out).not.toContain("$0.00");
  });

  it("control: a set rate prints its amount", () => {
    const out = text();
    expect(out).toContain("Daily rate: $85.00");
    expect(out).toContain("Total cost: $680.00");
  });

  it("a null price anywhere reads Rate not set, not $0.00", () => {
    const report = build({ inspectionData: undefined, equipmentSelection: undefined });
    report.costEstimates = [
      { description: "Mystery item", quantity: 2, unit: "unit", rate: null, subtotal: null, total: null },
    ];
    const out = structuredReportToText(report) as string;
    expect(out).toContain("Mystery item; Quantity: 2 unit; Rate: Rate not set; Total: Rate not set");
    expect(out).not.toContain("$0.00");
  });
});

describe("rule 2: a blocked equipment total is never a number (RA-8281)", () => {
  it("a blocked line blocks the total, and the cached total is never read", () => {
    const report = build({ pricingConfig: { dehumidifierLGRDailyRate: null } });
    // The trap: a cached figure that would read as money if it were used.
    report.equipmentTotal = 999;
    report.summary.totalCost = null;
    const out = structuredReportToText(report) as string;
    expect(out).toContain("Total Equipment Cost: Rate not set");
    expect(out).not.toContain("999");
    expect(out).toContain("Preliminary cost estimate: Rate not set.");
  });

  it("a null total on the report blocks it even when every line has an amount", () => {
    const report = build();
    report.equipmentTotal = null;
    expect(structuredReportToText(report)).toContain("Total Equipment Cost: Rate not set");
  });

  it("control: all lines priced gives the exact sum", () => {
    expect(text()).toContain("Total Equipment Cost: $680.00");
  });

  it("the sum is exact in whole cents", () => {
    const report = build();
    report.equipment = [66.68, 66.68, 66.68].map((total, i) => ({
      name: `Unit ${i}`,
      type: "OTHER",
      quantity: 1,
      dailyRate: total,
      estimatedDuration: 1,
      totalCost: total,
    }));
    report.equipmentTotal = 200.04;
    const out = structuredReportToText(report) as string;
    expect(out).toContain("Total Equipment Cost: $200.04");
    expect(out).not.toContain("200.04000000000002");
  });
});

describe("rule 3: empty and null fields are left out", () => {
  it("prints no 'null', 'undefined' or empty label for a nearly empty report", () => {
    const report = buildStructuredBasicReport({
      report: { id: "abcdef1234567890" },
      analysis: null,
      stateInfo: null,
    } as BuildInput);
    const out = structuredReportToText(report) as string;
    expect(out).not.toMatch(/\bnull\b/i);
    expect(out).not.toMatch(/\bundefined\b/i);
    expect(out).not.toMatch(/NaN/);
    // No label with nothing after it: a line ending in a colon introduces bullets.
    const all = out.split("\n");
    all.forEach((line, i) => {
      if (/:\s*$/.test(line)) expect(all[i + 1] ?? "").toMatch(/^- /);
    });
    // No heading that has no content below it.
    const lines = out.split("\n");
    lines.forEach((line, i) => {
      if (/^#{1,6} /.test(line)) {
        expect(lines[i + 1] ?? "").not.toBe("");
        expect(i + 1).toBeLessThan(lines.length);
      }
    });
    // The report still says what it is.
    expect(out).toContain("Executive Summary");
  });

  it("drops literal 'null' and 'undefined' text and non-text values", () => {
    const report = build();
    report.property.clientName = "null";
    report.property.clientCompany = undefined;
    report.property.structureType = "undefined";
    report.property.accessNotes = { nested: true };
    report.incident.insurerName = 12;
    const out = structuredReportToText(report) as string;
    expect(out).not.toContain("Prepared for");
    expect(out).not.toContain("Structure Type");
    expect(out).not.toContain("Access Notes");
    expect(out).not.toContain("[object Object]");
    expect(out).toContain("Insurer: 12");
  });

  it("a section with no content is left out entirely", () => {
    const out = text({
      floorPlans: [],
      signedAuthorityForms: [],
      contentsManifest: null,
      tier1: null,
      tier2: null,
      tier3: null,
    });
    const order = headings(out);
    for (const gone of ["Floor Plans", "Signed Client Authorisations", "Contents Manifest", "Tier 1: Critical Assessment"]) {
      expect(order).not.toContain(gone);
    }
  });
});

describe("rule 4: no URL is printed", () => {
  it("prints neither the logo, a photo, a floor plan nor a signed form address", () => {
    const report = build();
    const out = structuredReportToText(report) as string;
    // Positive control: the report really carries them.
    const stored = JSON.stringify(report);
    for (const url of [LOGO, PHOTO_URL, FLOOR_URL, FORM_URL]) {
      expect(stored).toContain(url);
      expect(out).not.toContain(url);
    }
    expect(out).not.toMatch(/https?:\/\//i);
    // The counts and captions are there instead.
    expect(out).toContain("1 photograph recorded for this job.");
    expect(out).toContain("- Kitchen wall");
    expect(out).toContain("1 floor plan recorded for this job:");
    expect(out).toContain("- Ground floor");
  });

  it("a photo whose caption is itself an address is counted, not captioned", () => {
    const report = build();
    report.photos = [{ url: PHOTO_URL, caption: PHOTO_URL, location: PHOTO_URL, category: null }];
    const out = structuredReportToText(report) as string;
    expect(out).toContain("1 photograph recorded for this job.");
    expect(out).not.toMatch(/https?:\/\//i);
  });
});

describe("rule 4b: words the technician typed print as typed (ruling 08/12/2026)", () => {
  it("a link written inside notes, a caption or a field prints exactly as typed, as on screen", () => {
    const report = build();
    report.technicianNotes =
      'Mould behind the vanity. See https://example.com/lab/a1 for the lab file. Quoted "https://example.com/q" and <https://example.com/b>.';
    report.photos = [
      { url: PHOTO_URL, caption: "Kitchen wall www.example.com/p/9 close up", location: null, category: null },
    ];
    report.property.accessNotes = "Key at http://example.com/k?x=1.";
    const out = structuredReportToText(report) as string;
    expect(out).toContain(
      'Mould behind the vanity. See https://example.com/lab/a1 for the lab file. Quoted "https://example.com/q" and <https://example.com/b>.',
    );
    expect(out).toContain("- Kitchen wall www.example.com/p/9 close up");
    expect(out).toContain("Access Notes: Key at http://example.com/k?x=1.");
    // The system links stored on the same report still never print.
    for (const url of [LOGO, PHOTO_URL, FLOOR_URL, FORM_URL]) {
      expect(out).not.toContain(url);
    }
  });

  it("control: ordinary words that look a little like an address are kept", () => {
    const report = build();
    report.technicianNotes = "Moisture data: 5 readings. Ratio 3:1 at 10:30 am.";
    const out = structuredReportToText(report) as string;
    expect(out).toContain("Moisture data: 5 readings. Ratio 3:1 at 10:30 am.");
  });
});

describe("rule 5: the hazard era flags use the screen's wording", () => {
  const withFlags = (asbestosRisk: string | null, leadRisk: string | null) => {
    const report = build();
    report.hazards.asbestosRisk = asbestosRisk;
    report.hazards.leadRisk = leadRisk;
    return report;
  };

  it("a pre-presumption building: asbestos and lead sentences, from the shared module", () => {
    const report = withFlags("PRE-2004_BUILDING", "PRE-1970_BUILDING");
    const out = structuredReportToText(report) as string;
    for (const sentence of hazardEraObservations(report.hazards)) {
      expect(out).toContain(sentence);
    }
    expect(out).toContain("Potential asbestos risk identified (pre-2004 building)");
    expect(out).toContain("Potential lead risk identified (pre-1970 building;");
    expect(out).toContain("Potential Asbestos Risk");
    expect(out).toContain("Potential Lead Risk");
  });

  it("a building after the lead year is not a clearance, and says so", () => {
    const report = withFlags(null, "POST-2010_NOT_CLEARED");
    const out = structuredReportToText(report) as string;
    expect(out).toContain(
      "Lead not presumed from building age (built after 2010, which is not a clearance)",
    );
    expect(out).toContain(leadNotPresumedSentence("POST-2010_NOT_CLEARED"));
    expect(out).toContain("That is not a clearance");
    expect(out).not.toContain("Potential lead risk identified");
    expect(out).not.toContain("**Potential Lead Risk**");
  });

  it("a null flag prints no era sentence at all", () => {
    const out = structuredReportToText(withFlags(null, null)) as string;
    expect(out).not.toMatch(/asbestos|lead-based|Lead not presumed/i);
  });

  it("an unrecognised flag value is passed through, not guessed at", () => {
    const out = structuredReportToText(withFlags("MYSTERY_FLAG", null)) as string;
    expect(out).toContain("Potential asbestos risk identified (MYSTERY_FLAG)");
  });
});

describe("money and standards", () => {
  it("prints dollars through the locale helper", () => {
    expect(text()).toContain("$1,200.00");
  });

  it("prints the stored standards as stored, and adds no standard of its own", () => {
    const report = build();
    report.compliance.standards = ["Stored standard ZQX"];
    const out = structuredReportToText(report) as string;
    expect(out).toContain("- Stored standard ZQX");
    // Nothing this printer writes carries an edition or year: the opening and
    // closing statements (the screen's own) and the hazard lines. Stored text
    // (the builder's recommendations and PPE clauses) is printed as stored.
    const mine = [
      ...out.slice(out.indexOf("## Executive Summary"), out.indexOf("## Residential")).split("\n"),
      ...out.slice(out.indexOf("## Hazards Assessment"), out.indexOf("## Equipment Deployment")).split("\n"),
    ];
    for (const line of mine) {
      expect(line).not.toMatch(/IICRC\s+S\d{3}[^\s]*\s*(19|20)\d{2}|S\d{3}:(19|20)\d{2}/);
    }
    expect(mine.some((l) => /IICRC/.test(l))).toBe(true);
  });

  it("uses Australian and New Zealand spelling in the words it adds", () => {
    const out = text();
    expect(out).not.toMatch(/\b(authorization|colorize|organization|neighbor|color)\b/i);
    expect(out).toContain("Signed Client Authorisations");
  });
});
