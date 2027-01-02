"use client";

/**
 * The job's scope variations, and where an admin answers the ones still
 * waiting. A waiting one stops the job being closed.
 */
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useOrganizationGst } from "@/hooks/use-organization-gst";
import { apiErrorMessage } from "@/lib/api-error-message";
import { useFetch } from "@/lib/hooks/useFetch";
import { formatDate, formatMoney } from "@/lib/locale/format";

interface ScopeVariation {
  id: string;
  /** When it was recorded: a new row is stamped as it is made. */
  approvedAt: string;
  reason: string;
  authorisationSource: string;
  costDeltaCents: number;
  status: "PENDING" | "APPROVED" | "AUTO_APPROVED" | "REJECTED";
}

interface ScopeVariationLogProps {
  inspectionId: string;
  /** Only an admin can answer one; the server checks it too. */
  canDecide: boolean;
}

const STATUS = {
  PENDING: ["outline", "Waiting"],
  APPROVED: ["default", "Approved"],
  AUTO_APPROVED: ["secondary", "Approved automatically"],
  REJECTED: ["destructive", "Rejected"],
} as const;

const sourceWords = (source: string) => {
  const words = source.toLowerCase().replace(/_/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
};

export function ScopeVariationLog({ inspectionId, canDecide }: ScopeVariationLogProps) {
  const url = `/api/inspections/${inspectionId}/scope-variations`;
  const { data, error, refresh } = useFetch<{ data: ScopeVariation[] }>(url);
  const { treatment: { country } } = useOrganizationGst();
  const [saving, setSaving] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const answer = async (variationId: string, status: "APPROVED" | "REJECTED") => {
    setSaving(variationId);
    setProblem(null);
    try {
      const res = await fetch(url, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ variationId, status }),
      });
      if (!res.ok) {
        setProblem(apiErrorMessage(await res.json().catch(() => null)) ?? "The answer wasn't saved. Try again.");
      }
      await refresh();
    } catch {
      setProblem("The answer wasn't saved. Check your connection and try again.");
    } finally {
      setSaving(null);
    }
  };

  if (error && !data) {
    return (
      <p role="alert" className="text-sm text-destructive">
        The scope variations couldn&apos;t be loaded. Refresh the page to try again.
      </p>
    );
  }
  const variations = data?.data ?? [];
  if (variations.length === 0) return null;
  const waiting = variations.some((variation) => variation.status === "PENDING");

  return (
    <section aria-labelledby="scope-variations" className="space-y-2">
      <h2 id="scope-variations" className="text-base font-semibold">Scope variations</h2>
      {waiting && !canDecide && (
        <p className="text-sm text-muted-foreground">An admin can approve or reject the ones still waiting.</p>
      )}
      {problem && <p role="alert" className="text-sm text-destructive">{problem}</p>}
      <div className="overflow-x-auto rounded-lg border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Date</TableHead>
              <TableHead>Reason</TableHead>
              <TableHead>Source</TableHead>
              <TableHead className="text-right">Change</TableHead>
              <TableHead>Status</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {variations.map((variation) => {
              const [variant, label] = STATUS[variation.status] ?? ["outline", variation.status];
              return (
                <TableRow key={variation.id}>
                  <TableCell className="text-sm">{formatDate(new Date(variation.approvedAt), country)}</TableCell>
                  <TableCell className="text-sm">{variation.reason}</TableCell>
                  <TableCell className="text-sm">{sourceWords(variation.authorisationSource)}</TableCell>
                  <TableCell className="text-right text-sm">{formatMoney(variation.costDeltaCents, country)}</TableCell>
                  <TableCell>
                    {variation.status === "PENDING" && canDecide ? (
                      <div className="flex gap-2">
                        <Button size="sm" disabled={saving !== null} onClick={() => void answer(variation.id, "APPROVED")} aria-label={`Approve: ${variation.reason}`}>
                          Approve
                        </Button>
                        <Button size="sm" variant="outline" disabled={saving !== null} onClick={() => void answer(variation.id, "REJECTED")} aria-label={`Reject: ${variation.reason}`}>
                          Reject
                        </Button>
                      </div>
                    ) : (
                      <Badge variant={variant}>{label}</Badge>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>
    </section>
  );
}
