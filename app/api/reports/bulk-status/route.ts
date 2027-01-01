import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { ownRecords } from "@/lib/auth/own-records";
import { keptCompletion } from "@/lib/analytics/report-period";
import { ReportStatus } from "@prisma/client";
import {
  rateLimit,
  validateReportIds,
  validateBatchSize,
  isValidReportStatus,
  createAuditLogEntry,
  getUnauthorizedReportIds,
} from "@/lib/bulk-operations";
import { apiError, fromException } from "@/lib/api-errors";

interface BulkStatusUpdateRequest {
  ids: string[];
  status: string;
  reason?: string;
}

export async function PATCH(request: NextRequest) {
  try {
    // 1. Authenticate
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    // 2. Rate limit check
    const rateLimitCheck = rateLimit(session.user.id, "bulk-status-update");
    if (!rateLimitCheck.allowed) {
      return NextResponse.json(
        {
          error: "Rate limit exceeded",
          retryAfter: rateLimitCheck.retryAfter,
          message: `You can perform 10 bulk operations per hour. Please try again in ${rateLimitCheck.retryAfter} seconds.`,
        },
        { status: 429 },
      );
    }

    // 3. Parse request
    const { ids, status, reason }: BulkStatusUpdateRequest =
      await request.json();

    if (!ids || !Array.isArray(ids) || ids.length === 0) {
      return NextResponse.json(
        { error: "Invalid request", message: "ids must be a non-empty array" },
        { status: 400 },
      );
    }

    if (!status || typeof status !== "string") {
      return NextResponse.json(
        {
          error: "Invalid request",
          message: "status must be a non-empty string",
        },
        { status: 400 },
      );
    }

    // 4. Validate status value
    if (!isValidReportStatus(status)) {
      return NextResponse.json(
        {
          error: "Invalid status",
          message:
            "status must be one of: DRAFT, PENDING, APPROVED, COMPLETED, ARCHIVED",
        },
        { status: 400 },
      );
    }

    // 4b. COMPLETED is the closure gate's `report_sent` precondition
    // (lib/lifecycle/inspection-state-machine.ts: report_sent === ReportStatus
    // COMPLETED). The bulk path performs no delivery, so allowing it to set
    // COMPLETED lets an owner satisfy `report_sent` — and close a claim, writing
    // an append-only integrity-hashed ProgressTransition — for a report that was
    // never generated or delivered. COMPLETED must come from the per-report
    // completion path, which earns it. Bulk is housekeeping only.
    if (status.toUpperCase() === "COMPLETED") {
      return NextResponse.json(
        {
          error: "Status not allowed for bulk update",
          message:
            "Reports cannot be marked COMPLETED in bulk. Complete each report through its own completion flow so delivery is recorded.",
        },
        { status: 400 },
      );
    }

    // 5. Validate batch size
    const batchCheck = validateBatchSize(ids.length, "status-update");
    if (!batchCheck.valid) {
      return NextResponse.json(
        { error: "Batch size exceeded", message: batchCheck.message },
        { status: 400 },
      );
    }

    // 6. Validate user owns all reports
    const ownedIds = await validateReportIds(ids, session.user.id);
    const unauthorizedIds = await getUnauthorizedReportIds(
      ids,
      session.user.id,
    );

    if (ownedIds.length === 0) {
      return NextResponse.json(
        {
          error: "No valid reports found",
          message: "You do not own any of the specified reports",
        },
        { status: 403 },
      );
    }

    // 7. Update reports in transaction
    const _errors: Array<{ reportId: string; error: string }> = [];

    try {
      const newStatus = status.toUpperCase() as ReportStatus;
      const now = new Date();
      const chosen = {
        id: { in: ownedIds },
        ...(await ownRecords(session.user.id)), // Double-check user ownership
      };
      // Update all reports atomically
      const updateResult = await prisma.$transaction(async (tx) => {
        if (newStatus !== "DRAFT" && newStatus !== "PENDING") {
          // Finished with no date, or only the one it was due: keep the day the
          // figures go by, which this change would otherwise move to today. An
          // archived draft was never finished, so its due date goes.
          const finished = await tx.report.findMany({
            where: { ...chosen, status: { in: ["APPROVED", "COMPLETED", "ARCHIVED"] } },
            select: {
              id: true,
              status: true,
              completionDate: true,
              lastEditedAt: true,
              createdAt: true,
            },
          });
          for (const report of finished) {
            const completionDate = keptCompletion(report);
            if (completionDate?.getTime() === report.completionDate?.getTime()) continue;
            // Only while its date is as it was read: one saved meanwhile stands.
            await tx.report.updateMany({
              where: { id: report.id, completionDate: report.completionDate },
              data: { completionDate },
            });
          }
          // Not finished until now, so the date it has is when it was due.
          // Approving finishes it today, and archiving it never does.
          await tx.report.updateMany({
            where: { AND: [chosen, { status: { in: ["DRAFT", "PENDING"] } }] },
            data: { completionDate: newStatus === "APPROVED" ? now : null },
          });
        }
        if (newStatus === "APPROVED") {
          await tx.report.updateMany({
            where: { AND: [chosen, { completionDate: null }] },
            data: { completionDate: now },
          });
        }
        return tx.report.updateMany({
          where: chosen,
          data: {
            status: newStatus,
            lastEditedBy: session.user.id,
            lastEditedAt: now,
          },
        });
      });

      // 8. Create audit log entries
      const reportsUpdated = updateResult.count;
      if (reportsUpdated > 0) {
        // Log in parallel but don't block response
        Promise.all(
          ownedIds.map((reportId) =>
            createAuditLogEntry(session.user.id, reportId, "status_update", {
              newStatus: status,
              reason,
              timestamp: new Date(),
            }),
          ),
        ).catch((error) => {
          console.error("Error creating audit logs:", error);
        });
      }

      // 9. Return response
      return NextResponse.json(
        {
          success: true,
          updated: reportsUpdated,
          failed:
            unauthorizedIds.length +
            (ids.length - reportsUpdated - unauthorizedIds.length),
          message: `Successfully updated ${reportsUpdated} report(s) to ${status}`,
          warnings:
            unauthorizedIds.length > 0
              ? [
                  {
                    type: "unauthorized",
                    count: unauthorizedIds.length,
                    message: `You do not own ${unauthorizedIds.length} of the requested reports`,
                  },
                ]
              : [],
        },
        { status: 200 },
      );
    } catch (updateError) {
      console.error("Error updating reports:", updateError);

      return NextResponse.json(
        {
          success: false,
          updated: 0,
          failed: ids.length,
          error: "Status update failed",
          message: "Unable to update report statuses",
          details:
            "An error occurred while updating report statuses. Please try again.",
        },
        { status: 500 },
      );
    }
  } catch (error) {
    console.error("Error in bulk-status:", error);

    if (error instanceof SyntaxError) {
      return NextResponse.json(
        { error: "Invalid JSON", message: "Failed to parse request body" },
        { status: 400 },
      );
    }

    // RA-786: do not leak error.message to clients
    return fromException(request, error, { stage: "update" });
  }
}
