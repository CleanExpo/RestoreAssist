/** RA-8772: normal inputs, used to show that plain output did not change. */
import type { exportClaimsPDF } from "@/lib/claims-export";
import type { InspectionReportData } from "@/lib/pdf-export";

/**
 * The page HTML is stamped with today's date, so the clock is fixed. The
 * exports print local dates, so every time here is local noon (no "Z"): the
 * printed day is then the same in every time zone.
 */
export const FIXED_NOW = new Date("2026-11-30T12:00:00.000");

const reading = (n: number, moistureContent: number, status?: string) => ({
  readingDate: `2026-11-2${n}T12:00:00.000`,
  location: `Wall ${n}`,
  material: "Plasterboard",
  moistureContent,
  ...(status ? { status } : {}),
});

export const SAMPLE_JOB: InspectionReportData = {
  inspection: {
    inspectionNumber: "NIR-2026-11-ABC123",
    status: "ESTIMATED",
    propertyAddress: "12 Sample Street, Ipswich QLD 4305",
    inspectionDate: "2026-11-21T12:00:00.000",
    createdAt: "2026-11-20T12:00:00.000",
    completedAt: "2026-11-25T12:00:00.000",
    technician: { name: "Sample Technician", licenceNumber: "QLD 100200" },
    damageCategory: "2",
    damageClass: "3",
    affectedAreaM2: 42.5,
    notes: "Carpet lifted in two rooms.",
  },
  areas: [
    { roomName: "Lounge", material: "Clean Water", damageCategory: "1", areaM2: 20 },
    { roomName: "Hall", material: "Grey Water", damageCategory: "2", areaM2: null },
  ],
  moistureReadings: [
    reading(1, 9, "Normal"),
    reading(2, 18, "Elevated"),
    reading(3, 31, "High"),
    reading(4, 12),
  ],
  scopeItems: [
    { description: "Remove wet carpet", quantity: 20, unit: "m2", iicrcReference: "Ref 1", itemType: "remove_carpet" },
    { description: "Sanitise slab", quantity: null, unit: null, iicrcReference: null, itemType: "sanitise" },
    { description: "Dehumidifier hire", quantity: 2, unit: null, itemType: "dehumidifier" },
    { description: "Air mover hire", quantity: 6, unit: "days", itemType: "air_mover" },
    { description: "Other equipment", quantity: null, itemType: "equipment" },
  ],
};

/** Optional parts missing: the other branch of each template choice. */
export const SAMPLE_JOB_BARE: InspectionReportData = {
  inspection: {
    inspectionNumber: "NIR-2026-11-BARE",
    status: "DRAFT",
    propertyAddress: "1 Plain Road",
    createdAt: "2026-11-20T12:00:00.000",
  },
  moistureReadings: Array.from({ length: 25 }, (_, i) => ({
    ...reading(1, i),
    location: `Point ${i}`,
  })),
};

/** Zero and empty values, which a template choice can drop by mistake. */
export const SAMPLE_JOB_ZERO: InspectionReportData = {
  inspection: {
    ...SAMPLE_JOB.inspection,
    affectedAreaM2: 0,
    notes: "",
    technician: { name: "", licenceNumber: "" },
  },
  areas: [{ roomName: "", material: "", damageCategory: "", areaM2: 0 }],
  moistureReadings: [reading(1, 0, "")],
  scopeItems: [{ description: "", quantity: 0, unit: "", iicrcReference: "", itemType: "" }],
};

const issue = {
  category: "IICRC_COMPLIANCE",
  elementName: "Moisture map",
  description: "No moisture map in the report",
  severity: "CRITICAL",
  standardReference: "Ref 2",
  isBillable: true,
  estimatedCost: 150.5,
  estimatedHours: 1.5,
  suggestedLineItem: "Moisture mapping",
};

export const SAMPLE_CLAIM_RESULTS: Parameters<typeof exportClaimsPDF>[0] = [
  {
    fileName: "claim-one.pdf",
    fileId: "f1",
    issues: [
      issue,
      { ...issue, standardReference: undefined, estimatedCost: undefined, severity: "LOW" },
    ],
    missingElements: { moistureMap: 1 },
    scores: { completeness: 70 },
    estimatedMissingRevenue: 150.5,
  },
  { fileName: "claim-two.pdf", fileId: "f2", issues: [], missingElements: {}, scores: {} },
];

export const SAMPLE_CLAIM_SUMMARY = {
  totalFiles: 2,
  totalIssues: 2,
  totalEstimatedMissingRevenue: 150.5,
  averageScores: { completeness: 70.25, standardsCompliance: 55 },
  topIssues: [{ elementName: "Moisture map", severity: "HIGH", count: 2, totalCost: 301 }],
};

export const SAMPLE_CLAIM_SUMMARY_BARE = {
  totalFiles: 0,
  totalIssues: 0,
  totalEstimatedMissingRevenue: 0,
  averageScores: undefined as unknown as Record<string, number>,
};
