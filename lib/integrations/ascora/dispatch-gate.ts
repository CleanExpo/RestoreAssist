/**
 * Background dispatch check for Ascora (trial full plan, D-030).
 *
 * Ascora uses its own AscoraIntegration model and is gated at connect and at
 * the user-run sync by the SERVICE_CRM add-on (requireAddon). The trial full
 * plan makes that add-on pass while a trial runs, and the connection stays
 * active when the trial ends, so the webhook, the labour cron and the
 * CRON_SECRET path of /api/ascora/sync ask this before doing work for a row.
 *
 * The narrowing is the one the Integration dispatch check uses
 * (ownerMayDispatchIntegrationWork): a business with paid history
 * (businessOwnerHasPaidHistory) is dispatched as before RA-8728; a business
 * that never paid needs the add-on now, answered by requireAddon, the one
 * owner of the add-on rule. RestoreAssist's own system-level sync account
 * needs no special case: it is created ACTIVE (scripts/create-system-user.ts),
 * which is paid history.
 *
 * Only a definite refusal returns false. A failed read throws, so the caller's
 * error path runs and nothing is mistaken for "no access". Only the
 * integration id is logged.
 */

import { requireAddon } from "@/lib/entitlements/require-addon";
import { SERVICE_CRM_SKU } from "@/lib/billing/service-crm-addon";
import { businessOwnerHasPaidHistory } from "@/lib/integrations/subscription-guard";

export async function ascoraOwnerMayDispatch(
  integration: { id: string; userId: string },
  dispatcher: string,
): Promise<boolean> {
  if (await businessOwnerHasPaidHistory(integration.userId)) return true;
  if ((await requireAddon(integration.userId, SERVICE_CRM_SKU, { access: "new_work" })).allowed) return true;
  console.warn(
    `[${dispatcher}] Skipped Ascora integration ${integration.id}: its owner has no Service CRM access`,
  );
  return false;
}
