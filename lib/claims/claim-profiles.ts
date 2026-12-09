/**
 * Claim type profiles (RA-8899).
 *
 * The single owner of everything that differs by claim type: the stored
 * hazardType value, the report number prefix, what the main PDF prints, and
 * whether the AI writers may run. Adding a claim type means adding one entry
 * to CLAIM_PROFILES. Spec: .claude/done/spm/2026-12-04-forensic-job-type/spec.md
 * §20.2 and §24.1.
 *
 * Nothing may read the claim type back from a report title: the prefix is a
 * snapshot taken when the report is created.
 */
import { deriveIicrcClaimTypeFromHazardType } from "@/lib/iicrc-inclusion-check";
import {
  CLAIM_TYPE_PICKER_OPTIONS,
  reportAlignedStandard,
  type IicrcClaimType,
  type StandardKey,
} from "@/lib/nir-standards-mapping";

export type ClaimProfileId = IicrcClaimType;

export interface ClaimProfile {
  id: ClaimProfileId;
  /** The picker label, taken from CLAIM_TYPE_PICKER_OPTIONS, never retyped. */
  label: string;
  /** The label without its standard, e.g. "Trauma / Biohazard". */
  shortLabel: string;
  /** The exact value written to Report.hazardType for this claim type. */
  hazardType: "Water" | "Biohazard" | "Mould" | "Fire";
  reportPrefix: "WD" | "BH" | "MD" | "FD";
  /** Offered by the New Report wizard. Only complete profiles are. */
  offeredInNewReport: boolean;
  /** The wizard shows the water-only steps (moisture, category, drying). */
  waterSteps: boolean;
  /** The IICRC standard this claim type is aligned to. */
  standard: StandardKey;
  /** Printed under the main PDF title. */
  pdfSubtitle: string;
  /** "water" prints the S500 water classification; "claim" prints the claim type and its standard. */
  pdfClassification: "water" | "claim";
  /** "water" runs today's water-frame AI writers; "unavailable" refuses them. */
  aiWriters: "water" | "unavailable";
  /** The interview job type the report page starts, or null for none. */
  interviewJobType: string | null;
}

function pickerLabel(id: ClaimProfileId): string {
  const option = CLAIM_TYPE_PICKER_OPTIONS.find((o) => o.value === id);
  if (!option) throw new Error(`No claim type picker option for ${id}`);
  return option.label;
}

function shortLabelOf(label: string): string {
  return label.replace(/\s*\(.*\)\s*$/, "").trim();
}

function profile(
  input: Omit<ClaimProfile, "label" | "shortLabel">,
): ClaimProfile {
  const label = pickerLabel(input.id);
  return { ...input, label, shortLabel: shortLabelOf(label) };
}

const WATER_PDF_SUBTITLE = "Water Damage — Restorative Drying";

export const CLAIM_PROFILES: readonly ClaimProfile[] = [
  profile({
    id: "WATER",
    hazardType: "Water",
    reportPrefix: "WD",
    offeredInNewReport: true,
    waterSteps: true,
    standard: "S500",
    pdfSubtitle: WATER_PDF_SUBTITLE,
    pdfClassification: "water",
    aiWriters: "water",
    interviewJobType: "WATER_DAMAGE",
  }),
  profile({
    id: "BIOHAZARD",
    hazardType: "Biohazard",
    reportPrefix: "BH",
    offeredInNewReport: true,
    waterSteps: false,
    standard: "S540",
    pdfSubtitle: "Trauma / Biohazard Remediation",
    pdfClassification: "claim",
    aiWriters: "unavailable",
    interviewJobType: null,
  }),
  // Mould and Fire keep today's behaviour (water writers, water PDF lines)
  // until RA-8284 and RA-8276 make them complete. Not offered yet.
  profile({
    id: "MOULD",
    hazardType: "Mould",
    reportPrefix: "MD",
    offeredInNewReport: false,
    waterSteps: true,
    standard: "S520",
    pdfSubtitle: WATER_PDF_SUBTITLE,
    pdfClassification: "water",
    aiWriters: "water",
    interviewJobType: "MOULD_REMEDIATION",
  }),
  profile({
    id: "FIRE",
    hazardType: "Fire",
    reportPrefix: "FD",
    offeredInNewReport: false,
    waterSteps: true,
    standard: "S700",
    pdfSubtitle: WATER_PDF_SUBTITLE,
    pdfClassification: "water",
    aiWriters: "water",
    interviewJobType: "FIRE_DAMAGE",
  }),
];

const PROFILE_IDS = new Set<string>(CLAIM_PROFILES.map((p) => p.id));

export function claimProfileById(id: ClaimProfileId): ClaimProfile {
  const found = CLAIM_PROFILES.find((p) => p.id === id);
  if (!found) throw new Error(`Unknown claim profile ${id}`);
  return found;
}

/**
 * The New Report job type a value names, or null (spec §28.2). Only an exact
 * id of a profile offered in New Report counts: no trimming, no case folding,
 * no legacy spellings. The wizard, the prefill and the save route all call
 * this, so they cannot disagree about which values are a job type.
 */
export function offeredJobType(value: unknown): ClaimProfile | null {
  if (typeof value !== "string") return null;
  return CLAIM_PROFILES.find((p) => p.offeredInNewReport && p.id === value) ?? null;
}

/**
 * RA-8899 PR2: the one wording for a saved job whose profile has no AI
 * writers. The wizard's Review step and the report page's writer tabs both
 * show it, so the two cannot drift. Null when the profile has writers.
 */
export function writersUnavailableNotice(profile: ClaimProfile): string | null {
  return profile.aiWriters === "unavailable"
    ? `Report types and AI writers are not available for ${profile.shortLabel} jobs yet. The job is saved.`
    : null;
}

/**
 * The one decision a screen makes before it shows a writer control (RA-8899
 * PR2): the notice to show instead, or null when the writers may run. Keyed
 * on the creation-time hazardType only, the same first step as
 * resolveClaimProfile(), so an inspection stamp never decides; it logs
 * nothing, because list pages call it once per row on every render.
 */
export function claimWritersNotice(
  hazardType: string | null | undefined,
): string | null {
  return writersUnavailableNotice(
    profileFromHazardType(hazardType) ?? claimProfileById("WATER"),
  );
}

export const CLAIM_TYPE_FIXED_MESSAGE =
  "The claim type is fixed once a job is saved. Start a new job for a different claim type.";

/**
 * RA-8899 PR2 (Phill's ruling, 05/12/2026): a saved job's claim type is fixed,
 * because it decides the steps, the report number and which AI writers run.
 * The one check every route that updates a saved report calls: the refusal
 * message when the request would change the stored claim type, or null. A
 * request that leaves hazardType out, or repeats the stored value, passes, and
 * the caller never writes hazardType on an update.
 */
export function claimTypeChangeRefusal(
  stored: string | null | undefined,
  sent: unknown,
): string | null {
  if (sent === undefined) return null;
  const sentText = sent === null ? "" : typeof sent === "string" ? sent.trim() : null;
  if (sentText !== null && sentText === (stored ?? "").trim()) return null;
  return CLAIM_TYPE_FIXED_MESSAGE;
}

/**
 * The profile the creation-time pick names, or null. Logs nothing, so a screen
 * may call it on every render.
 */
export function profileFromHazardType(
  hazardType: string | null | undefined,
): ClaimProfile | null {
  const id = deriveIicrcClaimTypeFromHazardType(hazardType?.trim());
  return id ? claimProfileById(id) : null;
}

export interface ClaimProfileInput {
  /** Report.hazardType: the claim type picked when the report was created. */
  hazardType?: string | null;
  /**
   * A linked Inspection.claimType. Logged on conflict, never decisive: an
   * assessment save stamps it (spec Amendment 3).
   */
  claimType?: string | null;
}

export interface ResolvedClaimProfile {
  profile: ClaimProfile;
  /** Which resolver step produced the profile. */
  source: "hazardType" | "fallback";
}

function logEvent(event: string, detail: Record<string, unknown>): void {
  console.warn(JSON.stringify({ event, ...detail }));
}

/**
 * Resolve a report's claim profile (spec §24.1 as changed by Amendment 3):
 * 1. hazardType, when it maps to a profile (the creation-time pick);
 * 2. otherwise Water, logging `claim_profile_unrecognised`.
 * A linked Inspection.claimType never decides the profile. Assessment saves
 * stamp it (app/api/inspections/[id]/biohazard-assessment/route.ts), so a
 * Category 3 sewage water job can read BIOHAZARD there. A profiled stamp that
 * disagrees with step 1 is logged as `claim_profile_conflict`.
 */
export function resolveClaimProfile(
  input: ClaimProfileInput,
): ResolvedClaimProfile {
  const hazardType = input.hazardType ?? null;
  const rawClaimType = input.claimType?.trim().toUpperCase() || null;
  const stampedId =
    rawClaimType && PROFILE_IDS.has(rawClaimType)
      ? (rawClaimType as ClaimProfileId)
      : null;

  const fromHazard = profileFromHazardType(hazardType);
  if (fromHazard) {
    if (stampedId && stampedId !== fromHazard.id) {
      logEvent("claim_profile_conflict", {
        hazardType,
        claimType: input.claimType ?? null,
        resolved: fromHazard.id,
      });
    }
    return { profile: fromHazard, source: "hazardType" };
  }

  logEvent("claim_profile_unrecognised", {
    hazardType,
    claimType: input.claimType ?? null,
    resolved: "WATER",
  });
  return { profile: claimProfileById("WATER"), source: "fallback" };
}

/**
 * The IICRC standard a report names: the one owner for the PDF header and
 * footer, the report page's PDF button and the insurer portal (spec §26.2).
 *
 * 1. A profile that prints its own claim classification (Biohazard) names
 *    its own standard, whatever the stamp.
 * 2. Otherwise today's reportAlignedStandard() is kept (RA-7665 / RA-8282),
 *    except that an Inspection.claimType stamp may never make the report name
 *    the standard of a claim-classified profile it does not resolve to. An
 *    assessment save stamps BIOHAZARD on a Category 3 sewage water job.
 */
export function reportStandard(input: ClaimProfileInput): StandardKey | null {
  const profile = resolveClaimProfile(input).profile;
  if (profile.pdfClassification === "claim") return profile.standard;

  const aligned = reportAlignedStandard(input.claimType, input.hazardType);
  const claimedBy = CLAIM_PROFILES.find(
    (p) => p.pdfClassification === "claim" && p.standard === aligned,
  );
  if (claimedBy && claimedBy.id !== profile.id) {
    return reportAlignedStandard(null, input.hazardType);
  }
  return aligned;
}

/** The report number prefix for a report's claim type (WD for legacy water). */
export function reportNumberPrefix(
  hazardType: string | null | undefined,
  claimType?: string | null,
): ClaimProfile["reportPrefix"] {
  return resolveClaimProfile({ hazardType, claimType }).profile.reportPrefix;
}

/** A new report number: PREFIX-YEAR-last six digits of the time. */
export function generateReportNumber(
  prefix: ClaimProfile["reportPrefix"],
  now: Date = new Date(),
): string {
  return `${prefix}-${now.getFullYear()}-${String(now.getTime()).slice(-6)}`;
}
