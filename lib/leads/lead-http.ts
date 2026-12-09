/**
 * RA-8011 Slice B: how a lead service failure becomes an HTTP answer. One
 * mapper, so the two route files cannot word the same refusal differently.
 */
import type { NextRequest, NextResponse } from "next/server";
import { apiError } from "@/lib/api-errors";
import type { LeadFailure } from "./lead-service";

export function leadFailureResponse(
  request: NextRequest,
  failure: LeadFailure,
): NextResponse {
  const response = apiError(request, {
    code: failure.code,
    message: failure.message,
    status: failure.status,
    stage: failure.stage,
    ...(failure.fields ? { fields: failure.fields } : {}),
    ...(failure.err ? { err: failure.err } : {}),
  });
  // The reservation was lost after the lead may have committed: the
  // idempotency wrapper must not cache this, and the client must look first.
  if (failure.uncertain) {
    response.headers.set("X-RestoreAssist-Idempotency-Uncertain", "true");
  }
  return response;
}
