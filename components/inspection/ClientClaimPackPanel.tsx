"use client";

/**
 * Client claim pack: a download the restorer gives their client so the
 * client can claim from their own insurer. Built on request, nothing is sent
 * anywhere and no link is made. Owners and managers only (it holds invoices).
 */
import { useState } from "react";
import { Download } from "lucide-react";
import { Button } from "@/components/ui/button";
import { apiErrorMessage } from "@/lib/api-error-message";

export default function ClientClaimPackPanel({
  inspectionId,
}: {
  inspectionId: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const download = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/inspections/${inspectionId}/client-claim-pack`);
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(apiErrorMessage(body) ?? "The claim pack could not be made.");
      }
      const blob = await res.blob();
      const name =
        /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ??
        "Claim pack.zip";
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      aria-labelledby="claim-pack-heading"
      className="rounded-lg border border-slate-200 dark:border-slate-700 p-4 space-y-2"
    >
      <h2 id="claim-pack-heading" className="font-medium">
        Claim pack for your client
      </h2>
      <p className="text-sm text-slate-600 dark:text-slate-400">
        Everything your client needs to claim from their own insurer: a
        cover page in plain English, the report, your issued invoices, numbered
        photos with captions, moisture readings and the approved scope. You
        choose who gets it; nothing is sent anywhere.
      </p>
      <Button onClick={download} disabled={busy} variant="outline">
        <Download className="h-4 w-4 mr-2" aria-hidden="true" />
        {busy ? "Making the pack…" : "Download claim pack"}
      </Button>
      {error && (
        <p role="alert" className="text-sm text-red-600">
          {error}
        </p>
      )}
    </section>
  );
}
