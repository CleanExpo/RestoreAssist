/**
 * Inspection -> report form prefill.
 *
 * WHY THIS EXISTS. The inspections list links "Generate report" to
 * `/dashboard/reports/new?inspectionId=<id>`, and that page has never read the
 * parameter. A technician who has just recorded the address, postcode, their own
 * name, the attendance date and the water classification lands on an empty form
 * and types all of it again. The second copy is then free to disagree with the
 * first, which is the failure class this codebase keeps paying for: one fact,
 * two surfaces, no owner.
 *
 * WHY IT IS A MODULE AND NOT AN EFFECT IN THE PAGE. The page already carries one
 * hand-rolled mapping (guided-interview -> form fields) written inline. A second
 * inline mapping would be the same fact computed two ways. This module is the one
 * owner of "what a report form can learn from an inspection", it is pure, and it
 * is tested without a database.
 *
 * THE RULE IT FOLLOWS. A field the inspection does not record is ABSENT from the
 * output -- never "" and never a default. An empty string is indistinguishable
 * from a value the technician deliberately cleared, and a default is worse: it
 * asserts something nobody recorded.
 *
 * The example this comment used to give was wrong and is corrected here. It said
 * the guided-interview path in app/dashboard/reports/new/page.tsx defaults
 * `hazardType` to "WATER_DAMAGE" so an asbestos job silently claims to be a
 * water job. The CODE does say that -- but the branch cannot execute. Nothing in
 * this repository ever writes the `interviewData` query parameter that branch
 * reads, and there is no `formFieldId: "hazardType"` in
 * lib/interview/question-templates.ts for the panel's own fallback to match.
 * It is a half-built handoff, not a live defect, and calling it live overstated
 * the evidence. The rule above stands on its own merits.
 */

import { offeredJobType } from "@/lib/claims/claim-profiles";
import { normalizeClaimType } from "@/lib/evidence/claim-type";
import { getInsurerProfile, isValidInsurerId } from "@/lib/insurer-profiles";

/**
 * The subset of an Inspection this mapping reads. Declared structurally rather
 * than as a Prisma type so the pure function stays testable without a client,
 * and so widening the query cannot silently widen the mapping.
 */
export interface InspectionPrefillSource {
  inspectionNumber?: string | null;
  /** RA-8495: the organisation's own job number (office intake), when issued. */
  jobNumber?: string | null;
  propertyAddress?: string | null;
  propertyPostcode?: string | null;
  inspectionDate?: Date | string | null;
  technicianName?: string | null;
  lossDescription?: string | null;
  claimType?: string | null;
  propertyYearBuilt?: number | null;
  propertyWallConstruction?: string | null;
  propertyWallMaterial?: string | null;
  waterDamageClassification?: {
    waterCategory?: string | null;
    damageClass?: string | null;
    lossSourceType?: string | null;
  } | null;
  /** Ordered newest-first by the caller; the first final row wins. */
  classifications?: Array<{
    category?: string | null;
    class?: string | null;
    isFinal?: boolean | null;
  }> | null;
  /** RA-8495: the insurer's claim number, as the job records it. */
  claimNumber?: string | null;
  /** The insurer template (lib/insurer-profiles.ts) the job's insurer panel shows. */
  insurerTemplateId?: string | null;
  /** The linked InsurerProfile row; only its name is read. */
  insurerProfile?: { name?: string | null } | null;
  /**
   * RA-8878: the job's client, ONLY as the caller may see it. The route reads
   * it through the caller's client reach and passes null when the caller
   * cannot reach it, so this module never decides who may see a client.
   */
  client?: {
    name?: string | null;
    contactPerson?: string | null;
    phone?: string | null;
    email?: string | null;
  } | null;
}

/** Report form field names, as `ReportWorkflow` and the Report model use them. */
export type ReportPrefillFields = Partial<{
  jobNumber: string;
  propertyAddress: string;
  propertyPostcode: string;
  technicianName: string;
  technicianAttendanceDate: string;
  technicianFieldReport: string;
  hazardType: string;
  /** RA-8899 PR2: the New Report job type the inspection's claim type names. */
  jobType: string;
  buildingAge: number;
  structureType: string;
  waterCategory: string;
  waterClass: string;
  sourceOfWater: string;
  clientName: string;
  clientContactDetails: string;
  claimReferenceNumber: string;
  insurerName: string;
}>;

export interface ReportPrefill {
  fields: ReportPrefillFields;
  /** Field names actually populated, in a stable order, for the UI's count. */
  filled: string[];
}

/**
 * `LossSourceType` is a category; `Report.sourceOfWater` is prose that
 * components/reports/damage-report-view.tsx drops into a client-facing sentence,
 * "Water entered the property from <source>." So these read as the tail of that
 * sentence rather than as enum labels -- "from PLUMBING" is not something to put
 * in front of a homeowner.
 *
 * UNKNOWN is deliberately absent. An unrecorded source is not a source, and
 * "Water entered the property from unknown" states a finding nobody made.
 */
const LOSS_SOURCE_PROSE: Record<string, string> = {
  PLUMBING: "a plumbing failure",
  ROOF: "the roof",
  APPLIANCE: "an appliance failure",
  FLOOD: "flooding",
  GROUNDWATER: "groundwater",
  CONDENSATION: "condensation",
  HVAC: "the HVAC system",
};

/** "CAT_2" -> "2", "CLASS_3" -> "3". Report stores the bare digit. */
function digitSuffix(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const m = /^(?:CAT|CLASS)_(\d)$/.exec(value.trim().toUpperCase());
  return m ? m[1] : undefined;
}

/** A bare digit, from either the enum form or a column that already holds one. */
function classificationDigit(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d$/.test(trimmed)) return trimmed;
  return digitSuffix(trimmed);
}

function isoDate(value: Date | string | null | undefined): string | undefined {
  if (!value) return undefined;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return undefined;
  return d.toISOString().slice(0, 10);
}

function text(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Fields this mapping will NOT populate, and why. Kept in code rather than in a
 * commit message so the next person adding one has to argue with the reason.
 *
 * - `affectedArea`. Report.affectedArea's schema comment says square footage;
 *   AffectedArea.affectedAreaSqm is square metres (RA-7001) and its sq ft column
 *   is deprecated. NO consumer settles it: the only reader is excel-export.ts,
 *   which prints the number with no unit and no conversion. Summing m² into a
 *   field that may mean sq ft is a silent 10.76x error in a document that prices
 *   work. Leave it for a human until the column's unit is decided.
 * - `insuranceType`. The TYPE of insurance (building, contents, landlord),
 *   which the job does not record. The insurer's name is a different field,
 *   `insurerName`, and is prefilled. (This list once also named the client
 *   name, client contact and claim number as "not columns on Inspection";
 *   RA-8495 added clientId and claimNumber, and RA-8878 prefills them.)
 * - `incidentDate`. Derivable only as inspectionDate minus
 *   AffectedArea.timeSinceLoss, which is an inference, not a record. A date on a
 *   report reads as observed; this one would not be.
 */
export const DELIBERATELY_NOT_PREFILLED = [
  "affectedArea",
  "insuranceType",
  "incidentDate",
] as const;

/**
 * The insurer recorded on the job, by name. The template comes first because
 * it is what the job's insurer panel shows and both writers derive the
 * profile link from it; the linked profile's name is the fallback. Never the
 * INSURER_LABELS group label ("IAG (NRMA, CGU, SGIO, SGIC)"), which names a
 * group rather than the insurer. `isValidInsurerId` is an own-key check, so a
 * stored "constructor" cannot reach a prototype property.
 */
export function insurerNameFor(source: Pick<InspectionPrefillSource, "insurerTemplateId" | "insurerProfile">): string | undefined {
  const templateId = source.insurerTemplateId?.trim();
  if (templateId && isValidInsurerId(templateId)) {
    const name = text(getInsurerProfile(templateId)?.name);
    if (name) return name;
  }
  return text(source.insurerProfile?.name);
}

/** The client's contact person, phone and email that are recorded, joined by ", ". */
function contactDetails(client: NonNullable<InspectionPrefillSource["client"]>): string | undefined {
  const parts = [client.contactPerson, client.phone, client.email]
    .map((value) => text(value))
    .filter((value): value is string => value !== undefined);
  return parts.length > 0 ? parts.join(", ") : undefined;
}

/**
 * Map an inspection onto the report form's fields.
 *
 * Pure: no database, no clock, no I/O. Every field it emits is a value the
 * inspection actually recorded; a field the inspection does not record is
 * ABSENT from the result rather than `""` or a default, so the form can tell
 * "not recorded" from "recorded as nothing". See DELIBERATELY_NOT_PREFILLED for
 * the fields this will never populate and why.
 *
 * @param inspection Narrow projection of an Inspection; see the interface.
 * @returns The fields to pre-fill, and their names in a stable order.
 */
export function buildReportPrefill(
  inspection: InspectionPrefillSource,
): ReportPrefill {
  const fields: ReportPrefillFields = {};

  const set = <K extends keyof ReportPrefillFields>(
    key: K,
    value: ReportPrefillFields[K] | undefined,
  ) => {
    if (value !== undefined) fields[key] = value;
  };

  // RA-8495: the office quotes its own number (e.g. DRC-0001) to builders and
  // adjusters, so the report carries it; older jobs fall back to the NIR number.
  set("jobNumber", text(inspection.jobNumber) ?? text(inspection.inspectionNumber));
  set("propertyAddress", text(inspection.propertyAddress));
  set("propertyPostcode", text(inspection.propertyPostcode));
  set("technicianName", text(inspection.technicianName));
  set("technicianAttendanceDate", isoDate(inspection.inspectionDate));
  set("technicianFieldReport", text(inspection.lossDescription));

  // Report `hazardType` is water-centric legacy — only copy canonical loss
  // families that belong on a damage report. Other claim stamps (asbestos,
  // contents, carpet, …) stay absent so we never print the wrong hazard family.
  const stamp = inspection.claimType?.trim().toUpperCase();
  const jobType = normalizeClaimType(inspection.claimType);
  const REPORT_HAZARD_JOB_TYPES = new Set([
    "WATER_DAMAGE",
    "FIRE_SMOKE",
    "MOULD",
    "STORM",
  ]);
  // Odour jobs share fire workflow steps but must not claim "fire/smoke" on reports.
  if (
    stamp &&
    stamp !== "ODOUR" &&
    jobType &&
    REPORT_HAZARD_JOB_TYPES.has(jobType)
  ) {
    fields.hazardType = jobType;
  }

  // RA-8899 PR2 (spec §28.2): preselect the New Report job type when the
  // inspection's claim type names an offered one. It only preselects; the
  // technician can change it. Unoffered types (Mould, Fire, Contents...) are
  // left for the technician to choose.
  const offered = offeredJobType(inspection.claimType);
  if (offered) fields.jobType = offered.id;

  // Report.buildingAge is the YEAR BUILT, not an age in years. Downstream
  // asbestos and lead logic reads it as a construction year and resolves the
  // presumption threshold from the registry (asbestos.presumption-year.au /
  // .nz), so converting it to an age here would silently move older properties
  // out of that assessment. Copy the year straight across.
  //
  // This comment previously named a threshold of its own, and named the WRONG
  // one -- check:regulatory-registry rejected it, correctly. The registry
  // records that date as a Queensland record-keeping exemption, not a national
  // safety threshold, and says in as many words that treating it as one is the
  // defect the registry was built to stop. A year does not belong in a comment
  // here; the registry entry is where it lives.
  if (
    typeof inspection.propertyYearBuilt === "number" &&
    Number.isInteger(inspection.propertyYearBuilt)
  ) {
    fields.buildingAge = inspection.propertyYearBuilt;
  }

  set(
    "structureType",
    text(inspection.propertyWallConstruction) ??
      text(inspection.propertyWallMaterial),
  );

  // The dedicated classification row is the newer, gated record (IICRC S500:2021
  // §7), so it wins. The Classification table is the older AI-classifier output
  // and only a row marked final may stand in for it.
  const wdc = inspection.waterDamageClassification;
  const finalClassification = (inspection.classifications ?? []).find(
    (c) => c?.isFinal,
  );

  set(
    "waterCategory",
    classificationDigit(wdc?.waterCategory) ??
      classificationDigit(finalClassification?.category),
  );
  set(
    "waterClass",
    classificationDigit(wdc?.damageClass) ??
      classificationDigit(finalClassification?.class),
  );

  const lossSource = wdc?.lossSourceType?.trim().toUpperCase();
  if (lossSource && LOSS_SOURCE_PROSE[lossSource]) {
    fields.sourceOfWater = LOSS_SOURCE_PROSE[lossSource];
  }

  // RA-8878: the client as the caller may see it (see InspectionPrefillSource).
  if (inspection.client) {
    set("clientName", text(inspection.client.name));
    set("clientContactDetails", contactDetails(inspection.client));
  }
  set("claimReferenceNumber", text(inspection.claimNumber));
  set("insurerName", insurerNameFor(inspection));

  return { fields, filled: Object.keys(fields) };
}
