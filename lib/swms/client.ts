/**
 * RA-8798: the one browser-side owner of the job SWMS calls.
 *
 * Screens call these three functions and never build the address themselves
 * (lib/__tests__/swms-draft-one-writer-guard.test.ts checks that). Each
 * returns a result the screen can show as it is: the view, or a plain
 * message. Nothing here throws.
 */

import { apiErrorMessage } from "@/lib/api-error-message";
import type { SwmsView } from "./swms-view";

export type SwmsCallResult =
  | { ok: true; view: SwmsView; outcome: string | null }
  | { ok: false; status: number; message: string };

function address(inspectionId: string, action?: "sign"): string {
  const base = `/api/inspections/${encodeURIComponent(inspectionId)}/swms`;
  return action ? `${base}/${action}` : base;
}

function isView(value: unknown): value is SwmsView {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.exists === "boolean" &&
    typeof v.outOfDate === "boolean" &&
    typeof v.canEdit === "boolean" &&
    typeof v.canSign === "boolean"
  );
}

async function call(
  url: string,
  init: RequestInit | undefined,
  fallback: string,
): Promise<SwmsCallResult> {
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch {
    return {
      ok: false,
      status: 0,
      message: "Could not reach the server. Check the connection and try again.",
    };
  }
  const json: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    return {
      ok: false,
      status: response.status,
      message: apiErrorMessage(json) ?? `${fallback} (${response.status})`,
    };
  }
  const body = json as { data?: unknown; outcome?: unknown } | null;
  if (!isView(body?.data)) {
    // A 200 that is not a SWMS view is a failed read, never an empty SWMS.
    return { ok: false, status: response.status, message: fallback };
  }
  return {
    ok: true,
    view: body.data,
    outcome: typeof body.outcome === "string" ? body.outcome : null,
  };
}

const JSON_POST = {
  method: "POST",
  headers: { "Content-Type": "application/json" },
} as const;

/** The saved SWMS and what this person may do with it. */
export function readSwms(inspectionId: string): Promise<SwmsCallResult> {
  return call(address(inspectionId), undefined, "Could not load the SWMS");
}

/**
 * Create the SWMS, or update an unsigned one. Pass `replaceSignedRevision`
 * (the revision on screen) to replace a signed SWMS with a new unsigned one.
 */
export function saveSwms(
  inspectionId: string,
  options: { replaceSignedRevision?: string } = {},
): Promise<SwmsCallResult> {
  return call(
    address(inspectionId),
    { ...JSON_POST, body: JSON.stringify(options) },
    "Could not save the SWMS",
  );
}

/** Sign the SWMS text named by `revision` (the one the person read). */
export function signSwms(
  inspectionId: string,
  revision: string,
): Promise<SwmsCallResult> {
  return call(
    address(inspectionId, "sign"),
    { ...JSON_POST, body: JSON.stringify({ revision }) },
    "Could not sign the SWMS",
  );
}
