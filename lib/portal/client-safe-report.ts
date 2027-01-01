export type ClientPortalApprovalDto = {
  id: string;
  approvalType: string;
  status: string;
  requestedAt: Date | string;
  respondedAt: Date | string | null;
  clientComments: string | null;
};

import { shownCompletionDate } from "@/lib/analytics/report-period";
import { zoneOfDate, zoneOfMoment } from "@/lib/locale/format";

/** A day in full: "11 March 2026". */
const inFull = (at: Date, timeZone: string) =>
  at.toLocaleDateString("en-AU", { day: "numeric", month: "long", year: "numeric", timeZone });

/**
 * The days to print, as they were where the business is. The reader's own
 * device would print its own, and the report's PDF would say another.
 */
const shownDays = (report: Parameters<typeof shownCompletionDate<Date>>[0] & { createdAt: Date }, timeZone: string | undefined) => {
  const completed = shownCompletionDate(report);
  return {
    createdOn: inFull(report.createdAt, zoneOfMoment(report.createdAt, timeZone)),
    completedOn: completed && inFull(completed, zoneOfDate(completed, timeZone)),
  };
};

export type ClientPortalReportListItem = {
  id: string;
  title: string;
  description: string | null;
  status: string;
  propertyAddress: string;
  hazardType: string;
  createdAt: Date | string;
  updatedAt: Date | string;
  completionDate: Date | string | null;
  /** The days to print, where the business is. */
  createdOn: string;
  completedOn: string | null;
  pendingApprovals: number;
  approvedCount: number;
  rejectedCount: number;
};

export function toClientPortalReportListItem(
  report: {
    id: string;
    title: string;
    status: string;
    propertyAddress: string;
    hazardType: string;
    createdAt: Date;
    updatedAt: Date;
    completionDate: Date | null;
    lastEditedAt: Date | null;
    approvals: { status: string }[];
  },
  timeZone: string | undefined,
): ClientPortalReportListItem {
  const pendingApprovals = report.approvals.filter(
    (a) => a.status === "PENDING",
  ).length;
  const approvedCount = report.approvals.filter(
    (a) => a.status === "APPROVED",
  ).length;
  const rejectedCount = report.approvals.filter(
    (a) => a.status === "REJECTED",
  ).length;

  return {
    id: report.id,
    title: report.title,
    // RA-8847: contractor free text. The detail view already withholds it.
    description: null,
    status: report.status,
    propertyAddress: report.propertyAddress,
    hazardType: report.hazardType,
    createdAt: report.createdAt,
    updatedAt: report.updatedAt,
    completionDate: shownCompletionDate(report),
    ...shownDays(report, timeZone),
    pendingApprovals,
    approvedCount,
    rejectedCount,
  };
}

export function toClientPortalReportDetail(report: {
  id: string;
  title: string;
  status: string;
  propertyAddress: string;
  hazardType: string;
  createdAt: Date;
  updatedAt: Date;
  completionDate: Date | null;
  lastEditedAt: Date | null;
  // Report.client is optional in the schema (onDelete: SetNull).
  client: { name: string; email: string; phone: string | null } | null;
  user: {
    name: string | null;
    businessName: string | null;
    businessPhone: string | null;
    businessEmail: string | null;
  };
  approvals: Array<{
    id: string;
    approvalType: string;
    status: string;
    requestedAt: Date;
    respondedAt: Date | null;
    clientComments: string | null;
  }>;
}, timeZone: string | undefined) {
  return {
    id: report.id,
    title: report.title,
    description: null,
    status: report.status,
    propertyAddress: report.propertyAddress,
    hazardType: report.hazardType,
    createdAt: report.createdAt,
    updatedAt: report.updatedAt,
    completionDate: shownCompletionDate(report),
    ...shownDays(report, timeZone),
    scopeOfWorksDocument: null,
    costEstimationDocument: null,
    client: report.client,
    // Named one by one: what else was read of the maker isn't the client's.
    user: {
      name: report.user.name,
      businessName: report.user.businessName,
      businessPhone: report.user.businessPhone,
      businessEmail: report.user.businessEmail,
    },
    approvals: report.approvals.map((a) => ({
      id: a.id,
      approvalType: a.approvalType,
      status: a.status,
      requestedAt: a.requestedAt,
      respondedAt: a.respondedAt,
      clientComments: a.clientComments,
    })),
  };
}
