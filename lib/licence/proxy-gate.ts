/**
 * Proxy hook for the self-hosted licence. Returns a 403 JSON response when an
 * API request must be refused because the licence is read-only, or because it
 * buys something the licence already decides; otherwise null.
 * No-op unless SELF_HOSTED=true (getLicenceStatus is always writable then).
 */
import { NextResponse } from "next/server";
import {
  getLicenceStatus,
  isAllowedWhenReadOnly,
  isLicenceEnforced,
  type LicenceStatusOptions,
} from "./licence";

/** Stripe purchases of a RestoreAssist plan or add-on: an own server's licence carries both. */
const BUYS_A_PLAN = [
  "/api/addons/checkout",
  "/api/checkout-lifetime",
  "/api/create-checkout-session",
  "/api/reactivate-subscription",
];

export function licenceReadOnlyResponse(
  method: string,
  pathname: string,
  opts: LicenceStatusOptions = {},
): NextResponse | null {
  if (!pathname.startsWith("/api/")) return null;
  const status = getLicenceStatus(opts);
  const enforced = "selfHosted" in opts ? isLicenceEnforced(opts.selfHosted ?? "") : isLicenceEnforced();
  if (enforced && BUYS_A_PLAN.includes(pathname.replace(/\/$/, ""))) {
    return NextResponse.json(
      {
        error: {
          code: "PLAN_ON_LICENCE",
          message: "Your licence sets this copy's plan and add-ons. Contact RestoreAssist to change them.",
        },
      },
      { status: 403 },
    );
  }
  if (status.writable) return null;
  if (isAllowedWhenReadOnly(method, pathname)) return null;
  return NextResponse.json(
    { error: { code: "LICENCE_READ_ONLY", message: status.message } },
    { status: 403 },
  );
}
