/**
 * Records signup_submitted only. Views are written by the sign-up page.
 * Success and the first report are written by the account and report paths.
 * Attribution comes from the existing first-touch cookie, not the body.
 */

import { NextRequest, NextResponse } from "next/server";
import {
  FIRST_TOUCH_COOKIE,
  attributionForRequest,
  siteHostFromHeaders,
} from "@/lib/analytics/attribution";
import { recordPublicFunnelEvent } from "@/lib/analytics/record-signup-funnel";
import {
  clientIpFromHeaders,
  takeSignupViewSlot,
} from "@/lib/analytics/signup-view-limit";
import { readBoundedBody } from "@/lib/media/bounded-body";

export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 2_048;
const WRITE_BUDGET_MS = 400;

export async function POST(request: NextRequest) {
  if (!takeSignupViewSlot(clientIpFromHeaders(request.headers))) {
    return NextResponse.json({ error: "Too many requests" }, { status: 429 });
  }

  // Content-Length is client-supplied. Count the bytes that arrive.
  const bytes = await readBoundedBody(request, MAX_BODY_BYTES);
  if (!bytes) {
    return NextResponse.json({ error: "Request body is too large" }, { status: 413 });
  }

  let event = "";
  try {
    const body = JSON.parse(bytes.toString("utf8")) as { event?: unknown };
    if (body && typeof body === "object" && typeof body.event === "string") {
      event = body.event;
    }
  } catch {
    event = "";
  }
  if (event !== "signup_submitted") {
    return NextResponse.json({ error: "Unsupported event" }, { status: 400 });
  }

  await Promise.race([
    recordPublicFunnelEvent({
      eventName: "signup_submitted",
      attribution: attributionForRequest({
        cookie: request.cookies.get(FIRST_TOUCH_COOKIE)?.value,
        searchParams: request.nextUrl.searchParams,
        referrer: request.headers.get("referer"),
        siteHost: siteHostFromHeaders(request.headers),
        landing: "/signup",
      }),
    }),
    new Promise<void>((resolve) => {
      setTimeout(resolve, WRITE_BUDGET_MS);
    }),
  ]);

  return NextResponse.json({ data: { ok: true } });
}
