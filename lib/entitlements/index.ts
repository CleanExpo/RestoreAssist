/**
 * RA-6922 (P1) — BYOK monetisation entitlement layer (public surface).
 */

export {
  ADDON_SKUS,
  isAddonSku,
  type AddonSku,
} from "./types";

export {
  addonRequired,
  requireAddon,
  requireAddonForWorkspace,
  requireAddonOrThrow,
  getEntitlementWorkspaceForUser,
  isAddonEntitledForUser,
  isAddonEntitledForResource,
  requireAddonForResource,
  AddonNotEntitledError,
  type AddonDenyReason,
  type AddonGateAllowed,
  type AddonGateBlocked,
  type AddonGateResult,
} from "./require-addon";
