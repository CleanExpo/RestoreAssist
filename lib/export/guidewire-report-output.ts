import { standardsWordingCountry } from "@/lib/documents/job-jurisdiction";
import { prisma } from "@/lib/prisma";
import {
  type NirReportOutput,
  type NirTechnician,
  type NirProperty,
  type NirLossClassification,
  type NirScopeLineItem,
  type NirStandardsCitation,
  type NirPhotoManifest,
  type NirEvidenceClearance,
} from "@/lib/nir-guidewire-integration";
import { getPropertyLocationFlags } from "@/lib/nir-location-services";
import {
  currentS500Citations,
  customerStandardDesignation,
  standardEdition,
} from "@/lib/nir-standards-mapping";
import { getNccEdition } from "@/lib/anz/ncc-edition";
import { stateFromPostcode } from "@/lib/anz/postcode-state";
// ─── STATE DERIVATION ─────────────────────────────────────────────────────────

// Maps Australian postcode prefix to state — used when address doesn't include state
const POSTCODE_STATE_MAP: Array<{
  min: number;
  max: number;
  state: NirProperty["state"];
}> = [
  { min: 800, max: 999, state: "NT" }, // NT uses 0800–0999 — match on 3-digit prefix
  { min: 1000, max: 2599, state: "NSW" },
  { min: 2600, max: 2619, state: "ACT" },
  { min: 2620, max: 2899, state: "NSW" },
  { min: 2900, max: 2920, state: "ACT" },
  { min: 2921, max: 2999, state: "NSW" },
  { min: 3000, max: 3999, state: "VIC" },
  { min: 4000, max: 4999, state: "QLD" },
  { min: 5000, max: 5999, state: "SA" },
  { min: 6000, max: 6999, state: "WA" },
  { min: 7000, max: 7999, state: "TAS" },
  { min: 8000, max: 8999, state: "VIC" }, // VIC PO Box range
  { min: 9000, max: 9999, state: "QLD" }, // QLD PO Box range
];

function deriveStateFromPostcode(postcode: string): NirProperty["state"] {
  const num = parseInt(postcode.replace(/\D/g, ""), 10);
  if (isNaN(num)) return "NSW"; // safe fallback
  const match = POSTCODE_STATE_MAP.find((r) => num >= r.min && num <= r.max);
  return match?.state ?? "NSW";
}

/** Extract suburb from address string: "123 Smith St, Parramatta NSW 2150" → "Parramatta" */
function extractSuburb(address: string): string {
  // Try comma split: "123 Street, Suburb State Postcode"
  const parts = address.split(",");
  if (parts.length >= 2) {
    const afterComma = parts[1].trim();
    // Remove trailing state + postcode: "Parramatta NSW 2150" → "Parramatta"
    return afterComma.replace(/\s+[A-Z]{2,3}\s+\d{4}$/, "").trim();
  }
  return "";
}

/** Derive IICRC loss type string from DB category */
function deriveLossType(category: string): string {
  switch (category) {
    case "1":
      return "water-damage";
    case "2":
      return "water-damage";
    case "3":
      return "water-damage";
    default:
      return "water-damage";
  }
}

// ─── SHARED INSPECTION FETCH ──────────────────────────────────────────────────

export async function fetchInspectionForGuidewire(id: string) {
  // RA-1711 batch 4 — tenancy is enforced by callers via assertInspectionTenancy
  // before we get here; this fetch is now id-only.
  return prisma.inspection.findUnique({
    where: { id },
    include: {
      user: { select: { organization: { select: { country: true } } } },
      classifications: {
        select: {
          category: true,
          class: true,
          standardReference: true,
          confidence: true,
        },
      },
      scopeItems: {
        select: {
          id: true,
          itemType: true,
          description: true,
          justification: true,
          quantity: true,
          unit: true,
          isRequired: true,
        },
      },
      costEstimates: {
        select: {
          description: true,
          rate: true,
        },
      },
      // affectedAreas / moistureReadings / environmentalData are loaded by the
      // existing query but not read by buildNirReportOutput. Project to `id`
      // only to bound payload while keeping the relation surface intact.
      affectedAreas: { select: { id: true } },
      moistureReadings: { select: { id: true } },
      photos: {
        select: {
          id: true,
          timestamp: true,
          gpsLatitude: true,
          gpsLongitude: true,
          damageCategory: true,
        },
      },
      environmentalData: { select: { id: true } },
    },
  });
}

// ─── TECHNICIAN CERTIFICATIONS ───────────────────────────────────────────────

// Business/insurance registrations live in the same ContractorCertification
// table but are not technician qualifications — excluded from the insurer-facing
// technician block (the vendor profile carries insurance separately).
const NON_TECHNICIAN_CERT_TYPES = [
  "INSURANCE_PUBLIC_LIABILITY",
  "INSURANCE_PROFESSIONAL_INDEMNITY",
  "INSURANCE_WORKERS_COMP",
  "BUSINESS_ABN_REGISTRATION",
  "BUSINESS_GST_REGISTRATION",
] as const;

/**
 * Load the technician's certifications from their contractor profile,
 * formatted for the NirTechnician block (e.g. "IICRC WRT #123456").
 *
 * Integrity filter: REJECTED/EXPIRED certifications and certifications past
 * their expiry date never reach an insurer payload. Self-reported (PENDING)
 * certifications are included — verification status is a directory concern,
 * not a claim gate. Returns [] when the user has no contractor profile.
 */
export async function fetchTechnicianCertifications(
  userId: string,
): Promise<string[]> {
  const profile = await prisma.contractorProfile.findUnique({
    where: { userId },
    select: {
      certifications: {
        where: {
          verificationStatus: { notIn: ["REJECTED", "EXPIRED"] },
          certificationType: { notIn: [...NON_TECHNICIAN_CERT_TYPES] },
          OR: [{ expiryDate: null }, { expiryDate: { gte: new Date() } }],
        },
        select: {
          certificationName: true,
          certificationNumber: true,
        },
        orderBy: { issueDate: "asc" },
        take: 50,
      },
    },
  });

  return (profile?.certifications ?? []).map((cert) =>
    cert.certificationNumber
      ? `${cert.certificationName} #${cert.certificationNumber}`
      : cert.certificationName,
  );
}

// ─── NIR → GUIDEWIRE PAYLOAD BUILDER ─────────────────────────────────────────

export function buildNirReportOutput(
  inspection: Awaited<ReturnType<typeof fetchInspectionForGuidewire>>,
  technicianName: string,
  userId: string,
  certifications: string[] = [],
): NirReportOutput {
  if (!inspection) throw new Error("Inspection not found");

  const postcode = inspection.propertyPostcode ?? "";
  const address = inspection.propertyAddress ?? "";
  const state = deriveStateFromPostcode(postcode);
  const suburb = extractSuburb(address);

  const locationFlags = postcode
    ? getPropertyLocationFlags(postcode, state)
    : {
        isFloodZone: false,
        isBushfireProne: false,
        isCycloneZone: false,
        isHeritageListed: false,
        windRegion: null,
        approximateBALZone: null,
        confidence: "requires-verification" as const,
        advisoryNotes: [],
      };

  // ── Technician ─────────────────────────────────────────────────────────────

  const technician: NirTechnician = {
    technicianId: userId,
    name: technicianName,
    certifications,
  };

  // ── Property ───────────────────────────────────────────────────────────────

  const property: NirProperty = {
    address,
    suburb,
    state,
    postcode,
    locationFlags: {
      isFloodZone: locationFlags.isFloodZone,
      isBushfireProne: locationFlags.isBushfireProne,
      isCycloneZone: locationFlags.isCycloneZone,
      isHeritageListed: locationFlags.isHeritageListed,
      windRegion: locationFlags.windRegion,
      approximateBALZone: locationFlags.approximateBALZone,
    },
  };

  // ── Loss classification ────────────────────────────────────────────────────

  const country = standardsWordingCountry(inspection.propertyCountry, inspection.user?.organization?.country);
  const primaryCls = inspection.classifications?.[0];
  // Stored refs can carry an older S500 edition; insurers see the current one.
  const clauseRefs: string[] = (
    ((primaryCls as any)?.clauseRefs as string[]) ??
    (primaryCls?.standardReference ? [primaryCls.standardReference] : [])
  ).map((ref) => currentS500Citations(ref, country) ?? ref);

  const lossClassification: NirLossClassification = {
    lossType: deriveLossType(primaryCls?.category ?? "1"),
    primaryClassification: primaryCls
      ? `Category ${primaryCls.category}, Class ${primaryCls.class}`
      : "Not yet classified",
    secondaryClassification: primaryCls?.class,
    clauseRefs,
    classificationConfidence: (primaryCls?.confidence as number | null) ?? 0,
  };

  // ── Scope line items ───────────────────────────────────────────────────────

  // Join scopeItems with costEstimates by description match (they share inspectionId
  // but not a direct foreign key in the current schema)
  const scopeLineItems: NirScopeLineItem[] = inspection.scopeItems.map((si) => {
    const costMatch = inspection.costEstimates.find(
      (ce) => ce.description === si.description,
    );
    return {
      lineItemId: si.id,
      category: mapItemTypeToCategory(si.itemType ?? ""),
      description: si.description,
      standardsJustification: si.justification ?? "",
      quantity: si.quantity ?? 1,
      unit: si.unit ?? "item",
      unitRate: costMatch?.rate ?? undefined,
      discretionary: !(si.isRequired ?? true),
    };
  });

  // ── Standards citations ────────────────────────────────────────────────────

  const standardsCitations: NirStandardsCitation[] = clauseRefs.map((ref) => ({
    standard: ref.startsWith("IICRC S520")
      ? ("IICRC S520" as const)
      : ref.startsWith("IICRC S700")
        ? ("IICRC S700" as const)
        : ref.startsWith("NCC")
          ? ("NCC" as const)
          : ("IICRC S500" as const),
    edition: ref.startsWith("IICRC S520")
      ? standardEdition("S520")
      : ref.startsWith("IICRC S700")
        ? standardEdition("S700")
        : ref.startsWith("NCC")
          ? // Resolve from the property's own state and inspection date. An earlier
            // revision of this comment claimed no state was available and cited
            // RA-1120; that was wrong on both counts — this route already derives
            // the state from the postcode, and propertyCountry landed in RA-6996.
            (getNccEdition(
              inspection.propertyCountry === "NZ"
                ? "NZ"
                : stateFromPostcode(inspection.propertyPostcode),
              inspection.inspectionDate
                ? new Date(inspection.inspectionDate).toISOString().slice(0, 10)
                : undefined,
            ) ?? "")
          : standardEdition("S500"),
    clauseRef: ref,
    fieldName: "Water category / class classification",
    complianceStatus: "COMPLIANT" as const,
  }));

  // ── Photo manifest ─────────────────────────────────────────────────────────

  const photoManifest: NirPhotoManifest = {
    totalPhotos: inspection.photos.length,
    photos: inspection.photos.map((p, idx) => ({
      photoId: p.id,
      capturedAt: p.timestamp
        ? new Date(p.timestamp).toISOString()
        : null,
      // `null`, never 0 — a photo with no fix must not be published to an
      // insurer as though it were photographed at 0N 0E. See NirPhotoManifest.
      latitude: p.gpsLatitude ?? null,
      longitude: p.gpsLongitude ?? null,
      sequenceNumber: idx + 1,
      category: mapPhotoCategory(p.damageCategory),
      standardRef: `${customerStandardDesignation("S500", country)} §9.2.5`,
    })),
  };

  // ── Evidence clearance ─────────────────────────────────────────────────────
  // Snapshot only — not a live gate check (call /api/content/gate-check for live status)

  const evidenceClearance: NirEvidenceClearance = {
    checkedAt: new Date().toISOString(),
    lossTypeDomain: lossClassification.lossType,
    gateStatus: inspection.status === "COMPLETED" ? "open" : "partial",
    certificationMet: false, // Human certification required — see nir-content-gate.ts
  };

  // Attendance is nullable: a job nobody has attended has no date. Substituting
  // the wall clock published a fabricated attendance date to the insurer, so a
  // caller must refuse the export before it gets here (the route returns 422).
  if (!inspection.inspectionDate) {
    throw new Error(
      "Guidewire export requires a recorded inspection attendance date",
    );
  }

  return {
    reportId: inspection.id,
    inspectionDate: new Date(inspection.inspectionDate).toISOString(),
    submittedAt: inspection.submittedAt
      ? new Date(inspection.submittedAt as Date).toISOString()
      : null,
    technician,
    property,
    lossClassification,
    scopeLineItems,
    standardsCitations,
    photoManifest,
    evidenceClearance,
  };
}

// ─── CATEGORY MAPPERS ─────────────────────────────────────────────────────────

function mapItemTypeToCategory(itemType: string): NirScopeLineItem["category"] {
  if (
    itemType.includes("dehumidif") ||
    itemType.includes("air_mover") ||
    itemType.includes("equipment")
  )
    return "equipment";
  if (
    itemType.includes("antimicrobial") ||
    itemType.includes("sanitize") ||
    itemType.includes("material")
  )
    return "materials";
  if (itemType.includes("testing") || itemType.includes("assessment"))
    return "testing";
  if (itemType.includes("contents") || itemType.includes("pack_out"))
    return "contents";
  return "labour";
}

function mapPhotoCategory(
  cat: string | null | undefined,
): NirPhotoManifest["photos"][number]["category"] {
  switch (cat?.toLowerCase()) {
    case "overview":
      return "overview";
    case "damage":
      return "damage";
    case "moisture":
    case "moisture-reading":
      return "moisture-reading";
    case "equipment":
      return "equipment";
    case "content":
    case "contents":
      return "content";
    case "post-restoration":
      return "post-restoration";
    default:
      return "damage";
  }
}
