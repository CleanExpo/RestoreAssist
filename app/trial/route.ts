import { stampFirstTouchCookie } from "@/lib/analytics/first-touch-cookie";
import { trialRedirect } from "@/lib/agent/trial-redirect";
import { NextRequest, NextResponse } from "next/server";

/** Alias of /start. */
export function GET(req: NextRequest): NextResponse {
  return stampFirstTouchCookie(trialRedirect(req.nextUrl.searchParams), req);
}
