// RA-8455: one owner for "what can the homeowner do with this approval type".
//
// A report holds one row per type. Asking again replaces it, so the row is
// always the latest request, and the client only ever answers what they were
// asked (lib/estimate/client-approval.ts).

export type PortalApprovalType = "SCOPE_OF_WORK" | "COST_ESTIMATE";

export type PortalApprovalRow = {
  id: string;
  approvalType: string;
  status: string;
  clientComments: string | null;
  /** False while what was asked is being changed. */
  open: boolean;
};

export type PortalApprovalState<T extends PortalApprovalRow> =
  /** The restorer asked and the homeowner has not answered yet. */
  | { kind: "requested"; approval: T }
  /** Asked, but the quote is being changed. It will be asked again. */
  | { kind: "changing"; approval: T }
  | { kind: "answered"; approval: T }
  /** Nothing has been asked. */
  | { kind: "none" };

export function portalApprovalState<T extends PortalApprovalRow>(
  approvals: readonly T[],
  approvalType: PortalApprovalType,
): PortalApprovalState<T> {
  const approval = approvals.find((a) => a.approvalType === approvalType);
  if (!approval) return { kind: "none" };
  if (approval.status !== "PENDING") return { kind: "answered", approval };
  return { kind: approval.open ? "requested" : "changing", approval };
}
