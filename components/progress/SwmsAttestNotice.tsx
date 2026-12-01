/**
 * RA-8798: shown on the Claims page while "Attest stabilisation" would be
 * refused because the job's SWMS (Safe Work Method Statement) is not signed.
 * It says why in plain words and links to the place to fix it.
 *
 * The page decides WHEN to show it, with the same owner the guard uses
 * (lib/swms/sign-swms.ts). This file only draws it.
 */

import Link from "next/link";
import { swmsPanelHref } from "@/lib/swms/panel-anchor";

export function SwmsAttestNotice({
  inspectionId,
  hasDraft,
}: {
  inspectionId: string;
  /** A SWMS exists for the job but is not signed. */
  hasDraft: boolean;
}) {
  return (
    <div
      role="status"
      className="rounded-md border border-amber-500 bg-amber-50 p-3 text-sm text-amber-950"
    >
      <p>
        &quot;Attest stabilisation&quot; needs a signed SWMS (Safe Work Method
        Statement).{" "}
        {hasDraft
          ? "This job's SWMS has not been signed yet."
          : "This job has no SWMS yet."}
      </p>
      <p className="mt-1">
        <Link
          href={swmsPanelHref(inspectionId)}
          className="font-medium underline"
        >
          {hasDraft ? "Open the job's SWMS to sign it" : "Open the job to create and sign its SWMS"}
        </Link>
      </p>
    </div>
  );
}
