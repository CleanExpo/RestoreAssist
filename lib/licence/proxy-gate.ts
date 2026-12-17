/**
 * Proxy hook for the self-hosted licence. Returns a 403 JSON response when an
 * API write must be refused because the licence is read-only; otherwise null.
 * No-op unless SELF_HOSTED=true (getLicenceStatus is always writable then).
 */
import { NextResponse } from "next/server";
import {
  getLicenceStatus,
  isAllowedWhenReadOnly,
  type LicenceStatusOptions,
} from "./licence";

export function licenceReadOnlyResponse(
  method: string,
  pathname: string,
  opts: LicenceStatusOptions = {},
): NextResponse | null {
  if (!pathname.startsWith("/api/")) return null;
  const status = getLicenceStatus(opts);
  if (status.writable) return null;
  if (isAllowedWhenReadOnly(method, pathname)) return null;
  return NextResponse.json(
    { error: { code: "LICENCE_READ_ONLY", message: status.message } },
    { status: 403 },
  );
}
