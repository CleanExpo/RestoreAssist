"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import toast from "react-hot-toast";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Label } from "@/components/ui/label";
import { CheckCircle, XCircle, Clock, Plus } from "lucide-react";

type ApprovalStatus = "PENDING" | "APPROVED" | "REJECTED" | "CHANGES_REQUESTED";
type ApprovalType = "SCOPE_OF_WORK" | "COST_ESTIMATE";

interface Approval {
  id: string;
  reportId: string;
  approvalType: ApprovalType;
  status: ApprovalStatus;
  requestedAt: string;
  respondedAt: string | null;
  clientComments: string | null;
  amount: number | null;
  createdAt: string;
  /** False when it has to be asked again before anyone can answer it. */
  open: boolean;
  /** A yes that can no longer approve the quote it was given to. */
  lapsed?: boolean;
}

/** An answer to something that has since changed, or was asked again. */
type EarlierAnswer = Pick<
  Approval,
  "id" | "approvalType" | "status" | "respondedAt" | "clientComments" | "amount"
> & { retiredAt: string };

interface ApprovalPanelProps {
  reportId: string;
}

const APPROVAL_TYPE_LABELS: Record<ApprovalType, string> = {
  SCOPE_OF_WORK: "Scope of Work",
  COST_ESTIMATE: "Cost Estimate",
};

function StatusBadge({ status }: { status: ApprovalStatus }) {
  switch (status) {
    case "PENDING":
      return (
        <Badge className="bg-amber-500/20 text-amber-700 dark:text-amber-400 border-amber-500/30">
          Awaiting Response
        </Badge>
      );
    case "APPROVED":
      return (
        <Badge className="bg-green-500/20 text-green-700 dark:text-green-400 border-green-500/30">
          Approved
        </Badge>
      );
    case "REJECTED":
      return (
        <Badge className="bg-red-500/20 text-red-700 dark:text-red-400 border-red-500/30">
          Rejected
        </Badge>
      );
    case "CHANGES_REQUESTED":
      return (
        <Badge className="bg-blue-500/20 text-blue-700 dark:text-blue-400 border-blue-500/30">
          Changes Requested
        </Badge>
      );
  }
}

const Amount = ({ value }: { value: number }) => (
  <span className="ml-1 text-muted-foreground font-normal">
    — $
    {value.toLocaleString("en-AU", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}
  </span>
);

export default function ApprovalPanel({ reportId }: ApprovalPanelProps) {
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [earlier, setEarlier] = useState<EarlierAnswer[]>([]);
  const [loading, setLoading] = useState(true);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [respondingId, setRespondingId] = useState<string | null>(null);

  // Form state for creating a new approval
  const [newType, setNewType] = useState<ApprovalType | "">("");
  // One key for one request, so sending it again after a lost reply can't ask
  // twice and wipe an answer the client gave in between.
  const createKey = useRef<{ type: ApprovalType; key: string } | null>(null);

  const fetchApprovals = useCallback(async () => {
    try {
      setLoading(true);
      const res = await fetch(`/api/reports/${reportId}/approvals`);
      if (res.ok) {
        const data = await res.json();
        setApprovals(data.approvals);
        setEarlier(data.earlier ?? []);
      }
    } catch (err) {
      console.error("Failed to load approvals:", err);
    } finally {
      setLoading(false);
    }
  }, [reportId]);

  useEffect(() => {
    fetchApprovals();
  }, [fetchApprovals]);

  /** The server says why it refused; the user needs to read it. */
  const showRefusal = async (res: Response, fallback: string) => {
    const data = await res.json().catch(() => null);
    const message = data?.error?.message ?? data?.error;
    toast.error(typeof message === "string" ? message : fallback);
  };

  const handleCreate = async () => {
    if (!newType) return;
    setSubmitting(true);
    if (createKey.current?.type !== newType) {
      createKey.current = { type: newType, key: crypto.randomUUID() };
    }
    try {
      const res = await fetch(`/api/reports/${reportId}/approvals`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": createKey.current.key,
        },
        body: JSON.stringify({ approvalType: newType }),
      });
      if (res.ok) {
        createKey.current = null;
        setDialogOpen(false);
        setNewType("");
        await fetchApprovals();
      } else {
        // Refused, so nothing was asked. The next try is a new request, unless
        // the first is still being saved.
        if (res.status < 500 && !res.headers.get("Retry-After")) {
          createKey.current = null;
        }
        await showRefusal(res, "Could not request the approval");
      }
    } catch (err) {
      console.error("Failed to create approval:", err);
      toast.error("The request may not have been sent. Try again");
    } finally {
      setSubmitting(false);
    }
  };

  const handleRespond = async (
    approvalId: string,
    status: "APPROVED" | "REJECTED",
  ) => {
    setRespondingId(approvalId);
    try {
      const res = await fetch(
        `/api/reports/${reportId}/approvals/${approvalId}/respond`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ status }),
        },
      );
      if (res.ok) {
        await fetchApprovals();
      } else {
        await showRefusal(res, "Could not record the answer");
        // Show what is being asked now, if that is why it was refused.
        if (res.status === 409) await fetchApprovals();
      }
    } catch (err) {
      console.error("Failed to respond to approval:", err);
    } finally {
      setRespondingId(null);
    }
  };

  const formatDate = (dateStr: string) =>
    new Date(dateStr).toLocaleDateString("en-AU", {
      day: "numeric",
      month: "short",
      year: "numeric",
    });

  return (
    <>
      <Card>
        <CardHeader className="flex flex-row items-center justify-between pb-3">
          <CardTitle className="text-base font-semibold text-foreground">
            Approvals
          </CardTitle>
          <Button
            size="sm"
            onClick={() => setDialogOpen(true)}
            className="bg-brand-harbour-600 hover:bg-brand-harbour-700 text-white h-8 gap-1"
          >
            <Plus size={14} />
            Request Approval
          </Button>
        </CardHeader>
        <CardContent>
          {loading ? (
            <div className="space-y-3">
              <Skeleton className="h-14 w-full rounded-lg bg-muted" />
              <Skeleton className="h-14 w-full rounded-lg bg-muted" />
              <Skeleton className="h-14 w-full rounded-lg bg-muted" />
            </div>
          ) : approvals.length === 0 ? (
            <p className="text-sm text-muted-foreground py-4 text-center">
              {earlier.length > 0 ? "Nothing is being asked now." : "No approvals requested yet."}
            </p>
          ) : (
            <div className="space-y-3">
              {approvals.map((approval) => (
                <div
                  key={approval.id}
                  className="flex flex-col gap-2 p-3 rounded-lg border border-border bg-muted/40"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      {approval.status === "APPROVED" && (
                        <CheckCircle
                          size={15}
                          className="text-success shrink-0"
                        />
                      )}
                      {approval.status === "REJECTED" && (
                        <XCircle size={15} className="text-destructive shrink-0" />
                      )}
                      {approval.status === "PENDING" && (
                        <Clock size={15} className="text-amber-700 dark:text-amber-400 shrink-0" />
                      )}
                      <span className="text-sm font-medium text-foreground truncate">
                        {APPROVAL_TYPE_LABELS[approval.approvalType]}
                        {approval.amount != null && <Amount value={approval.amount} />}
                      </span>
                    </div>
                    <StatusBadge status={approval.status} />
                  </div>

                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs text-muted-foreground">
                      Requested {formatDate(approval.requestedAt)}
                      {approval.respondedAt &&
                        ` · Responded ${formatDate(approval.respondedAt)}`}
                    </span>

                    {approval.status === "PENDING" && !approval.open && (
                      <span className="text-xs text-amber-700 dark:text-amber-400">
                        Can&apos;t be answered now. Request it again
                      </span>
                    )}
                    {approval.lapsed && (
                      <span className="text-xs text-amber-700 dark:text-amber-400">
                        No longer counts. Request it again
                      </span>
                    )}
                    {approval.status === "PENDING" && approval.open && (
                      <div className="flex gap-2 shrink-0">
                        <Button
                          size="sm"
                          disabled={respondingId === approval.id}
                          onClick={() => handleRespond(approval.id, "APPROVED")}
                          className="h-7 text-xs bg-green-600 hover:bg-green-700 text-white"
                        >
                          Approve
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={respondingId === approval.id}
                          onClick={() => handleRespond(approval.id, "REJECTED")}
                          className="h-7 text-xs border-red-500/50 text-red-700 dark:text-red-400 hover:bg-red-500/10"
                        >
                          Reject
                        </Button>
                      </div>
                    )}
                  </div>

                  {approval.clientComments && (
                    <p className="text-xs text-muted-foreground italic border-t border-border pt-2 mt-1">
                      &ldquo;{approval.clientComments}&rdquo;
                    </p>
                  )}
                </div>
              ))}
            </div>
          )}
          {!loading && earlier.length > 0 && (
            <details className="mt-3">
              <summary className="min-h-11 cursor-pointer py-3 text-sm text-muted-foreground">
                Earlier answers ({earlier.length})
              </summary>
              <ul className="space-y-2">
                {earlier.map((a) => (
                  <li
                    key={a.id}
                    className="rounded-lg border border-border p-3 text-xs text-muted-foreground"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span>
                        {APPROVAL_TYPE_LABELS[a.approvalType]}
                        {a.amount != null && <Amount value={a.amount} />}
                        {a.respondedAt && `, answered ${formatDate(a.respondedAt)}`}
                      </span>
                      <StatusBadge status={a.status} />
                    </div>
                    {a.clientComments && (
                      <p className="pt-2 italic">&ldquo;{a.clientComments}&rdquo;</p>
                    )}
                    <p className="pt-1">
                      No longer counts. What was asked changed, or it was asked
                      again, on {formatDate(a.retiredAt)}
                    </p>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </CardContent>
      </Card>

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Request Approval</DialogTitle>
          </DialogHeader>

          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <Label htmlFor="approval-type" className="text-muted-foreground">
                Approval Type <span className="text-destructive">*</span>
              </Label>
              <Select
                value={newType}
                onValueChange={(val) => setNewType(val as ApprovalType)}
              >
                <SelectTrigger
                  id="approval-type"
                >
                  <SelectValue placeholder="Select type..." />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem
                    value="SCOPE_OF_WORK"
                  >
                    Scope of Work
                  </SelectItem>
                  <SelectItem
                    value="COST_ESTIMATE"
                  >
                    Cost Estimate
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>

            {newType === "SCOPE_OF_WORK" && (
              <p className="text-sm text-muted-foreground">
                The client is shown the labour hours, equipment, treatments and
                time in the saved scope, without rates or your notes. Changing
                the scope later means asking again.
              </p>
            )}
            {newType === "COST_ESTIMATE" && (
              <p className="text-sm text-muted-foreground">
                The client is asked to approve the saved estimate&apos;s total,
                including GST. Changing the estimate later means asking again.
              </p>
            )}
          </div>

          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setDialogOpen(false)}
            >
              Cancel
            </Button>
            <Button
              disabled={!newType || submitting}
              onClick={handleCreate}
              className="bg-brand-harbour-600 hover:bg-brand-harbour-700 text-white"
            >
              {submitting ? "Submitting..." : "Submit"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
