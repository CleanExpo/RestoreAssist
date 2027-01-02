import type { ReportStatus } from "@prisma/client";
import type { NextRequest } from "next/server";
import { apiError } from "@/lib/api-errors";
import type { ownRecords } from "@/lib/auth/own-records";
import { sameName } from "@/lib/clients/keep-client-details";
import { prisma } from "@/lib/prisma";
import { TO_BE_COMPLETED } from "@/lib/clients/link-late-client";
import { isUnfinished } from "@/lib/reports/unfinished";

export interface ReportCustomer {
  clientId: string | null;
  clientName: string;
}

/** The customer an edit page showed. null when it did not say. */
function readShown(value: unknown): { clientId: string | null; clientName: string | null } | null {
  if (!value || typeof value !== "object") return null;
  const { clientId, clientName } = value as Record<string, unknown>;
  return {
    clientId: typeof clientId === "string" ? clientId : null,
    clientName: typeof clientName === "string" ? clientName : null,
  };
}

export const customerMovedRefusal = (request: NextRequest) =>
  apiError(request, {
    code: "CONFLICT",
    message:
      "This report or its customer has changed since you opened it. Reload the page, then make your change again",
    status: 409,
    stage: "customer-moved",
  });

/**
 * Whether an edit may go on this report's customer, and the customer it must
 * still have as it is written.
 *
 * A sync or an import may have given the report a client since the page opened.
 * A report with a client keeps that client's name: a new name alone would show
 * one customer and send to the other. That client may have a new name since:
 * an unfinished report can take it, a finished one keeps what it was issued with.
 */
export async function checkReportCustomer(
  request: NextRequest,
  report: ReportCustomer & { status: ReportStatus },
  own: Awaited<ReturnType<typeof ownRecords>>,
  edit: { clientName?: string | null; shown?: unknown },
): Promise<
  | { refusal: ReturnType<typeof apiError> }
  | { refusal: null; where: ReportCustomer & { status?: ReportStatus } }
> {
  const shown = readShown(edit.shown);
  if (shown && (shown.clientId !== report.clientId || shown.clientName !== report.clientName)) {
    return { refusal: customerMovedRefusal(request) };
  }
  const renames = edit.clientName !== undefined && edit.clientName !== report.clientName;
  // One finished with no name yet can still be given one.
  const isNamed = () => !["", TO_BE_COMPLETED].includes(report.clientName.trim());
  if (renames && (report.clientId !== null || isNamed())) {
    if (!isUnfinished(report.status)) {
      return {
        refusal: apiError(request, {
          code: "CONFLICT",
          message:
            "This report is finished, so it keeps the client name it was finished with",
          status: 409,
          stage: "customer-finished",
        }),
      };
    }
  }
  if (renames && report.clientId !== null) {
    const client = await prisma.client.findFirst({
      where: { id: report.clientId, ...own },
      select: { name: true },
    });
    if (!client || !edit.clientName || !sameName(client.name, edit.clientName)) {
      return {
        refusal: apiError(request, {
          code: "CONFLICT",
          message:
            "This report belongs to a client record, so its client name can't be changed here. To correct the name, edit the client. For a different customer, create a new report",
          status: 409,
          stage: "customer-linked",
        }),
      };
    }
  }
  return {
    refusal: null,
    where: {
      clientId: report.clientId,
      clientName: report.clientName,
      // A new name is for a report nobody finishes meanwhile.
      ...(renames ? { status: report.status } : {}),
    },
  };
}

/** The report was gone, or had another customer, by the time it was written. */
export const isGone = (error: unknown): boolean =>
  typeof error === "object" && error !== null && (error as { code?: unknown }).code === "P2025";
