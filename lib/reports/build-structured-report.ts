import {
  priceStoredEquipment,
  type StoredEquipmentSelections,
} from "@/lib/reports/stored-equipment-pricing";
import {
  asbestosEraBasis,
  presumeAsbestosFromEra,
} from "@/lib/compliance/asbestos-era";
import { leadEraBasis, presumeLeadFromEra } from "@/lib/compliance/lead-era";
import { planDrying } from "@/lib/restoration/equipment-planner";
import {
  deriveMouldActive,
  resolvePowerAssessment,
} from "@/lib/restoration/plan-inputs";
import {
  requiredPpe,
  type MouldCondition,
} from "@/lib/restoration/ppe-requirements";
import {
  claimRecommendations,
  type ClaimHazardInputs,
} from "@/lib/restoration/claim-recommendations";
import { recordedStateCitations } from "@/lib/state-detection";

/**
 * Derive a hazard profile from report + tier-1 fields for PPE, equipment
 * planning, and claim recommendations (RA-7005 W4/W5). Returns the extended
 * ClaimHazardInputs shape; PPE reads the HazardProfile subset.
 */
export function deriveHazardProfile(
  report: any,
  tier1: any,
  mouldActive?: boolean,
): ClaimHazardInputs {
  const hazards: string[] = (tier1?.T1_Q7_hazards ?? []).map((h: string) =>
    String(h).toLowerCase(),
  );
  const text = [
    String(report?.hazardType ?? ""),
    String(report?.technicianFieldReport ?? ""),
    JSON.stringify(tier1 ?? {}),
  ]
    .join(" ")
    .toLowerCase();
  const has = (re: RegExp) => hazards.some((h) => re.test(h)) || re.test(text);
  let mouldCondition: MouldCondition = 0;
  const cat = String(report?.biologicalMouldCategory ?? "");
  const m = cat.match(/([123])/);
  if (m) mouldCondition = Number(m[1]) as MouldCondition;
  // RA-7006 Gap 3: the schema's biologicalMouldDetected boolean must also gate
  // air movers — a report can print "mould detected: true" with no category.
  // Delegates to the same helper planDrying is fed from, so the hazard profile
  // and the drying plan cannot classify one job differently — the failure this
  // whole change exists to remove. `mouldActive` stays in the OR because a
  // caller may have derived it from signals not reachable from `report` here.
  else if (
    mouldActive ||
    deriveMouldActive({
      biologicalMouldDetected: report?.biologicalMouldDetected,
      biologicalMouldCategory: report?.biologicalMouldCategory,
      hazardType: report?.hazardType,
      hazards: tier1?.T1_Q7_hazards,
      technicianFieldReport: report?.technicianFieldReport,
      tier1,
    })
  )
    mouldCondition = 3;
  const wc = report?.waterCategory ? String(report.waterCategory) : null;
  const waterClass = report?.waterClass
    ? Number(String(report.waterClass).match(/[1-4]/)?.[0])
    : null;
  return {
    waterCategory: wc === "1" || wc === "2" || wc === "3" ? wc : null,
    waterClass: Number.isFinite(waterClass as number) ? waterClass : null,
    mouldCondition,
    asbestos: has(/asbestos/),
    biohazard: has(/bio.?hazard|trauma|sewage/),
    chemical: has(/meth|chemical|clandestine/),
    fireSmoke: has(/fire|smoke|soot/),
    timberFloorCupping: has(/cupp|buckl/) && has(/timber|floorboard|hardwood|engineered/),
    unoccupiedAtLoss: has(/unoccupied|holiday|away|vacant/),
  };
}

/**
 * A money amount that was actually set: a finite number, or a numeric string.
 * Null, undefined, an empty string or anything unreadable is "not set".
 */
function setAmount(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function buildStructuredBasicReport(data: {
  report: any;
  analysis: any;
  stateInfo: any;
  psychrometricAssessment?: any;
  scopeAreas?: any[];
  /** Opaque: only stored-equipment-pricing.ts reads inside it. */
  equipmentSelection?: StoredEquipmentSelections;
  /**
   * RA-8281 B1 class fix: the report business's CURRENT price list
   * (resolveReportPricing). Stored selections are priced from it, never from
   * the rate cached on the selection; null means none could be loaded.
   */
  pricingConfig?: unknown;
  inspectionData?: any;
  // RA-7003 artifact bridge — capture-side artifacts joined into the deliverable.
  floorPlans?: Array<{
    floorNumber: number | null;
    floorLabel: string | null;
    imageUrl: string | null;
    source: "sketch" | "upload";
  }>;
  signedAuthorityForms?: Array<{
    id: string;
    name: string;
    description?: string | null;
    pdfUrl: string | null;
    completedAt: Date | string | null;
  }>;
  contentsManifest?: unknown;
  // RA-7005: optional captured power assessment; when absent the planner
  // assumes 2× 20A. mouldActive gates air movers out of Phase 1.
  powerAssessment?: {
    circuits: number;
    circuitRatingA: number;
    deratePct?: number;
  };
  mouldActive?: boolean;
  tier1?: any;
  tier2?: any;
  tier3?: any;
  businessInfo?: {
    businessName?: string | null;
    businessAddress?: string | null;
    businessLogo?: string | null;
    businessABN?: string | null;
    businessPhone?: string | null;
    businessEmail?: string | null;
  };
}): any {
  const {
    report,
    analysis,
    stateInfo,
    psychrometricAssessment,
    scopeAreas,
    equipmentSelection,
    pricingConfig,
    inspectionData,
    floorPlans,
    signedAuthorityForms,
    contentsManifest,
    powerAssessment,
    mouldActive,
    tier1,
    tier2,
    tier3,
    businessInfo,
  } = data;

  // RA-7005: deterministic equipment safety plan — mould air-mover gate +
  // derated power budget. Area from scope areas; assessment captured or assumed.
  // RA-7006 Gap 3: derive the mould gate robustly from the report (incl.
  // biologicalMouldDetected) as well as the passed flag, so the plan is
  // mould-safe even if the caller omits mouldActive.
  const planMouldActive =
    Boolean(mouldActive) ||
    (deriveHazardProfile(report, tier1, Boolean(mouldActive)).mouldCondition ??
      0) >= 2;
  let equipmentPlan: ReturnType<typeof planDrying> | null = null;
  try {
    const planAreaM2 = Array.isArray(scopeAreas)
      ? scopeAreas.reduce(
          (sum: number, a: any) =>
            sum +
            (Number(a?.length) || 0) *
              (Number(a?.width) || 0) *
              ((Number(a?.wetPercentage) || 0) / 100),
          0,
        )
      : 0;
    if (planAreaM2 > 0) {
      equipmentPlan = planDrying(
        {
          affectedAreaM2: Math.round(planAreaM2 * 10) / 10,
          mouldActive: planMouldActive,
        },
        resolvePowerAssessment(powerAssessment).assessment,
      );
    }
  } catch {
    equipmentPlan = null;
  }

  // Extract photos from inspection data - ensure we get ALL photos
  const photos: Array<{
    url: string;
    thumbnailUrl?: string;
    location?: string;
    caption?: string;
    category?: string;
  }> = [];

  // Priority 1: Photos from NIR data (inspectionData)
  if (inspectionData?.photos && Array.isArray(inspectionData.photos)) {
    inspectionData.photos.forEach((photo: any) => {
      // Handle both object format {url, thumbnailUrl, ...} and string format
      if (photo.url || (typeof photo === "string" && photo)) {
        const photoUrl = photo.url || photo;
        if (photoUrl) {
          photos.push({
            url: photoUrl,
            thumbnailUrl: photo.thumbnailUrl || photoUrl, // Use main URL as fallback
            location: photo.location || null,
            caption: photo.caption || photo.location || null,
            category: photo.category || photo.location || null, // Category stored as location or in category field
          });
        }
      }
    });
  }

  // Priority 2: Photos from analysis (PDF upload)
  if (analysis?.photos && Array.isArray(analysis.photos)) {
    analysis.photos.forEach((photo: any) => {
      if (photo.url || (typeof photo === "string" && photo)) {
        const photoUrl = photo.url || photo;
        if (photoUrl && !photos.find((p) => p.url === photoUrl)) {
          photos.push({
            url: photoUrl,
            thumbnailUrl: photo.thumbnailUrl || photoUrl,
            location: photo.location || null,
            caption: photo.caption || photo.location || null,
            category: photo.category || photo.location || null,
          });
        }
      }
    });
  }

  // Also check if photos are stored in report directly (legacy support)
  if (photos.length === 0 && report.photos) {
    try {
      const reportPhotos =
        typeof report.photos === "string"
          ? JSON.parse(report.photos)
          : report.photos;
      if (Array.isArray(reportPhotos)) {
        reportPhotos.forEach((photo: any) => {
          if (photo.url || photo.secure_url) {
            photos.push({
              url: photo.url || photo.secure_url,
              thumbnailUrl: photo.thumbnailUrl || photo.url || photo.secure_url,
              location: photo.location || null,
              caption: photo.caption || photo.location || null,
              category: photo.category || photo.location || null,
            });
          }
        });
      }
    } catch {
      // Not JSON, skip
    }
  }

  // Extract affected areas - PRIORITIZE scopeAreas (room management) from equipment selection
  const affectedAreasList: Array<{
    name: string;
    description: string;
    materials: string[];
    moistureReadings: Array<{ location: string; value: number; unit: string }>;
    photos: string[];
    dimensions?: { length: number; width: number; height: number };
    wetPercentage?: number;
    volume?: number;
    wetArea?: number;
  }> = [];

  // First priority: Use scopeAreas (room management) from equipment selection
  if (scopeAreas && Array.isArray(scopeAreas) && scopeAreas.length > 0) {
    scopeAreas.forEach((area: any) => {
      const volume =
        (area.length || 0) * (area.width || 0) * (area.height || 0);
      const wetArea =
        (area.length || 0) *
        (area.width || 0) *
        ((area.wetPercentage || 0) / 100);

      // Match photos by area name
      let areaPhotos: string[] = [];
      if (area.name && photos.length > 0) {
        // Try to match photos by location/name
        const matchedPhotos = photos.filter(
          (p) =>
            p.location &&
            area.name &&
            (p.location.toLowerCase().includes(area.name.toLowerCase()) ||
              area.name.toLowerCase().includes(p.location.toLowerCase())),
        );
        areaPhotos = matchedPhotos.map((p) => p.url);
      }

      // If no photos matched, include photos without location or all photos
      if (areaPhotos.length === 0 && photos.length > 0) {
        const photosWithoutLocation = photos
          .filter((p) => !p.location)
          .map((p) => p.url);
        areaPhotos =
          photosWithoutLocation.length > 0
            ? photosWithoutLocation
            : photos.map((p) => p.url);
      }

      // Get moisture readings for this area
      let areaMoistureReadings: Array<{
        location: string;
        value: number;
        unit: string;
      }> = [];
      if (
        inspectionData?.moistureReadings &&
        Array.isArray(inspectionData.moistureReadings)
      ) {
        if (area.name) {
          areaMoistureReadings = inspectionData.moistureReadings
            .filter((r: any) => {
              if (!r.location) return false;
              const rLoc = r.location.toLowerCase();
              const areaName = area.name.toLowerCase();
              return rLoc.includes(areaName) || areaName.includes(rLoc);
            })
            .map((r: any) => ({
              location: r.location || area.name || "Unknown",
              value: r.moistureLevel || 0,
              unit: "%",
            }));
        }

        // If no readings matched, use all readings
        if (areaMoistureReadings.length === 0) {
          areaMoistureReadings = inspectionData.moistureReadings.map(
            (r: any) => ({
              location: r.location || area.name || "Unknown",
              value: r.moistureLevel || 0,
              unit: "%",
            }),
          );
        }
      }

      affectedAreasList.push({
        name: area.name || `Area ${affectedAreasList.length + 1}`,
        description: `Dimensions: ${area.length || 0}m × ${area.width || 0}m × ${area.height || 0}m, Wet: ${area.wetPercentage || 0}%`,
        materials: [],
        moistureReadings: areaMoistureReadings,
        photos: areaPhotos,
        dimensions: {
          length: area.length || 0,
          width: area.width || 0,
          height: area.height || 0,
        },
        wetPercentage: area.wetPercentage || 0,
        volume: volume,
        wetArea: wetArea,
      });
    });
  }

  // Second priority: Use inspectionData affectedAreas if scopeAreas not available
  if (
    affectedAreasList.length === 0 &&
    inspectionData?.affectedAreas &&
    Array.isArray(inspectionData.affectedAreas)
  ) {
    inspectionData.affectedAreas.forEach((area: any) => {
      // Match photos by location or roomZoneId - be more flexible
      let areaPhotos: string[] = [];

      if (area.roomZoneId) {
        // Try exact match first
        areaPhotos = photos
          .filter(
            (p) =>
              p.location &&
              area.roomZoneId &&
              (p.location.toLowerCase() === area.roomZoneId.toLowerCase() ||
                p.location
                  .toLowerCase()
                  .includes(area.roomZoneId.toLowerCase()) ||
                area.roomZoneId
                  .toLowerCase()
                  .includes(p.location.toLowerCase())),
          )
          .map((p) => p.url);
      }

      // If no photos matched by location, try to match by area name
      if (areaPhotos.length === 0 && area.name) {
        areaPhotos = photos
          .filter(
            (p) =>
              p.location &&
              area.name &&
              (p.location.toLowerCase().includes(area.name.toLowerCase()) ||
                area.name.toLowerCase().includes(p.location.toLowerCase())),
          )
          .map((p) => p.url);
      }

      // If still no photos, include photos without location or all photos
      if (areaPhotos.length === 0) {
        const photosWithoutLocation = photos
          .filter((p) => !p.location)
          .map((p) => p.url);
        areaPhotos =
          photosWithoutLocation.length > 0
            ? photosWithoutLocation
            : photos.map((p) => p.url);
      }

      // Get moisture readings for this area - be more flexible
      let areaMoistureReadings: Array<{
        location: string;
        value: number;
        unit: string;
      }> = [];

      if (
        inspectionData.moistureReadings &&
        Array.isArray(inspectionData.moistureReadings)
      ) {
        if (area.roomZoneId) {
          areaMoistureReadings = inspectionData.moistureReadings
            .filter((r: any) => {
              if (!r.location) return false;
              const rLoc = r.location.toLowerCase();
              const areaId = area.roomZoneId.toLowerCase();
              return rLoc.includes(areaId) || areaId.includes(rLoc);
            })
            .map((r: any) => ({
              location: r.location || area.roomZoneId || "Unknown",
              value: r.moistureLevel || 0,
              unit: "%",
            }));
        }

        // If no readings matched, use all readings
        if (areaMoistureReadings.length === 0) {
          areaMoistureReadings = inspectionData.moistureReadings.map(
            (r: any) => ({
              location: r.location || area.roomZoneId || area.name || "Unknown",
              value: r.moistureLevel || 0,
              unit: "%",
            }),
          );
        }
      }

      affectedAreasList.push({
        name:
          area.roomZoneId ||
          area.name ||
          `Area ${affectedAreasList.length + 1}`,
        description: area.description || "",
        materials: [],
        moistureReadings: areaMoistureReadings,
        photos: areaPhotos,
      });
    });
  }

  // Third priority: Create areas from moisture readings if no other data
  if (affectedAreasList.length === 0) {
    // Create area from moisture readings
    if (
      inspectionData?.moistureReadings &&
      inspectionData.moistureReadings.length > 0
    ) {
      const uniqueLocations = [
        ...new Set(
          inspectionData.moistureReadings
            .map((r: any) => r.location)
            .filter(Boolean),
        ),
      ];
      if (uniqueLocations.length > 0) {
        (uniqueLocations as string[]).forEach((location: string) => {
          const locationReadings = inspectionData.moistureReadings.filter(
            (r: any) => r.location === location,
          );
          const locationPhotos = photos
            .filter((p) => p.location === location)
            .map((p) => p.url);

          affectedAreasList.push({
            name: location || "Affected Area",
            description: "",
            materials: [],
            moistureReadings: locationReadings.map((r: any) => ({
              location: r.location || "Unknown",
              value: r.moistureLevel || 0,
              unit: "%",
            })),
            photos:
              locationPhotos.length > 0
                ? locationPhotos
                : photos.map((p) => p.url),
          });
        });
      }
    }

    // If still no areas but we have photos, create a general area
    if (affectedAreasList.length === 0 && photos.length > 0) {
      affectedAreasList.push({
        name: "Inspection Area",
        description: "General inspection area",
        materials: [],
        moistureReadings:
          inspectionData?.moistureReadings?.map((r: any) => ({
            location: r.location || "Unknown",
            value: r.moistureLevel || 0,
            unit: "%",
          })) || [],
        photos: photos.map((p) => p.url),
      });
    }
  }

  // Extract IICRC classification
  const classification = inspectionData?.classifications?.[0] || null;

  // Extract scope items
  const scopeItemsList: Array<{
    description: string;
    quantity: number;
    unit: string;
    justification?: string;
  }> = [];

  if (inspectionData?.scopeItems && Array.isArray(inspectionData.scopeItems)) {
    inspectionData.scopeItems.forEach((item: any) => {
      if (item.isSelected) {
        scopeItemsList.push({
          description: item.description || item.itemType || "",
          quantity: item.quantity || 1,
          unit: item.unit || "JOB",
          justification: item.justification || null,
        });
      }
    });
  }

  // Extract cost estimates
  const costEstimates: Array<{
    description: string;
    quantity: number;
    unit: string;
    // RA-8281 B1: null when an equipment line's rate is not set.
    rate: number | null;
    subtotal: number | null;
    total: number | null;
    rateNote?: string | null;
  }> = [];

  if (
    inspectionData?.costEstimates &&
    Array.isArray(inspectionData.costEstimates)
  ) {
    inspectionData.costEstimates.forEach((cost: any) => {
      const quantity = Number(cost.quantity) || 1;
      // An unset rate stays null ("Rate not set"), never 0 (printed $0.00).
      // A stored total or subtotal still counts when the rate is missing.
      const rate = setAmount(cost.rate);
      const subtotal =
        setAmount(cost.subtotal) ?? (rate === null ? null : quantity * rate);
      const total = setAmount(cost.total) ?? subtotal;

      costEstimates.push({
        description: cost.description || "Cost Item",
        quantity: quantity,
        unit: cost.unit || "JOB",
        rate: rate,
        subtotal: subtotal,
        total: total,
      });
    });
  }

  // RA-8281 B1 class fix: stored selections are priced from the current price
  // list, never from the rate cached on the selection. An unset rate leaves
  // that line's money null ("Rate not set") and blocks the equipment total.
  const pricedEquipment = priceStoredEquipment(
    equipmentSelection,
    pricingConfig,
    Number(report.estimatedDryingDuration) || 1,
  );
  // An equipment line that cannot be priced blocks the summary total (null),
  // whether or not inspection cost estimates exist (RA-8281 B1 review round
  // 10): a sum that silently leaves the line out is never shown as complete.
  const equipmentTotalBlocked =
    pricedEquipment.lines.length > 0 && pricedEquipment.total === null;

  // If no cost estimates but we have equipment costs, create cost estimates from equipment
  const estimatesAreEquipmentOnly =
    costEstimates.length === 0 && pricedEquipment.lines.length > 0;
  if (estimatesAreEquipmentOnly) {
    pricedEquipment.lines.forEach((line) => {
      if (line.total === null || line.total > 0) {
        costEstimates.push({
          description: `${line.name || "Equipment"} Rental`,
          quantity: line.quantity,
          unit: "unit",
          rate: line.dailyRate,
          subtotal: line.dailyTotal,
          total: line.total,
          rateNote: line.note,
        });
      }
    });
  }

  // Calculate summary metrics
  // Asbestos/lead era flag, from the registry rather than a literal.
  //
  // These flagged on `< 1990`, which is the Queensland asbestos-REGISTER  regulatory-year-ignore
  // exemption date -- an administrative record-keeping rule that
  // lib/compliance/regulatory-registry/asbestos.ts says in as many words must
  // not be used as a national safety threshold. Australia's presumption year is
  // 2004 (the ban took effect 31 December 2003), so every building from 1990 to
  // 2003 came back null. Null here is not "unknown": the report viewer prints it
  // as no risk identified.
  //
  // The value carries the year it was decided by, so a stale threshold cannot
  // travel downstream inside the answer the way "PRE-1990_BUILDING" did.
  const hazardEraYearBuilt =
    parseInt(String(report?.buildingAge ?? ""), 10) ||
    parseInt(String(analysis?.buildingAge ?? ""), 10) ||
    null;
  const hazardEraFlag = presumeAsbestosFromEra(hazardEraYearBuilt, "AU")
    ? `PRE-${asbestosEraBasis("AU").year}_BUILDING`
    : null;
  // Lead has its own year and its own instrument, and the two are not close.
  // Sharing the asbestos flag flagged every building from the lead year to 2003
  // for lead on an asbestos ban's authority.
  //
  // THREE STATES, NOT TWO. Collapsing "built after the presumption year" into
  // the same null as "we do not know the year" loses the thing the cited
  // guidance is most insistent about: a later build year is NOT a clearance,
  // and a building just after the line can still carry lead paint on earlier
  // layers. Null now means only that the year is unknown.
  const leadEraFlag =
    hazardEraYearBuilt == null
      ? null
      : presumeLeadFromEra(hazardEraYearBuilt, "AU")
        ? `PRE-${leadEraBasis("AU").year}_BUILDING`
        : `POST-${leadEraBasis("AU").year}_NOT_CLEARED`;

  // RA-8281 B1 class fix: a blocked equipment line blocks the total (null),
  // and the cached report.equipmentCostTotal is never read back as money.
  // A cost line with no amount blocks the total too: a sum that leaves it out
  // is never shown as the job's estimate.
  const costLineUnpriced = costEstimates.some((c) => c.total === null);
  const totalCost = equipmentTotalBlocked || costLineUnpriced
    ? null
    : estimatesAreEquipmentOnly
      ? // Only equipment rows: the reader's job total, summed in whole cents.
        pricedEquipment.total
      : costEstimates.length > 0
      ? costEstimates.reduce((sum, c) => sum + (Number(c.total) || 0), 0)
      : 0;
  const roomsAffected =
    affectedAreasList.length ||
    scopeAreas?.length ||
    0 ||
    analysis?.affectedAreas?.length ||
    0;
  const avgMoisture =
    inspectionData?.moistureReadings?.length > 0
      ? inspectionData.moistureReadings.reduce(
          (sum: number, r: any) => sum + (r.moistureLevel || 0),
          0,
        ) / inspectionData.moistureReadings.length
      : null;

  return {
    type: "restoration_inspection_report",
    version: "1.0",
    generatedAt: new Date().toISOString(),
    reportDepthLevel: report.reportDepthLevel || null,
    header: {
      reportTitle: "Restoration Inspection Report",
      businessName: businessInfo?.businessName || "RestoreAssist",
      businessAddress: businessInfo?.businessAddress || null,
      businessLogo: businessInfo?.businessLogo || null,
      businessABN: businessInfo?.businessABN || null,
      businessPhone: businessInfo?.businessPhone || null,
      businessEmail: businessInfo?.businessEmail || null,
      reportNumber:
        report.reportNumber ||
        report.claimReferenceNumber ||
        `RPT-${report.id.substring(0, 8).toUpperCase()}`,
      dateGenerated: new Date().toISOString(),
    },
    property: {
      clientName: report.clientName || analysis?.clientName || null,
      clientCompany: report.client?.company || analysis?.clientCompany || null,
      propertyAddress:
        report.propertyAddress || analysis?.propertyAddress || null,
      propertyPostcode:
        report.propertyPostcode || analysis?.propertyPostcode || null,
      state: stateInfo?.name || null,
      buildingAge: report.buildingAge || analysis?.buildingAge || null,
      structureType: report.structureType || analysis?.structureType || null,
      accessNotes: report.accessNotes || analysis?.accessNotes || null,
      propertyId: report.propertyId || null,
      jobNumber: report.jobNumber || analysis?.jobNumber || null,
    },
    incident: {
      dateOfLoss: report.incidentDate
        ? new Date(report.incidentDate).toISOString()
        : analysis?.incidentDate
          ? new Date(analysis.incidentDate).toISOString()
          : null,
      technicianAttendanceDate: report.technicianAttendanceDate
        ? new Date(report.technicianAttendanceDate).toISOString()
        : analysis?.technicianAttendanceDate
          ? new Date(analysis.technicianAttendanceDate).toISOString()
          : null,
      technicianName: report.technicianName || analysis?.technicianName || null,
      claimReferenceNumber:
        report.claimReferenceNumber || analysis?.claimReferenceNumber || null,
      insurerName: report.insurerName || analysis?.insurerName || null,
      waterSource:
        analysis?.waterSource ||
        analysis?.sourceOfWater ||
        report.sourceOfWater ||
        null,
      waterCategory:
        classification?.category ||
        analysis?.waterCategory ||
        report.waterCategory ||
        null,
      waterClass:
        classification?.class ||
        analysis?.waterClass ||
        report.waterClass ||
        null,
      timeSinceLoss:
        inspectionData?.affectedAreas?.[0]?.timeSinceLoss ||
        analysis?.timeSinceLoss ||
        null,
    },
    environmental: (() => {
      const envData = inspectionData?.environmentalData;
      const psychroData = psychrometricAssessment;

      // Priority 1: Use NIR environmental data if available
      if (envData) {
        return {
          ambientTemperature: envData.ambientTemperature || null,
          humidityLevel: envData.humidityLevel || null,
          dewPoint: envData.dewPoint || null,
          airCirculation: envData.airCirculation || false,
        };
      }

      // Priority 2: Use psychrometric assessment data as fallback
      if (
        psychroData &&
        (psychroData.temperature !== null || psychroData.humidity !== null)
      ) {
        const temp = psychroData.temperature || null;
        const humidity = psychroData.humidity || null;
        const dewPoint = temp && humidity ? temp - (100 - humidity) / 5 : null;

        return {
          ambientTemperature: temp,
          humidityLevel: humidity,
          dewPoint: dewPoint ? Math.round(dewPoint * 10) / 10 : null,
          airCirculation: false, // Default to false if not specified
        };
      }

      return null;
    })(),
    psychrometric: psychrometricAssessment
      ? {
          waterClass: psychrometricAssessment.waterClass || null,
          temperature: psychrometricAssessment.temperature || null,
          humidity: psychrometricAssessment.humidity || null,
          systemType: psychrometricAssessment.systemType || null,
          dryingIndex:
            psychrometricAssessment.dryingPotential?.dryingIndex || null,
          dryingStatus: psychrometricAssessment.dryingPotential?.status || null,
          recommendation:
            psychrometricAssessment.dryingPotential?.recommendation || null,
        }
      : null,
    affectedAreas: affectedAreasList,
    moistureReadings: (() => {
      const readings: Array<{
        location: string;
        surfaceType: string | null;
        moistureLevel: number;
        depth: string | null;
        unit: string;
      }> = [];

      // Priority 1: Use NIR data moisture readings
      if (
        inspectionData?.moistureReadings &&
        Array.isArray(inspectionData.moistureReadings)
      ) {
        inspectionData.moistureReadings.forEach((r: any) => {
          readings.push({
            location: r.location || "Unknown",
            surfaceType: r.surfaceType || null,
            moistureLevel: r.moistureLevel || 0,
            depth: r.depth || null,
            unit: "%",
          });
        });
      }

      // Priority 2: Use analysis moisture readings if NIR data not available
      if (
        readings.length === 0 &&
        analysis?.moistureReadings &&
        Array.isArray(analysis.moistureReadings)
      ) {
        analysis.moistureReadings.forEach((r: any) => {
          readings.push({
            location: r.location || "Unknown",
            surfaceType: r.surfaceType || null,
            moistureLevel: r.moistureLevel || 0,
            depth: r.depth || null,
            unit: "%",
          });
        });
      }

      return readings;
    })(),
    classification: classification
      ? {
          category: classification.category || null,
          class: classification.class || null,
          justification: classification.justification || null,
          standardReference: classification.standardReference || null,
        }
      : null,
    hazards: {
      methamphetamineScreen:
        report.methamphetamineScreen || analysis?.methamphetamineScreen || null,
      methamphetamineTestCount:
        report.methamphetamineTestCount ||
        analysis?.methamphetamineTestCount ||
        null,
      biologicalMouldDetected:
        report.biologicalMouldDetected ||
        analysis?.biologicalMouldDetected ||
        false,
      // RA-8540: the mould category/condition is a human assessor's entry.
      // The AI analysis value is never promoted to it; with no human value
      // the report carries none ("not assessed"). Detection above stays
      // OR-ed, because over-flagging mould is the safe direction.
      biologicalMouldCategory: report.biologicalMouldCategory || null,
      asbestosRisk: hazardEraFlag,
      // Its own year now, from lead.presumption-year.au, rather than the
      // asbestos flag it used to share. That sharing was the defect CodeRabbit
      // raised on PR #2164: a reader was shown an asbestos-derived year as a
      // lead determination. It over-warned rather than under-warned, so nobody
      // was endangered -- but a borrowed threshold cannot be cited, and the two
      // years are 34 apart.
      //
      // Carries one of three values: PRE-<year>_BUILDING when the presumption
      // applies, POST-<year>_NOT_CLEARED when the building is later but the
      // guidance still refuses to call it clear, and null only when the year is
      // unknown. The viewer renders the middle state too — see
      // RestorationInspectionReportViewer, and the entry's requirement text for
      // the divergent years themselves.
      leadRisk: leadEraFlag,
    },
    scopeItems: scopeItemsList,
    costEstimates: costEstimates,
    // RA-8281 B1 class fix: priced from the current price list; an unset
    // rate leaves dailyRate and totalCost null with a "Rate not set" note.
    equipment: pricedEquipment.lines.map((line) => ({
      name: line.name || "Equipment",
      type: line.groupId.includes("lgr")
        ? "LGR_DEHUMIDIFIER"
        : line.groupId.includes("desiccant")
          ? "DESICCANT_DEHUMIDIFIER"
          : line.groupId.includes("airmover")
            ? "AIR_MOVER"
            : line.groupId.includes("heat")
              ? "HEAT_DRYING"
              : "OTHER",
      quantity: line.quantity,
      dailyRate: line.dailyRate,
      estimatedDuration: line.durationDays,
      totalCost: line.total,
      rateNote: line.note,
    })),
    equipmentTotal: pricedEquipment.total,
    photos: photos,
    // RA-7003 artifact bridge: floor plans, signed authorisations, and the
    // contents manifest now travel with the structured report.
    floorPlans: floorPlans ?? [],
    signedAuthorityForms: (signedAuthorityForms ?? []).map((f) => ({
      ...f,
      completedAt:
        f.completedAt instanceof Date
          ? f.completedAt.toISOString()
          : f.completedAt,
    })),
    contentsManifest: contentsManifest ?? null,
    // RA-7005 Wave 4: required PPE derived from the hazard classification.
    ppe: (() => {
      const ppe = requiredPpe(
        deriveHazardProfile(report, tier1, Boolean(mouldActive)),
      );
      return {
        respiratory: ppe.respiratory,
        items: ppe.items,
        decontamination: ppe.decontamination,
        references: ppe.references,
        escalations: ppe.escalations,
      };
    })(),
    // RA-7005 Wave 5: hazard-driven claim recommendations (habitability, safety,
    // security, contents, perishables, pets/plants, secondary damage, specialty
    // drying, soft goods, replacement, documentation).
    recommendations: claimRecommendations(
      deriveHazardProfile(report, tier1, Boolean(mouldActive)),
    ),
    // RA-7005: phased, power-constrained, mould-safe equipment plan.
    equipmentPlan: equipmentPlan
      ? {
          powerAssumed: !powerAssessment,
          budget: equipmentPlan.budget,
          powerConstrained: equipmentPlan.powerConstrained,
          advisories: equipmentPlan.advisories,
          phases: equipmentPlan.phases.map((ph) => ({
            phase: ph.phase,
            label: ph.label,
            airMoversAllowed: ph.airMoversAllowed,
            totalA: ph.packing.totalA,
            fits: ph.packing.fits,
            perCircuitA: ph.packing.perCircuitA,
            lines: ph.lines.map((l) => ({
              kind: l.kind,
              quantity: l.quantity,
              ampsEach: l.ampsEach,
              ampsTotal: l.ampsTotal,
            })),
          })),
        }
      : null,
    summary: {
      roomsAffected: roomsAffected,
      totalCost: totalCost,
      averageMoisture: avgMoisture,
      estimatedDuration: report.estimatedDryingDuration || null,
      dryingStatus: psychrometricAssessment?.dryingPotential?.status || null,
    },
    compliance: {
      standards: [
        "IICRC S500 (Water Damage Restoration)",
        "IICRC S520 (Mould Remediation)",
        // Only recorded jurisdictional citations. A missing stateInfo or a
        // New Zealand row with no building/EPA instrument must not inherit
        // Australian or Queensland defaults (RA-7361).
        ...recordedStateCitations(stateInfo),
        "AS/NZS 3000 (Electrical wiring rules)",
      ],
      state: stateInfo?.name || null,
      buildingAuthority: stateInfo?.buildingAuthority || null,
      workSafetyAuthority: stateInfo?.workSafetyAuthority || null,
      epaAuthority: stateInfo?.epaAuthority || null,
    },
    technicianNotes: report.technicianFieldReport || null,
    reportInstructions: report.reportInstructions || null,
    clientContactDetails: report.clientContactDetails || null,
    // Additional Contact Information
    builderDeveloper:
      report.builderDeveloperCompanyName ||
      report.builderDeveloperContact ||
      report.builderDeveloperAddress ||
      report.builderDeveloperPhone
        ? {
            companyName: report.builderDeveloperCompanyName || null,
            contact: report.builderDeveloperContact || null,
            address: report.builderDeveloperAddress || null,
            phone: report.builderDeveloperPhone || null,
          }
        : undefined,
    ownerManagement:
      report.ownerManagementContactName ||
      report.ownerManagementPhone ||
      report.ownerManagementEmail
        ? {
            contactName: report.ownerManagementContactName || null,
            phone: report.ownerManagementPhone || null,
            email: report.ownerManagementEmail || null,
          }
        : undefined,
    // Previous Maintenance & Repair History
    maintenanceHistory:
      report.lastInspectionDate ||
      report.buildingChangedSinceLastInspection ||
      report.structureChangesSinceLastInspection ||
      report.previousLeakage ||
      report.emergencyRepairPerformed
        ? {
            lastInspectionDate: report.lastInspectionDate
              ? new Date(report.lastInspectionDate).toISOString()
              : null,
            buildingChangedSinceLastInspection:
              report.buildingChangedSinceLastInspection || null,
            structureChangesSinceLastInspection:
              report.structureChangesSinceLastInspection || null,
            previousLeakage: report.previousLeakage || null,
            emergencyRepairPerformed: report.emergencyRepairPerformed || null,
          }
        : undefined,
    timeline: {
      phase1: {
        startDate: report.phase1StartDate
          ? new Date(report.phase1StartDate).toISOString()
          : null,
        endDate: report.phase1EndDate
          ? new Date(report.phase1EndDate).toISOString()
          : null,
        description: "Stabilisation (Make-Safe)",
      },
      phase2: {
        startDate: report.phase2StartDate
          ? new Date(report.phase2StartDate).toISOString()
          : null,
        endDate: report.phase2EndDate
          ? new Date(report.phase2EndDate).toISOString()
          : null,
        description: "Remediation/Drying",
      },
      phase3: {
        startDate: report.phase3StartDate
          ? new Date(report.phase3StartDate).toISOString()
          : null,
        endDate: report.phase3EndDate
          ? new Date(report.phase3EndDate).toISOString()
          : null,
        description: "Verification",
      },
    },
    verificationChecklist: null,
    // Tier data for Enhanced/Optimised reports
    tier1: tier1 || null,
    tier2: tier2 || null,
    tier3: tier3 || null,
  };
}
