import { trialRedirect } from "@/lib/agent/trial-redirect";
import { NextRequest, NextResponse } from "next/server";

/** Alias of /start. */
export function GET(req: NextRequest): NextResponse {
  return trialRedirect(req.nextUrl.searchParams);
}
