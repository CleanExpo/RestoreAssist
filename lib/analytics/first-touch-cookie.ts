/**
 * Stamps the existing first-touch cookie on the trial redirect, before the
 * page's script runs. A cookie that is already present is left alone.
 */

import { NextRequest, NextResponse } from "next/server";
import {
  FIRST_TOUCH_COOKIE,
  firstTouchFromUrl,
  siteHostFromHeaders,
} from "@/lib/analytics/attribution";

const NINETY_DAYS = 60 * 60 * 24 * 90;

export function stampFirstTouchCookie(
  response: NextResponse,
  req: NextRequest,
): NextResponse {
  if (req.cookies.get(FIRST_TOUCH_COOKIE)?.value) return response;
  const touch = firstTouchFromUrl({
    searchParams: req.nextUrl.searchParams,
    referrer: req.headers.get("referer"),
    siteHost: siteHostFromHeaders(req.headers),
    landing: "/signup",
  });
  if (!touch) return response;
  response.cookies.set({
    name: FIRST_TOUCH_COOKIE,
    value: encodeURIComponent(JSON.stringify(touch)),
    maxAge: NINETY_DAYS,
    path: "/",
    sameSite: "lax",
    secure: req.nextUrl.protocol === "https:",
    httpOnly: false,
  });
  return response;
}
