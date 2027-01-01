/**
 * The connection one delivery goes out on.
 *
 * Signing in again can move a connection to another company at any moment. The
 * sign-in and the company are read once, together, before the delivery is
 * claimed, and the delivery is sent and recorded with exactly those.
 */
import { getTokens } from "./oauth-handler";
import { QuickBooksClient } from "./quickbooks/client";
import { MYOBClient } from "./myob/client";
import { ServiceM8Client } from "./servicem8/client";
import { getValidXeroCredentials } from "@/lib/services/xero/credentials";
import type { XeroBinding } from "@/lib/services/xero/binding";

export interface Connection {
  accessToken: string;
  /** The company in the other system. ServiceM8 doesn't name one: "". */
  company: string;
  /** Xero's own record of the sign-in, which its status is saved against. */
  binding?: XeroBinding;
}

/** Fewer than this left, and the sign-in could run out while a job is sent. */
const ABOUT_TO_EXPIRE_MS = 60_000;

const CLIENTS = { QUICKBOOKS: QuickBooksClient, MYOB: MYOBClient, SERVICEM8: ServiceM8Client };
const NAMES: Record<string, string> = { QUICKBOOKS: "QuickBooks", MYOB: "MYOB", SERVICEM8: "ServiceM8" };

export async function openConnection(integration: {
  id: string;
  provider: string;
  userId: string;
  workspaceId: string | null;
}): Promise<Connection> {
  const { id, provider } = integration;
  if (provider === "XERO") {
    const result = await getValidXeroCredentials(id, {
      expectedUserId: integration.userId,
      expectedWorkspaceId: integration.workspaceId,
    });
    if (!result.ok) {
      console.error("[XeroNirSync]", { integrationId: id, reason: result.reason, detail: result.detail });
      throw new Error(`Xero credentials unavailable (${result.reason}): ${result.detail ?? "no detail"}`);
    }
    const { accessToken, tenantId, binding } = result.data;
    return { accessToken, company: tenantId, binding };
  }

  const name = NAMES[provider] ?? provider;
  let tokens = await getTokens(id, provider);
  if (!tokens.accessToken) throw new Error(`${name} not connected`);
  const expiring =
    tokens.isExpired ||
    (tokens.tokenExpiresAt != null && tokens.tokenExpiresAt.getTime() - Date.now() < ABOUT_TO_EXPIRE_MS);
  if (expiring && tokens.refreshToken) {
    const { company } = tokens;
    await new CLIENTS[provider as keyof typeof CLIENTS](id).refreshAccessToken();
    tokens = await getTokens(id, provider);
    if (!tokens.accessToken) throw new Error(`${name} token refresh failed`);
    if (tokens.company !== company) {
      throw new Error(`The ${name} connection changed just now, so nothing was sent. Try again.`);
    }
  }
  if (!tokens.company && provider !== "SERVICEM8") {
    throw new Error(`The ${name} company is missing from the connection. Connect ${name} again.`);
  }
  return { accessToken: tokens.accessToken, company: tokens.company ?? "" };
}
