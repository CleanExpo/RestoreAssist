/**
 * Records signup_submitted only. Views are written by the sign-up page.
 * Success and the first report are written by the account and report paths.
 * Attribution comes from the existing first-touch cookie, not the body.
 */

import { NextRequest, NextResponse } from "next/server";
import {
  FIRST_TOUCH_COOKIE,
  attributionForRequest,
} from "@/lib/analytics/attribution";
import { recordPublicFunnelEvent } from "@/lib/analytics/record-signup-funnel";
import { getClientIp } from "@/lib/rate-limiter-edge";

export const dynamic = "force-dynamic";

const WINDOW_MS = 60_000;
const MAX_REQUESTS = 30;
const hits = new Map<string, number[]>();

function limited(ip: string): boolean {
  const now = Date.now();
  const recent = (hits.get(ip) ?? []).filter((at) => now - at < WINDOW_MS);
  if (recent.length >= MAX_REQUESTS) {
    hits.set(ip, recent);
    return true;
  }
  recent.push(now);
  hits.set(ip, recent);
  return false;
}

export async function POST(request: NextRequest) {
  if (limited(getClientIp(request))) {
    return NextResponse.json({ error: "Too many requests" }, { status: 429 });
  }

  let event = "";
  try {
    const body = (await request.json()) as { event?: unknown };
    if (typeof body?.event === "string") event = body.event;
  } catch {
    event = "";
  }
  if (event !== "signup_submitted") {
    return NextResponse.json({ error: "Unsupported event" }, { status: 400 });
  }

  await recordPublicFunnelEvent({
    eventName: "signup_submitted",
    attribution: attributionForRequest({
      cookie: request.cookies.get(FIRST_TOUCH_COOKIE)?.value,
      searchParams: request.nextUrl.searchParams,
      referrer: request.headers.get("referer"),
      siteHost: request.nextUrl.hostname,
      landing: "/signup",
    }),
  });

  return NextResponse.json({ data: { ok: true } });
}
