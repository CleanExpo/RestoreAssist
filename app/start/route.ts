import { trialSignupPath } from "@/lib/agent/trial-link";
import { NextRequest, NextResponse } from "next/server";

/** Stable trial entry. Sends the visitor to sign-up, which grants the trial. */
export function GET(req: NextRequest): NextResponse {
  const destination = new URL(trialSignupPath(req.nextUrl.searchParams), req.nextUrl.origin);
  return NextResponse.redirect(destination, 307);
}
