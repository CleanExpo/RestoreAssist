/**
 * Writer guard (RA-8899 spec §20.3 PR1 item 3).
 *
 * Every AI or document writer that writes water-frame wording calls this after
 * it has fetched the report and before any credit deduction or model call. A
 * claim profile whose `aiWriters` is "unavailable" gets a 422 with code
 * CLAIM_TYPE_WRITER_UNAVAILABLE, and the refusal is logged as
 * `claim_type_writer_refused` with the route and profile id.
 *
 * Every writer that calls this is listed in WRITER_ROUTES; the completeness
 * test (lib/claims/__tests__/writer-completeness.test.ts) fails when a route
 * that imports an AI or credit module is in neither that list nor the exempt
 * list.
 */
import type { NextRequest, NextResponse } from "next/server";

import { apiError } from "@/lib/api-errors";
import {
  resolveClaimProfile,
  type ClaimProfile,
  type ClaimProfileInput,
} from "@/lib/claims/claim-profiles";

export function claimTypeWriterUnavailableMessage(profile: ClaimProfile): string {
  return `This writer is not available for ${profile.shortLabel} jobs yet. The job is saved.`;
}

/**
 * The report's claim profile when its writers are not available (logged as
 * `claim_type_writer_refused`), or null when the water writers may run. For a
 * writer that skips only its model pass, like the weakness check.
 */
export function unavailableClaimWriterProfile(
  route: string,
  input: ClaimProfileInput,
): ClaimProfile | null {
  const { profile } = resolveClaimProfile(input);
  if (profile.aiWriters !== "unavailable") return null;
  console.warn(
    JSON.stringify({
      event: "claim_type_writer_refused",
      route,
      profile: profile.id,
    }),
  );
  return profile;
}

/**
 * Resolve the report's claim profile and refuse when its writers are not
 * available. Returns the 422 response to send, or null to carry on.
 */
export function refuseUnavailableClaimWriter(
  request: NextRequest | undefined,
  route: string,
  input: ClaimProfileInput,
  /** For a writer that runs before the job is saved, so "The job is saved" would be untrue. */
  messageFor: (profile: ClaimProfile) => string = claimTypeWriterUnavailableMessage,
): NextResponse | null {
  const profile = unavailableClaimWriterProfile(route, input);
  if (!profile) return null;
  return apiError(request, {
    code: "CLAIM_TYPE_WRITER_UNAVAILABLE",
    message: messageFor(profile),
    status: 422,
  });
}

/**
 * The writers that run the guard, by route file under app/. The completeness
 * test reads this list.
 */
export const WRITER_ROUTES = [
  "app/api/reports/generate-inspection-report/route.ts",
  "app/api/reports/generate-scope-of-works/route.ts",
  "app/api/reports/generate-cost-estimation/route.ts",
  "app/api/reports/generate-enhanced/route.ts",
  "app/api/reports/analyze-technician-report/route.ts",
  "app/api/reports/route.ts",
  "app/api/reports/[id]/client-summary/route.ts",
  "app/api/reports/[id]/synopsis/route.ts",
  "app/api/reports/[id]/generate-detailed/route.ts",
  "app/api/reports/[id]/generate-forensic-pdf/route.ts",
  "app/api/reports/[id]/weakness-check/route.ts",
] as const;
