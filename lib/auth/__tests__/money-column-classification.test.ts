/**
 * RA-8683 — every text or JSON column on Inspection and Report is classified.
 *
 * The price rule (lib/auth/money-redaction.ts) hides money from a technician
 * by column NAME. Three prose columns were found open one at a time
 * (detailedReport, generatedNarrative, then closeSummary), because a column
 * nobody had looked at was sent as it was. This file turns that deny-list into
 * an allow-list for the two models a job read returns whole: a String or Json
 * column must be in exactly one of three lists, or the test fails and names it.
 *
 *   1. MONEY     the price rule withholds or strips it (the redactor's own
 *                sets; nothing is typed again here).
 *   2. NO_PRICE  no code writes a price into it, with the reason.
 *   3. OPEN      shown to be able to carry a dollar figure, and NOT fixed by
 *                RA-8683. Pinned by name below, so it cannot grow silently.
 *
 * What NO_PRICE does and does not claim. It was decided by tracing each
 * column's writers under app/ and lib/ at d572e0f15. It says no code path
 * writes a price there. It does NOT say a person cannot type one: a "typed"
 * column carries whatever staff type, and the price rule has never read free
 * text. It also does not cover the other models (about 349 text columns across
 * the schema): that sweep stays with RA-8539 item 1.
 *
 * Adding a column: decide which list it belongs to. If code can write a price,
 * a rate, a cost, an invoice total or payment state into it, add its name to
 * the redactor, not to NO_PRICE.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  MONEY_JSON_OR_PROSE_KEYS,
  MONEY_JSON_TEXT_KEYS,
  MONEY_KEYS,
} from "@/lib/auth/money-redaction";

const SCHEMA_PATH = path.resolve(__dirname, "../../../prisma/schema.prisma");

type Model = "Inspection" | "Report";

const ID = "an identifier or a link to another record, set by code";
const FIXED = "one of a fixed set of values chosen from a list or set by code";
const CONTACT = "a name, address or contact detail";
const TYPED =
  "free text typed by staff about the job; no code writes a price into it (a typed price would pass: the rule does not read free text)";
const JSON_BY_VALUE =
  "JSON text; the redactor parses any JSON string and withholds money keys inside it by value";

const NO_PRICE: Record<Model, Record<string, string>> = {
  Inspection: {
    id: ID,
    reportId: ID,
    clientId: ID,
    insurerProfileId: ID,
    insurerTemplateId: ID,
    userId: ID,
    technicianId: ID,
    workspaceId: ID,
    jobNumberOrganizationId: ID,
    inspectionNumber: "the job's own number (NIR-YYYY-MM-XXXX), set by code",
    jobNumber: "the business's job reference",
    claimNumber: "the insurer's claim reference",
    policyNumber: "the insurance policy number",
    propertyCountry: FIXED,
    propertyAddress: CONTACT,
    propertyPostcode: CONTACT,
    technicianName: CONTACT,
    signedByName: CONTACT,
    insuredName: CONTACT,
    insuredPhone: CONTACT,
    insuredEmail: CONTACT,
    smsConsentMobile: CONTACT,
    source: "set by code to MANUAL, OFFICE_INTAKE or DR_NRPG",
    propertyWallMaterial: FIXED,
    propertyWallConstruction: FIXED,
    propertyRoofMaterial: FIXED,
    propertyFloorType: FIXED,
    propertyDataSource: FIXED,
    signatureUrl: "a link to the signature image",
    floorPlanImageUrl: "a link to the floor plan image",
    closePackageStorageKey:
      "a storage path built by code, not a link; the package it names is reached only through a signed link (the handover route has no price check: see the RA-8683 handover)",
    handoverPackageStorageKey:
      "a storage path built by code, not a link; the package it names is reached only through a signed link (the handover route has no price check: see the RA-8683 handover)",
    lossDescription: TYPED,
    officeNotes: TYPED,
  },
  Report: {
    id: ID,
    userId: ID,
    clientId: ID,
    assignedManagerId: ID,
    assignedAdminId: ID,
    propertyId: ID,
    lastEditedBy: ID,
    reportOwnershipAcknowledgedBy: ID,
    workspaceId: ID,
    businessProfileId: ID,
    reportNumber: "the report's own number",
    jobNumber: "the business's job reference",
    claimReferenceNumber: "the insurer's claim reference",
    title:
      "a short title typed by staff, built by code from the address, or an imported job number; no code writes a price into it",
    clientName: CONTACT,
    propertyAddress: CONTACT,
    propertyPostcode: CONTACT,
    clientContactDetails: CONTACT,
    technicianName: CONTACT,
    insurerName: CONTACT,
    builderDeveloperCompanyName: CONTACT,
    builderDeveloperContact: CONTACT,
    builderDeveloperAddress: CONTACT,
    builderDeveloperPhone: CONTACT,
    ownerManagementContactName: CONTACT,
    ownerManagementPhone: CONTACT,
    ownerManagementEmail: CONTACT,
    hazardType: FIXED,
    insuranceType: FIXED,
    reportDepthLevel: FIXED,
    waterCategory: FIXED,
    waterClass: FIXED,
    structureType: FIXED,
    methamphetamineScreen: FIXED,
    biologicalMouldCategory: FIXED,
    technicianFieldReport:
      "the technician's field notes, typed, or taken from an uploaded PDF by a prompt that asks for the narrative only; not shown to be price-free for an imported PDF (see the RA-8683 handover)",
    reportInstructions: TYPED,
    buildingChangedSinceLastInspection: TYPED,
    structureChangesSinceLastInspection: TYPED,
    previousLeakage: TYPED,
    emergencyRepairPerformed: TYPED,
    sourceOfWater: TYPED,
    safetyHazards: TYPED,
    dryingPlan: TYPED,
    accessNotes: TYPED,
    structuralDamage: TYPED,
    contentsDamage: TYPED,
    electricalHazards: TYPED,
    microbialGrowth: TYPED,
    equipmentPlacement: TYPED,
    safetyPlan: TYPED,
    containmentSetup: TYPED,
    decontaminationProcedures: TYPED,
    postRemediationVerification: TYPED,
    technicianReportAnalysis: `${JSON_BY_VALUE}; written by a model from the field notes, address and dates, with no priced input`,
    tier1Responses: `${JSON_BY_VALUE}; typed interview answers`,
    tier2Responses: `${JSON_BY_VALUE}; typed interview answers`,
    tier3Responses: `${JSON_BY_VALUE}; typed interview answers`,
    versionHistory: `${JSON_BY_VALUE}; a change entry that names a money field has its values withheld`,
    geographicIntelligence: `${JSON_BY_VALUE}; postcode weather and council data; no writer found other than the report copy`,
    validationWarnings: `${JSON_BY_VALUE}; no writer found other than the report copy`,
    validationErrors: `${JSON_BY_VALUE}; no writer found other than the report copy`,
    equipmentUsed: `${JSON_BY_VALUE}; attendance notes, contacts and photo links from the request`,
    psychrometricReadings: `${JSON_BY_VALUE}; temperature and humidity readings`,
    psychrometricAssessment: `${JSON_BY_VALUE}; water class, temperature, humidity and drying potential`,
    scopeAreas: `${JSON_BY_VALUE}; room names and dimensions`,
    propertyCover: `${JSON_BY_VALUE}; what the insurance policy covers and its limits, which are not the job's price`,
    contentsCover: `${JSON_BY_VALUE}; what the insurance policy covers and its limits, which are not the job's price`,
    liabilityCover: `${JSON_BY_VALUE}; what the insurance policy covers and its limits, which are not the job's price`,
    businessInterruption: `${JSON_BY_VALUE}; what the insurance policy covers and its limits, which are not the job's price`,
    additionalCover: `${JSON_BY_VALUE}; what the insurance policy covers and its limits, which are not the job's price`,
  },
};

/**
 * Columns shown to be able to carry a dollar figure that RA-8683 does not fix.
 * Each is sent to a technician as it is today. Neither is "no price", so
 * neither may sit in NO_PRICE; both need an owner's decision and a ticket.
 */
const OPEN: Record<Model, Record<string, string>> = {
  Inspection: {
    contentsManifestDraft:
      "holds estimatedValue in AUD for each contents item (app/api/inspections/[id]/contents-manifest/route.ts); already a named limit with a founder question in RA-8494 (see NO_MONEY_TO_TECHNICIAN in technician-no-money.guard.test.ts): a contents valuation, not job pricing",
  },
  Report: {
    description:
      "the QuickBooks import copies an invoice's private note or first line description into it (lib/integrations/quickbooks/client.ts, then app/api/integrations/oauth/[provider]/jobs/route.ts)",
  },
};

const isMoney = (name: string): boolean =>
  MONEY_KEYS.has(name) || MONEY_JSON_TEXT_KEYS.has(name) || MONEY_JSON_OR_PROSE_KEYS.has(name);

/** The String and Json columns of one model, read from schema text. */
function textColumns(schema: string, model: string): string[] {
  const start = schema.search(new RegExp(`^model ${model} \\{\\s*$`, "m"));
  if (start < 0) return [];
  const body = schema.slice(start).split(/\r?\n/).slice(1);
  const out: string[] = [];
  for (const line of body) {
    if (/^\}/.test(line)) break;
    const m = /^\s+(\w+)\s+(String|Json)(\?|\[\])?(\s|$)/.exec(line);
    if (m) out.push(m[1]);
  }
  return out;
}

interface Problems {
  unclassified: string[];
  inTwoLists: string[];
  notInSchema: string[];
  noReason: string[];
}

function classify(
  schema: string,
  model: Model,
  noPrice: Record<string, string>,
  open: Record<string, string>,
): Problems {
  const columns = textColumns(schema, model);
  const problems: Problems = { unclassified: [], inTwoLists: [], notInSchema: [], noReason: [] };
  for (const name of columns) {
    const lists = [isMoney(name), name in noPrice, name in open].filter(Boolean).length;
    if (lists === 0) problems.unclassified.push(`${model}.${name}`);
    if (lists > 1) problems.inTwoLists.push(`${model}.${name}`);
  }
  for (const [name, reason] of [...Object.entries(noPrice), ...Object.entries(open)]) {
    if (!columns.includes(name)) problems.notInSchema.push(`${model}.${name}`);
    if (reason.trim().length < 15) problems.noReason.push(`${model}.${name}`);
  }
  return problems;
}

const CLEAN: Problems = { unclassified: [], inTwoLists: [], notInSchema: [], noReason: [] };
const schema = readFileSync(SCHEMA_PATH, "utf8");

describe("RA-8683 every text or JSON column on Inspection and Report is classified", () => {
  it("the schema reader finds the real columns (an empty read cannot pass)", () => {
    const inspection = textColumns(schema, "Inspection");
    const report = textColumns(schema, "Report");
    expect(inspection).toContain("closeSummary");
    expect(inspection).toContain("generatedNarrative");
    expect(report).toContain("detailedReport");
    expect(inspection.length).toBeGreaterThanOrEqual(36);
    expect(report.length).toBeGreaterThanOrEqual(83);
    // Relations and non-text columns are not read as text columns.
    expect(inspection).not.toContain("completedAt");
    expect(inspection).not.toContain("report");
  });

  for (const model of ["Inspection", "Report"] as const) {
    it(`${model}: each column is in exactly one list, with a reason`, () => {
      expect(classify(schema, model, NO_PRICE[model], OPEN[model])).toEqual(CLEAN);
    });
  }

  it("the saved close summary is a money column", () => {
    expect(isMoney("closeSummary")).toBe(true);
  });

  it("the open list is pinned: it changes only when this line changes", () => {
    expect(Object.keys(OPEN.Inspection)).toEqual(["contentsManifestDraft"]);
    expect(Object.keys(OPEN.Report)).toEqual(["description"]);
  });
});

describe("RA-8683 the classifier can fail (planted schemas)", () => {
  const planted = [
    "model Report {",
    "  id String @id",
    "}",
    "",
    "model Inspection {",
    "  id            String   @id",
    "  completedAt   DateTime?",
    "  newProse      String?  @db.Text",
    "  payload       Json?",
    "  aiSynopsis    String?",
    "  report        Report?",
    "}",
    "",
    "model Other {",
    "  leftAlone String",
    "}",
  ].join("\n");

  it("a column nobody classified is named, text and JSON alike", () => {
    const got = classify(planted, "Inspection", { id: ID }, {});
    expect(got.unclassified).toEqual(["Inspection.newProse", "Inspection.payload"]);
  });

  it("a column the price rule withholds may not also be called price-free", () => {
    const got = classify(planted, "Inspection", { id: ID, newProse: TYPED, payload: TYPED, aiSynopsis: TYPED }, {});
    expect(got.inTwoLists).toEqual(["Inspection.aiSynopsis"]);
  });

  it("an entry for a column that is not in the model is named", () => {
    const got = classify(planted, "Inspection", { id: ID, newProse: TYPED, payload: TYPED, leftAlone: TYPED }, {});
    expect(got.notInSchema).toEqual(["Inspection.leftAlone"]);
  });

  it("an entry with no real reason is named", () => {
    const got = classify(planted, "Inspection", { id: ID, newProse: "ok", payload: TYPED }, {});
    expect(got.noReason).toEqual(["Inspection.newProse"]);
  });

  it("positive control: a fully classified planted model is clean", () => {
    expect(classify(planted, "Inspection", { id: ID, newProse: TYPED }, { payload: "carries a dollar figure in a test" })).toEqual(CLEAN);
  });
});
