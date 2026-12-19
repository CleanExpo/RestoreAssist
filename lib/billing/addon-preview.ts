/**
 * RA-8667 item 2, "Preview as customer" (founder order, RA-8665): the founder
 * holds every pack, so every verdict on that account is "none" and the buy
 * buttons customers see cannot be checked. With the preview on, GET
 * /api/addons/catalog answers for a simulated business owner with no packs.
 *
 * The verdicts still come from the one judge, addonAccess. This file only
 * chooses the viewer it is asked about and marks the answer `preview`, and
 * addonControl turns a marked buy or add_seat into a control that buys
 * nothing. No screen decides anything.
 *
 * Who may use it: RestoreAssist platform support staff only. That is
 * verifyPlatformSupportOperator (PLATFORM_SUPPORT_USER_IDS, strict, no
 * development fallback) on a role read from the database. Every business owner
 * is ADMIN, so the role alone is never enough. Nothing in the iOS app.
 */

import type { NextRequest } from "next/server";
import type { Session } from "next-auth";
import { verifyAdminFromDb, verifyPlatformSupportOperator } from "@/lib/admin-auth";
import { isAllowlistedPlatformSupportOperator } from "@/lib/auth/assert-tenancy";
import { isIosShellUserAgent } from "@/lib/capacitor";
import { rejectIfIOSCapacitor } from "@/lib/ios-billing-guard";
import {
  addonAccess,
  addonFeatureLive,
  type AddonAccess,
  type AddonViewer,
} from "@/lib/billing/addon-access";
import {
  addonPreviewCookieIsFor,
  hasAddonPreviewCookie,
} from "@/lib/billing/addon-preview-guard";

/** A business owner on an active plan, with a workspace and no packs. */
export const PREVIEW_OWNER: AddonViewer = {
  isBillingOwner: true,
  inOrganisation: true,
  role: "ADMIN",
  subscriptionStatus: "ACTIVE",
  trialEndsAt: null,
  hasWorkspace: { pack: true, seat: true },
  canOpenBillingPages: true,
};

/**
 * Whether this caller may use the preview, and whether it is on for them. The
 * cheap allowlist check comes first, so an ordinary account costs no query.
 */
export async function addonPreviewState(
  request: NextRequest,
  session: Session | null,
): Promise<{ available: boolean; on: boolean }> {
  const off = { available: false, on: false };
  const userId = session?.user?.id;
  if (!userId || !(await isAllowlistedPlatformSupportOperator(userId))) return off;
  if (
    rejectIfIOSCapacitor(request) ||
    isIosShellUserAgent(request.headers.get("user-agent"))
  ) {
    return off;
  }
  const operator = await verifyPlatformSupportOperator(await verifyAdminFromDb(session));
  if (!operator.user) return off;
  return { available: true, on: addonPreviewCookieIsFor(request.headers, userId) };
}

/** For a route that only asks whether the preview is on for this caller. */
export async function addonPreviewOn(
  request: NextRequest,
  session: Session | null,
): Promise<boolean> {
  if (!hasAddonPreviewCookie(request.headers)) return false;
  return (await addonPreviewState(request, session)).on;
}

/** The simulated owner's verdict for one pack, marked as a preview. */
export function previewAccess(addon: {
  sku: string;
  perSeat: boolean;
}): AddonAccess {
  return {
    ...addonAccess({
      perSeat: addon.perSeat,
      holding: "none",
      viewer: PREVIEW_OWNER,
      featureLive: addonFeatureLive(addon.sku),
    }),
    preview: true,
  };
}
