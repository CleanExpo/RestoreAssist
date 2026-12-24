import { trialSignupPath } from "@/lib/agent/trial-link";
import { NextResponse } from "next/server";

/**
 * The one redirect behind /start and /trial. The Location is root-relative on
 * purpose: behind the production listener the request URL's origin is the
 * listener address (https://0.0.0.0:3000), not restoreassist.app, so a
 * Location built from req.nextUrl.origin sends the browser to a dead address.
 * A relative Location is resolved by the browser against the page it asked for.
 */
export function trialRedirect(params: URLSearchParams): NextResponse {
  return new NextResponse(null, {
    status: 307,
    headers: { Location: trialSignupPath(params) },
  });
}
