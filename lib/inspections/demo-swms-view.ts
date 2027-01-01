/**
 * SWMS panel payload for the static demo job (no Prisma inspection row).
 */

import {
  assertInspectionAssignedWrite,
  type SessionLike,
} from "@/lib/auth/assert-tenancy";
import type { SwmsView } from "@/lib/swms/swms-view";
import type { SwmsDraft } from "@/lib/swms/auto-generator";
import { DEMO_INSPECTION_ID } from "@/lib/inspections/demo-inspection";

const DEMO_SWMS_DRAFT: SwmsDraft = {
  inspectionId: DEMO_INSPECTION_ID,
  hazards: [
    {
      category: "slip",
      description: "Slip/trip hazard — wet or saturated floor surfaces",
      riskLevel: "MEDIUM",
      controls: [
        "Place wet floor signage at all entry points",
        "Wear slip-resistant footwear",
        "Remove standing water before commencing restoration works",
      ],
      clauseRefs: [
        "ANSI/IICRC S500:2021 §7.2 — Stabilisation: water removal sequence",
      ],
    },
    {
      category: "biological",
      description:
        "Category 2 grey water — burst flexi-hose; structural materials affected",
      riskLevel: "HIGH",
      controls: [
        "PPE per S500 for Category 2 contact",
        "Antimicrobial application on affected porous materials",
        "Document moisture and drying per monitoring plan",
      ],
      clauseRefs: ["ANSI/IICRC S500:2021 §9.2 — Category 2 protocols"],
    },
  ],
  clauseRefs: [
    "ANSI/IICRC S500:2021 §7.2 — Stabilisation: water removal sequence",
    "ANSI/IICRC S500:2021 §9.2 — Category 2 protocols",
  ],
  stateWhsRefs: ["Work Health and Safety Act 2011 (Qld)"],
  signatoriesRequired: ["Site supervisor", "Lead technician"],
};

export async function buildDemoSwmsView(session: SessionLike): Promise<SwmsView> {
  const write = await assertInspectionAssignedWrite(session, DEMO_INSPECTION_ID);
  const canEdit = write.ok;
  const canSign = false;

  return {
    exists: false,
    revision: null,
    draft: DEMO_SWMS_DRAFT,
    unreadable: false,
    signedAt: null,
    signedAtLabel: null,
    signedByName: null,
    outOfDate: false,
    canEdit,
    canSign,
  };
}