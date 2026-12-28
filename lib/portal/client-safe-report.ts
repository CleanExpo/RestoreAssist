import { canBeAnswered } from "@/lib/estimate/client-approval";
import { clientPriceForApproval } from "@/lib/portal/client-price";
import { workspaceBusiness, type WorkspaceAuthor } from "@/lib/reports/workspace-business";

export type ClientPortalApprovalDto = {
  id: string;
  approvalType: string;
  status: string;
  requestedAt: Date | string;
  respondedAt: Date | string | null;
  clientComments: string | null;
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
    approvals: { approvalType: string; status: string; amount: number | null }[];
    estimates: { status: string; totalIncGST: number | null }[];
    scope: { id: string } | null;
  },
): ClientPortalReportListItem {
  const pendingApprovals = report.approvals.filter((a) => canBeAnswered(a, report)).length;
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
    completionDate: report.completionDate,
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
  // Report.client is optional in the schema (onDelete: SetNull).
  client: { name: string; email: string; phone: string | null } | null;
  user: {
    name: string | null;
    organization: { country: string | null } | null;
  } & WorkspaceAuthor;
  /** The newest one, which is the one a client is asked about. */
  estimates: Array<{ status: string; totalIncGST: number | null }>;
  scope: { id: string } | null;
  approvals: Array<{
    id: string;
    approvalType: string;
    amount: number | null;
    status: string;
    requestedAt: Date;
    respondedAt: Date | null;
    clientComments: string | null;
  }>;
}) {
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
    approvals: report.approvals.map((a) => ({
      id: a.id,
      approvalType: a.approvalType,
      status: a.status,
      requestedAt: a.requestedAt,
      respondedAt: a.respondedAt,
      clientComments: a.clientComments,
      price: clientPriceForApproval(a, report.user.organization?.country),
      // False while what was asked is being changed: there is nothing to answer yet.
      open: canBeAnswered(a, report),
    })),
  };
}
