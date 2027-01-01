/**
 * NIR Sync Orchestrator
 *
 * Single entry point for syncing a completed NIR to all connected integrations.
 * Dispatches in parallel. Per-provider errors are captured — one failing
 * provider never aborts the others.
 *
 * Usage:
 *   const results = await syncNIRToAllConnectedIntegrations(userId, payload)
 *   const result  = await syncNIRToSpecificIntegration(userId, integrationId, payload)
 */

import { prisma } from "@/lib/prisma";
import { syncNIRJobToXero } from "./xero/nir-sync";
import { syncNIRJobToQuickBooks } from "./quickbooks/nir-sync";
import { syncNIRJobToMYOB } from "./myob/nir-sync";
import { serviceM8Has, syncNIRJobToServiceM8 } from "./servicem8/nir-sync";
import { openConnection, type Connection } from "./nir-connection";
import { runInclusionCheck } from "@/lib/iicrc-inclusion-check";
import { getOAuthReadiness, isOAuthIntegration } from "./identity";
import { decideIntegrationWork } from "./subscription-guard";
import { claimDelivery, UnconfirmedCreateError, type Delivered } from "./nir-delivery";
import {
  isReadyOAuthCandidate,
  OAUTH_CREDENTIAL_PRESENT_WHERE,
  OAUTH_READY_PREFILTER_WHERE,
} from "@/lib/services/integrations/select-oauth";

export type { NIRJobPayload } from "./xero/nir-sync";

export interface NIRSyncResult {
  integrationId: string;
  provider: string;
  status: "success" | "error" | "skipped";
  externalId?: string;
  externalReference?: string;
  error?: string;
  /** It was sent, but not all of it arrived. */
  warning?: string;
  /** Nothing was sent now: this report had already been delivered. */
  alreadySent?: boolean;
}

/** Systems that are sent an invoice, which needs prices. ServiceM8 is sent the job. */
const INVOICED = new Set(["XERO", "QUICKBOOKS", "MYOB"]);

const PROVIDER_NAMES: Record<string, string> = {
  XERO: "Xero",
  QUICKBOOKS: "QuickBooks",
  MYOB: "MYOB",
  SERVICEM8: "ServiceM8",
};

export async function syncNIRToAllConnectedIntegrations(
  userId: string,
  payload: import("./xero/nir-sync").NIRJobPayload,
  sendAgain?: string,
): Promise<NIRSyncResult[]> {
  const report = await prisma.report.findFirst({
    where: { id: payload.reportId, userId },
    select: { id: true, userId: true, workspaceId: true },
  });
  if (!report) return [];
  const integrations = await prisma.integration.findMany({
    // RA-8446: readiness is getOAuthReadiness's answer, not status === CONNECTED.
    where: { userId, workspaceId: report.workspaceId ?? null, ...OAUTH_READY_PREFILTER_WHERE },
    select: { id: true, provider: true, status: true, name: true, icon: true, config: true, tenantId: true, realmId: true, companyId: true, tokenExpiresAt: true },
    take: 250,
  });
  if (integrations.length === 0) return [];

  // RA-5040 PR1: non-gating pre-sync read. Reviewer-prompt gaps are logged
  // for visibility only — they never block or delay the sync below.
  const inclusionCheck = runInclusionCheck(
    payload.damageType,
    payload as unknown as Record<string, unknown>,
  );
  if (inclusionCheck.missing.length > 0) {
    console.log(
      `[NIR Sync] IICRC inclusion check (${inclusionCheck.claimType}): ${inclusionCheck.missing.length} reviewer prompt(s) not yet addressed —`,
      inclusionCheck.missing.map((p) => p.id).join(", "),
    );
  }

  return Promise.all(
    integrations.filter(i => isReadyOAuthCandidate(i)).map((i) =>
      syncNIRToSpecificIntegration(userId, i.id, payload, i.provider, sendAgain),
    ),
  );
}

export async function syncNIRToSpecificIntegration(
  userId: string,
  integrationId: string,
  payload: import("./xero/nir-sync").NIRJobPayload,
  providerHint?: string,
  /** Names one decision to send a report once more that was, or may have been, delivered. */
  sendAgain?: string,
): Promise<NIRSyncResult> {
  const report = await prisma.report.findFirst({
    where: { id: payload.reportId, userId },
    select: { id: true, userId: true, workspaceId: true },
  });
  if (!report) {
    return { integrationId, provider: providerHint || "UNKNOWN", status: "error", error: "Source report not found" };
  }
  const integration = await prisma.integration.findFirst({
    where: { id: integrationId, userId, workspaceId: report.workspaceId ?? null },
    select: { id: true, userId: true, workspaceId: true, provider: true, status: true, name: true, icon: true, config: true, tenantId: true, realmId: true, companyId: true, tokenExpiresAt: true },
  });
  if (!integration)
    return {
      integrationId,
      provider: providerHint || "UNKNOWN",
      status: "error",
      error: "Integration not found",
    };
  if (!isOAuthIntegration(integration, providerHint)) {
    return { integrationId, provider: providerHint || integration.provider,
      status: "skipped", error: "Invalid OAuth integration identity or provider" };
  }
  // Credential presence is tested in SQL so token material is never read here.
  const credential = await prisma.integration.findFirst({
    where: { id: integration.id, userId, workspaceId: report.workspaceId ?? null, ...OAUTH_CREDENTIAL_PRESENT_WHERE },
    select: { id: true },
  });
  const readiness = getOAuthReadiness({ ...integration, hasOAuthCredentials: Boolean(credential) }, providerHint);
  if (!readiness.ready)
    return {
      integrationId,
      provider: integration.provider,
      status: "skipped",
      error: `Not ready: ${readiness.reason}`,
    };

  // D-030: decided on this row, the one the push below uses (its own id,
  // userId, provider and workspaceId). A business with paid history syncs as
  // before; a business that never paid is skipped once its trial or Founding
  // Trial access ends (a Founding Trial covers only its bound workspace).
  const work = await decideIntegrationWork(integration);
  if (!work.allowed) {
    return {
      integrationId,
      provider: integration.provider,
      status: "skipped",
      error: work.access.error ?? "Subscription required for this connection",
    };
  }

  const provider = integration.provider;
  const name = PROVIDER_NAMES[provider];
  if (!name) return { integrationId, provider, status: "skipped", error: "Unknown provider" };

  if (!payload.priced && INVOICED.has(provider)) {
    return {
      integrationId, provider, status: "skipped",
      error: `This job has no cost estimate yet, so there is nothing to invoice in ${name}. Generate the cost estimate, then sync it.`,
    };
  }

  // Opened before the claim, so the company the job is recorded against is the
  // one it is sent to, whoever signs in to another one meanwhile.
  let connection: Connection;
  try {
    connection = await openConnection(integration);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[NIR Sync] ${provider} connection unavailable:`, message);
    return { integrationId, provider, status: "error", error: message };
  }

  let claim: Awaited<ReturnType<typeof claimDelivery>>;
  try {
    claim = await claimDelivery(
      {
        integrationId,
        reportId: payload.reportId,
        company: connection.company,
      },
      // Finishing a job changes what ServiceM8 should say of it, and no invoice.
      provider === "SERVICEM8" ? payload : { ...payload, stage: undefined, finishedAt: undefined },
      sendAgain,
    );
  } catch (err) {
    console.error(`[NIR Sync] ${provider} delivery could not be recorded:`, err);
    return { integrationId, provider, status: "error", error: "This job couldn't be recorded as sent, so it wasn't sent. Try again." };
  }
  if (claim.state === "unconfirmed") {
    return {
      integrationId,
      provider,
      status: "error",
      error: `This job is being sent to ${name}, or was sent without an answer. Look for it in ${name} before sending it again.`,
    };
  }
  if (claim.state === "elsewhere") {
    const reference = claim.result.externalReference;
    return {
      integrationId, provider, status: "skipped", alreadySent: true,
      error: `This job was sent${reference ? ` as ${reference}` : ""} to the other ${name} company that was connected before, so it wasn't sent to this one. Send it again if it should be in this one too.`,
    };
  }
  if (claim.state === "sent") {
    const { result, changed } = claim;
    const reference = result.externalReference;
    const there = provider === "SERVICEM8" && result.externalId ? await serviceM8Has(result.externalId, connection) : "yes";
    if (there === "no") {
      return {
        integrationId, provider, status: "skipped", alreadySent: true,
        error: `This job was sent${reference ? ` as ${reference}` : ""}, but it isn't in the ${name} account connected now. It was removed there, or sent to another account. Send it again if it should be in this one.`,
      };
    }
    if (there === "unknown") {
      return {
        integrationId, provider, status: "error", ...result, alreadySent: true,
        error: `This job was sent to ${name}${reference ? ` as ${reference}` : ""} before, and ${name} couldn't be asked whether it is still there. Nothing was sent now.`,
      };
    }
    return changed
      ? {
          integrationId, provider, status: "skipped", ...result, alreadySent: true,
          error: `This job was already sent to ${name}${reference ? ` as ${reference}` : ""} and has changed since. Change it in ${name}, or remove it there and send it again.`,
        }
      : { integrationId, provider, status: "success", ...result, alreadySent: true };
  }

  let result: Delivered;
  try {
    result = await deliver(provider, integrationId, payload, connection);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[NIR Sync] ${provider} failed:`, message);
    // Kept when it may have been created, so that it isn't made a second time.
    if (!(err instanceof UnconfirmedCreateError)) {
      await claim.release().catch((e) => console.error(`[NIR Sync] ${provider} claim not released:`, e));
    }
    return { integrationId, provider, status: "error", error: message };
  }
  // It is there now, whether or not this can be written down. Without the
  // record the claim stays, and the next send says to look in the system first.
  await claim.keep(result).catch((e) => console.error(`[NIR Sync] ${provider} delivery not recorded:`, e));
  return { integrationId, provider, status: "success", ...result };
}

async function deliver(
  provider: string,
  integrationId: string,
  payload: import("./xero/nir-sync").NIRJobPayload,
  connection: Connection,
): Promise<Delivered> {
  switch (provider) {
    case "XERO": {
      const r = await syncNIRJobToXero(integrationId, payload, connection);
      return { externalId: r.xeroInvoiceId, externalReference: r.xeroInvoiceNumber };
    }
    case "QUICKBOOKS": {
      const r = await syncNIRJobToQuickBooks(integrationId, payload, connection);
      return { externalId: r.qboInvoiceId, externalReference: r.qboDocNumber };
    }
    case "MYOB": {
      const r = await syncNIRJobToMYOB(integrationId, payload, connection);
      return { externalId: r.myobSaleId };
    }
    case "SERVICEM8": {
      const r = await syncNIRJobToServiceM8(integrationId, payload, connection);
      return {
        externalId: r.sm8JobUuid,
        externalReference: r.sm8JobNumber,
        ...(r.warning && { warning: r.warning }),
      };
    }
    default:
      throw new Error("Unknown provider");
  }
}
