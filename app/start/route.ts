import { trialRedirect } from "@/lib/agent/trial-redirect";
import { NextRequest, NextResponse } from "next/server";

/** Stable trial entry. Sends the visitor to sign-up, which grants the trial. */
export function GET(req: NextRequest): NextResponse {
  return trialRedirect(req.nextUrl.searchParams);
}
