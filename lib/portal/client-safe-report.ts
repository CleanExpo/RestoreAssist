import type { reportQuestions } from "@/lib/estimate/client-approval";
import { clientPriceForApproval, type ClientPrice } from "@/lib/portal/client-price";
import { workspaceBusiness, type WorkspaceAuthor } from "@/lib/reports/workspace-business";

export type ClientPortalApprovalDto = {
  id: string;
  approvalType: string;
  status: string;
  requestedAt: Date | string;
  respondedAt: Date | string | null;
  clientComments: string | null;
  price: ClientPrice | null;
  /** The work they were asked to approve, for a scope. */
  work: string[] | null;
  /** False while there is nothing to answer. */
  open: boolean;
};

type Question = Awaited<ReturnType<typeof reportQuestions>>[number];

/**
 * The questions a client may see on their own report. One put to a different
 * client is left out. One from before RA-8455 has no record of who was asked or
 * what the figure was, so only its answer and dates are shown.
 */
export function toClientApprovals(
  questions: Question[],
  country: unknown,
): ClientPortalApprovalDto[] {
  return questions
    .filter((q) => q.mine !== false)
    .map(({ approval, mine, work, open }) => ({
      id: approval.id,
      approvalType: approval.approvalType,
      status: approval.status,
      requestedAt: approval.requestedAt,
      respondedAt: approval.respondedAt,
      clientComments: mine ? approval.clientComments : null,
      price: mine ? clientPriceForApproval(approval, country) : null,
      work,
      open,
    }));
}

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
  pendingApprovals: number;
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
  },
  pendingApprovals: number,
): ClientPortalReportListItem {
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
    completionDate: report.completionDate,
    pendingApprovals,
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
  // Report.client is optional in the schema (onDelete: SetNull).
  client: { name: string; email: string; phone: string | null } | null;
  user: {
    name: string | null;
    organization: { country: string | null } | null;
  } & WorkspaceAuthor;
}, questions: Question[]) {
  const { businessName, businessPhone, businessEmail } = workspaceBusiness(report.user);
  return {
    id: report.id,
    title: report.title,
    description: null,
    status: report.status,
    propertyAddress: report.propertyAddress,
    hazardType: report.hazardType,
    createdAt: report.createdAt,
    updatedAt: report.updatedAt,
    completionDate: report.completionDate,
    scopeOfWorksDocument: null,
    costEstimationDocument: null,
    client: report.client,
    user: { name: report.user.name, businessName, businessPhone, businessEmail },
    approvals: toClientApprovals(questions, report.user.organization?.country),
  };
}
