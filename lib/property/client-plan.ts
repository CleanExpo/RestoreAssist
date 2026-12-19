/**
 * Homeowner-supplied floor plans (address to layout, 17/12/2026).
 *
 * The homeowner uploads a plan they hold through their portal link and ticks a
 * consent statement. The plan waits here, unused, until staff choose to use it
 * as a floor-plan underlay (and redraw it as rooms). Nothing is used without a
 * recorded consent.
 */

export const CLIENT_PLAN_CONSENT_VERSION = "2026-12-17";

/** The exact words the homeowner agrees to. Recorded verbatim with the upload. */
export const CLIENT_PLAN_CONSENT_STATEMENT =
  "I have the right to share this floor plan for this job, and I agree to my " +
  "restorer using it to draw up the property's rooms.";

export interface ClientPlanConsentInput {
  consent: unknown;
  name: unknown;
}

export type ClientPlanConsentResult =
  | { ok: true; name: string }
  | { ok: false; reason: string };

/** Consent must be an explicit `true` plus the person's name. */
export function evaluateClientPlanConsent(
  input: ClientPlanConsentInput,
): ClientPlanConsentResult {
  if (input.consent !== true) {
    return { ok: false, reason: "consent_required" };
  }
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (name.length < 2 || name.length > 120) {
    return { ok: false, reason: "name_required" };
  }
  return { ok: true, name };
}

export function clientPlanStoragePath(
  inspectionId: string,
  contentSha256: string,
  ext: string,
): string {
  return `inspections/${inspectionId}/client-plans/${contentSha256}.${ext}`;
}
