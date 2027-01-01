/**
 * Static API bodies for `demo-inspection-001` sub-routes. The main inspection
 * payload lives in demo-inspection.ts; it is not in the database, so nested
 * handlers must short-circuit before Prisma tenancy reads.
 */

import type { FieldEvidenceChecklist } from "@/lib/evidence/field-evidence-checklist";
import type { InspectionCommsReadiness } from "@/lib/dashboard/inspection-comms-readiness";
import { evaluateCompletenessForClaimType } from "@/lib/completeness/claim-type-pack";
import type { ClaimContext } from "@/lib/margot/claim-context";
import {
  DEMO_INSPECTION,
  DEMO_INSPECTION_ID,
  isDemoInspectionId,
} from "@/lib/inspections/demo-inspection";
import { listDemoSketches } from "@/lib/inspections/demo-sketch-store";

export type DemoInspectionGetResource =
  | "sketches"
  | "claim-context"
  | "room-observations"
  | "appointments"
  | "field-evidence-checklist"
  | "comms-readiness"
  | "homeowner-capture-status";

const DEMO_CLAIM_CONTEXT: ClaimContext = {
  inspectionId: DEMO_INSPECTION_ID,
  stage: "COMPLETED",
  claimType: "water_damage",
  missingFields: [],
  wetReadingCount: 2,
  baselineCaptured: true,
  monitoringPointCount: 4,
  completenessHint: null,
};

const DEMO_FIELD_CHECKLIST: FieldEvidenceChecklist = {
  inspectionId: DEMO_INSPECTION_ID,
  claimType: "WATER_DAMAGE",
  generatedAt: "2026-04-01T10:00:00.000Z",
  categories: { required: [], recommended: [] },
  gapsByEvidenceClass: {},
  gapsByAffectedArea: DEMO_INSPECTION.affectedAreas.map((a) => ({
    roomZoneId: a.roomZoneId,
    evidenceCount: 0,
  })),
  unlinkedEvidence: [],
};

const DEMO_COMMS_READINESS: InspectionCommsReadiness = {
  emailServiceConfigured: false,
  portalClientReady: false,
  clientHasEmail: false,
  clientEmail: null,
  reportId: null,
  reportStatus: null,
  reportPdfReady: false,
  reportDeliveredAt: null,
  portalLinkEmailedAt: null,
  clientEmailSentAt: null,
  completenessBlockerCount: 0,
  completenessCheckError: false,
  requiredFieldEvidenceGapCount: 0,
  fieldEvidenceCheckError: false,
  inspectionId: DEMO_INSPECTION_ID,
};

/** JSON body for a demo sub-route GET, or `null` when the id is not the demo job. */
export function getDemoInspectionApiBody(
  inspectionId: string,
  resource: DemoInspectionGetResource,
  userId: string,
): unknown | null {
  if (!isDemoInspectionId(inspectionId)) return null;

  switch (resource) {
    case "sketches":
      return { sketches: listDemoSketches(inspectionId, userId) };
    case "claim-context":
      return {
        data: {
          context: DEMO_CLAIM_CONTEXT,
          completeness: evaluateCompletenessForClaimType("water_damage", {
            hasClient: false,
            hasCategoryClass: true,
            hasIncidentDate: false,
            hasBaseline: true,
            hasMonitoringPoint: true,
            photoCount: 0,
          }),
        },
      };
    case "room-observations":
      return { observations: [], omitted: 0 };
    case "appointments":
      return { data: [], timeZone: "Australia/Brisbane" };
    case "field-evidence-checklist":
      return {
        data: DEMO_FIELD_CHECKLIST,
        beforeYouLeave: [],
      };
    case "comms-readiness":
      return { data: DEMO_COMMS_READINESS };
    case "homeowner-capture-status":
      return {
        data: {
          pendingFloors: 0,
          pendingRoomCount: 0,
          floorLabels: [],
          activeCaptureLinks: 0,
          roomsNeedingMeasurement: 0,
          measurementRooms: [],
        },
      };
    default:
      return null;
  }
}