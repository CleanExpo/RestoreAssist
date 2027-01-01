import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import type { Prisma } from "@prisma/client";
import { authOptions } from "@/lib/auth";
import { deleteKeepingPilotCosts } from "@/lib/pilot-tester/check-cost";
import { prisma } from "@/lib/prisma";
import { sanitizeString } from "@/lib/sanitize";
import {
  assertInspectionReadable,
  resolveInspectionWrite,
} from "@/lib/auth/assert-tenancy";
import { ownRecords } from "@/lib/auth/own-records";
import { apiError, fromException } from "@/lib/api-errors";
import { CLIENT_NOT_REACHABLE } from "@/lib/sms/texts-after-switch";
import {
  clientTextControls,
  hasOwnerJobActions,
  mayTextClient,
  canReachClient,
  SUPPRESS_MESSAGE,
} from "@/lib/sms/text-permission";
import { canSeeMoney, redactMoney } from "@/lib/auth/redact-money";
import {
  auditRowsFor,
  withoutPackageKeys,
} from "@/lib/auth/job-history-visibility";
import {
  DEMO_INSPECTION,
  isDemoInspectionId,
} from "@/lib/inspections/demo-inspection";

const CANNOT_CHANGE_TEXTS =
  "Only the job owner, or a manager who can edit this job, can change texts for it.";

type RouteContext = {
  params: Promise<{ id: string }>;
};


// GET - Get single inspection by ID with all relations
export async function GET(request: NextRequest, context: RouteContext) {
  try {
    const { id } = await context.params;

    // Demo inspection — no auth required, static data
    if (isDemoInspectionId(id)) {
      return NextResponse.json({ inspection: DEMO_INSPECTION });
    }

    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    // RA-1711 batch 5 — adopt shared tenancy helper for read.
    // RA-7582: read reach, so a colleague who can see this job in the list can
    // also open it. PATCH below keeps resolveInspectionWrite and DELETE keeps
    // its own userId scope -- widening a read must not widen a write.
    const tenancy = await assertInspectionReadable(session, id);
    if (!tenancy.ok) {
      return NextResponse.json(
        { error: tenancy.reason },
        { status: tenancy.status },
      );
    }

    // RA-8494, RA-8066: decided before the read, because the job's history is
    // filtered in the query for a caller who may not see money.
    const seesMoney = await canSeeMoney(session);

    const inspection = await prisma.inspection.findUnique({
      where: { id },
      include: {
        // Inspection is returned wholesale to the client — enumerate every
        // scalar to preserve response shape per CLAUDE.md rule 4.
        environmentalData: {
          // RA-7744: a stable order, so the latest reading is well defined.
          orderBy: [{ recordedAt: "asc" }, { createdAt: "asc" }],
          select: {
            id: true,
            inspectionId: true,
            ambientTemperature: true,
            humidityLevel: true,
            dewPoint: true,
            airCirculation: true,
            weatherConditions: true,
            notes: true,
            recordedAt: true,
            createdAt: true,
            updatedAt: true,
          },
        },
        moistureReadings: {
          orderBy: { createdAt: "asc" },
          select: {
            id: true,
            inspectionId: true,
            location: true,
            surfaceType: true,
            moistureLevel: true,
            depth: true,
            notes: true,
            photoUrl: true,
            unit: true,
            deviceVendor: true,
            deviceModel: true,
            source: true,
            isBaseline: true,
            isMonitoringPoint: true,
            // RA-8509: the job page needs it to pick valid reference readings.
            invalidatedAt: true,
            affectedArea: true,
            mapX: true,
            mapY: true,
            sketchRoomId: true,
            sketchRoom: { select: { id: true, name: true } },
            recordedAt: true,
            createdAt: true,
            updatedAt: true,
          },
        },
        affectedAreas: {
          orderBy: { createdAt: "asc" },
          select: {
            id: true,
            inspectionId: true,
            roomZoneId: true,
            affectedSquareFootage: true,
            waterSource: true,
            timeSinceLoss: true,
            category: true,
            class: true,
            description: true,
            photos: true,
            height: true,
            createdAt: true,
            updatedAt: true,
          },
        },
        scopeItems: {
          orderBy: { createdAt: "asc" },
          select: {
            id: true,
            inspectionId: true,
            itemType: true,
            description: true,
            areaId: true,
            quantity: true,
            unit: true,
            specification: true,
            autoDetermined: true,
            justification: true,
            clauseRef: true,
            isRequired: true,
            isSelected: true,
            createdAt: true,
            updatedAt: true,
          },
        },
        classifications: {
          orderBy: { createdAt: "desc" },
          select: {
            id: true,
            inspectionId: true,
            category: true,
            class: true,
            justification: true,
            standardReference: true,
            confidence: true,
            inputData: true,
            isFinal: true,
            reviewedBy: true,
            createdAt: true,
            updatedAt: true,
          },
        },
        costEstimates: {
          orderBy: { createdAt: "asc" },
          select: {
            id: true,
            inspectionId: true,
            scopeItemId: true,
            category: true,
            description: true,
            quantity: true,
            unit: true,
            rate: true,
            subtotal: true,
            costDatabaseId: true,
            isEstimated: true,
            contingency: true,
            total: true,
            createdAt: true,
            updatedAt: true,
          },
        },
        photos: {
          orderBy: { timestamp: "asc" },
          select: {
            id: true,
            inspectionId: true,
            url: true,
            thumbnailUrl: true,
            location: true,
            description: true,
            timestamp: true,
            uploadedAt: true,
            fileSize: true,
            mimeType: true,
            gpsLatitude: true,
            gpsLongitude: true,
            damageCategory: true,
            damageClass: true,
            s500SectionRef: true,
            roomType: true,
            moistureSource: true,
            affectedMaterial: true,
            surfaceOrientation: true,
            damageExtentEstimate: true,
            equipmentVisible: true,
            secondaryDamageIndicators: true,
            photoStage: true,
            captureAngle: true,
            labelledBy: true,
            technicianNotes: true,
            moistureReadingLink: true,
            aiLabels: true,
            aiConfidence: true,
            aiModel: true,
            aiRunAt: true,
            metadata: true,
            createdAt: true,
            updatedAt: true,
          },
        },
        auditLogs: {
          where: auditRowsFor({}, seesMoney),
          orderBy: { timestamp: "desc" },
          take: 50,
          select: {
            id: true,
            inspectionId: true,
            action: true,
            entityType: true,
            entityId: true,
            userId: true,
            device: true,
            gpsLocation: true,
            changes: true,
            previousValue: true,
            newValue: true,
            timestamp: true,
            ipAddress: true,
            userAgent: true,
          },
        },
      },
    });

    if (!inspection) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Inspection not found",
        status: 404,
      });
    }

    // RA-8494: a technician opens the job, never its money (cost lines,
    // scope-item rates, the job's cost total).
    // RA-8683: `moneyWithheld` tells the job page that values were withheld,
    // so the Job Closed card can say the close summary is hidden instead of
    // looking like a job that never had one.
    const visibleInspection = {
      ...inspection,
      ...(await clientTextControls(session, inspection)),
    };
    if (seesMoney) {
      return NextResponse.json({ inspection: visibleInspection });
    }
    return NextResponse.json({
      inspection: redactMoney(withoutPackageKeys(visibleInspection)),
      moneyWithheld: true,
    });
  } catch (error) {
    return fromException(request, error, { stage: "inspection:get" });
  }
}

// PATCH - Update mutable scalar fields (lossDescription, technicianName, technicianId)
export async function PATCH(request: NextRequest, context: RouteContext) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    const { id } = await context.params;
    const body = await request.json();

    // J-07 — assign or unassign the job's field technician. This is a
    // business-level action, not an edit of the job's content: the owner
    // (ADMIN) or a MANAGER may do it on any job their organisation can see,
    // and only to a technician of their own organisation. A body id is
    // caller-chosen, and technicianId decides who sees the job in Field Mode
    // and who is notified about it.
    if (body?.technicianId !== undefined) {
      if (Object.keys(body).length !== 1) {
        return apiError(request, {
          code: "VALIDATION",
          message: "Assign the technician on its own request",
          status: 400,
        });
      }
      const caller = await prisma.user.findUnique({
        where: { id: session.user.id },
        select: { role: true, organizationId: true },
      });
      if (!caller || (caller.role !== "ADMIN" && caller.role !== "MANAGER")) {
        return apiError(request, {
          code: "FORBIDDEN",
          message: "Only an owner or manager can assign a technician",
          status: 403,
        });
      }
      const readable = await assertInspectionReadable(session, id);
      if (!readable.ok) {
        return NextResponse.json(
          { error: readable.reason },
          { status: readable.status },
        );
      }
      let technicianId: string | null = null;
      if (body.technicianId !== null) {
        const technician =
          typeof body.technicianId === "string" && caller.organizationId
            ? await prisma.user.findFirst({
                where: {
                  id: body.technicianId,
                  organizationId: caller.organizationId,
                  role: "USER",
                },
                select: { id: true },
              })
            : null;
        if (!technician) {
          return apiError(request, {
            code: "VALIDATION",
            message: "Choose a technician from your team",
            status: 400,
          });
        }
        technicianId = technician.id;
      }
      await prisma.inspection.update({
        where: { id: readable.data.id },
        data: { technicianId },
      });
      return NextResponse.json({ success: true });
    }

    // RA-1711 batch 5 — adopt shared tenancy helper. PATCH allows
    // workspace members + admin (techs document the loss in the field).
    // RA-6800 — scope the write so ownership is re-asserted atomically.
    const tenancy = await resolveInspectionWrite(session, id);
    if (!tenancy.ok) {
      return NextResponse.json(
        { error: tenancy.reason },
        { status: tenancy.status },
      );
    }

    const data: Record<string, unknown> = {};

    if (body.lossDescription !== undefined) {
      data.lossDescription = body.lossDescription
        ? sanitizeString(body.lossDescription, 2000)
        : null;
    }
    if (body.technicianName !== undefined) {
      data.technicianName = body.technicianName
        ? sanitizeString(body.technicianName, 200)
        : null;
    }
    // RA-6949 — per-job Restoration Pulse kill switch (judge AC6). Boolean
    // only; ignored when absent so this stays additive to the existing idiom.
    if (typeof body.pulseEnabled === "boolean") {
      data.pulseEnabled = body.pulseEnabled;
    }
    // Per-job switch for texts to the client (Voice + Phone + SMS add-on).
    if (typeof body.smsUpdatesEnabled === "boolean") {
      const inspection = await prisma.inspection.findUnique({
        where: tenancy.data.inspectionWhere,
        select: { userId: true },
      });
      if (!inspection || !(await hasOwnerJobActions(session.user.id, inspection.userId))) {
        return apiError(request, {
          code: "FORBIDDEN",
          message: CANNOT_CHANGE_TEXTS,
          status: 403,
        });
      }
      if (body.smsUpdatesEnabled) {
        const { smsClientId, smsMobile } = body;
        if (typeof smsClientId !== "string" || !smsClientId.trim()) {
          return apiError(request, {
            code: "VALIDATION",
            message: "Link a client to this job before turning on texts.",
            status: 400,
          });
        }
        if (!(await canReachClient(session, smsClientId))) {
          return apiError(request, { code: "NOT_FOUND", message: CLIENT_NOT_REACHABLE, status: 404 });
        }
        // Worked out again by the rule after its slow lookups, and used for the save.
        const editable: { now: Prisma.InspectionWhereInput | null } = { now: null };
        const stillEditable = async () => {
          const [write, owner] = await Promise.all([
            resolveInspectionWrite(session, id),
            hasOwnerJobActions(session.user.id, inspection.userId),
          ]);
          editable.now = write.ok && owner ? write.data.inspectionManyWhere : null;
          return editable.now;
        };
        // The same rule the sender uses, so texts are never on for a job it refuses.
        const allowed = await mayTextClient({
          inspectionId: id,
          actorUserId: session.user.id,
          scope: stillEditable,
          agreeing: { clientId: smsClientId, mobile: typeof smsMobile === "string" ? smsMobile : null },
        });
        if (!editable.now) {
          return apiError(request, { code: "FORBIDDEN", message: CANNOT_CHANGE_TEXTS, status: 403 });
        }
        if (!allowed.ok) {
          const { reason } = allowed;
          return apiError(request, {
            code: reason === "NO_MOBILE" ? "VALIDATION" : "CONFLICT",
            message:
              reason === "NUMBER_CHANGED"
                ? "The client's mobile changed. Refresh the page and check the number before turning texts on."
                : reason === "ACCESS_CHANGED"
                  ? "The client on this job changed. Refresh the page and check before turning texts on."
                  : SUPPRESS_MESSAGE[reason],
            status: reason === "NO_MOBILE" ? 400 : 409,
          });
        }
        const { count } = await prisma.inspection.updateMany({
          where: { ...editable.now, clientId: smsClientId, client: { phone: allowed.phone, pulseOptOut: false } },
          data: { ...data, smsUpdatesEnabled: true, smsConsentMobile: allowed.mobile },
        });
        if (!count) {
          return apiError(request, {
            code: "CONFLICT",
            message: "The client on this job changed. Refresh the page and check before turning texts on.",
            status: 409,
          });
        }
        return NextResponse.json({ success: true });
      }
      data.smsUpdatesEnabled = false;
      data.smsConsentMobile = null;
    }

    if (Object.keys(data).length === 0) {
      return apiError(request, {
        code: "VALIDATION",
        message: "No updatable fields provided",
        status: 400,
      });
    }

    await prisma.inspection.update({
      where: tenancy.data.inspectionWhere,
      data,
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    return fromException(request, error, { stage: "inspection:patch" });
  }
}

// DELETE - Delete single inspection (user must own it)
export async function DELETE(request: NextRequest, context: RouteContext) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    const { id } = await context.params;

    const inspection = await prisma.inspection.findFirst({
      where: { id, ...(await ownRecords(session.user.id)) },
      select: { id: true },
    });

    if (!inspection) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Inspection not found",
        status: 404,
      });
    }

    const where = { id, ...(await ownRecords(session.user.id)) };
    await deleteKeepingPilotCosts(where, (tx) => tx.inspection.delete({ where }));

    return NextResponse.json({ success: true });
  } catch (error) {
    return fromException(request, error, { stage: "inspection:delete" });
  }
}
