/**
 * Admin agent tools — read-only setup and configuration status.
 *
 * Each tool answers "is this set up, and if not, what is the next step and
 * where do I do it". Readiness rules are not re-derived here: business
 * profile, branding and pricing call the same checks that gate activation
 * (lib/setup/checks.ts), so the agent and the setup wizard cannot disagree.
 *
 * No tool refreshes a token, validates a key against a provider or writes a
 * row. The accounting check in lib/setup/checks.ts refreshes Xero tokens, so
 * this file reads the connection's readiness from the database instead.
 */

import { prisma } from "@/lib/prisma";
import {
  businessProfileCheck,
  brandingCheck,
  pricingCheck,
  type CheckResult,
} from "@/lib/setup/checks";
import { listConfiguredAiConnections } from "@/lib/services/integrations/ai-connections";
import { selectOAuthIntegration } from "@/lib/services/integrations/select-oauth";
import { getOrganizationOwner } from "@/lib/organization-credits";
import { hasActiveSubscription } from "@/lib/billing/subscription-gate";
import type {
  OfficeToolContext,
  OfficeToolResult,
  SetupItem,
  ItemStatus,
} from "./types";

/** Where each item is fixed. Paths that exist in app/ today. */
export const ADMIN_LINKS = {
  setup: "/setup",
  settings: "/dashboard/settings",
  pricing: "/dashboard/pricing-config",
  aiProviders: "/dashboard/settings/ai-providers",
  connections: "/dashboard/settings/connections",
  invoices: "/dashboard/invoices",
  team: "/dashboard/team",
  subscription: "/dashboard/subscription",
} as const;

function fromCheck(check: CheckResult, href: string): SetupItem {
  const status: ItemStatus =
    check.status === "green"
      ? "done"
      : check.status === "red"
        ? "missing"
        : "attention";
  return {
    key: check.capability,
    label: check.label,
    status,
    ...(check.note && status !== "done" ? { next: check.note } : {}),
    href,
  };
}

async function tenantOwnerId(ctx: OfficeToolContext): Promise<string> {
  return (await getOrganizationOwner(ctx.userId)) || ctx.userId;
}

/** Business profile, branding and pricing: the activation checks themselves. */
export async function getSetupChecklist(
  ctx: OfficeToolContext,
): Promise<OfficeToolResult> {
  if (!ctx.organizationId) {
    return {
      tool: "get_setup_checklist",
      facts: {
        items: [
          {
            key: "business_profile",
            label: "Business profile complete",
            status: "missing",
            next: "Finish setup to create your business profile.",
            href: ADMIN_LINKS.setup,
          } satisfies SetupItem,
        ],
      },
    };
  }
  const orgId = ctx.organizationId;
  const [profile, branding, pricing] = await Promise.all([
    businessProfileCheck(orgId),
    brandingCheck(orgId),
    pricingCheck(orgId),
  ]);
  return {
    tool: "get_setup_checklist",
    facts: {
      items: [
        fromCheck(profile, ADMIN_LINKS.settings),
        fromCheck(branding, ADMIN_LINKS.settings),
        fromCheck(pricing, ADMIN_LINKS.pricing),
      ],
    },
  };
}

/** Which AI providers the business has connected, by status. Never the key. */
export async function getAiKeyStatus(
  ctx: OfficeToolContext,
): Promise<OfficeToolResult> {
  const ownerId = await tenantOwnerId(ctx);
  const configured = await listConfiguredAiConnections(ownerId);
  const providers = configured.connections.map((c) => ({
    provider: c.provider,
    status: c.status,
    lastValidatedAt: c.lastValidatedAt ?? null,
  }));
  const active = providers.some((p) => p.status === "ACTIVE");
  const item: SetupItem = {
    key: "ai_key",
    label: "AI key connected",
    status: active ? "done" : providers.length > 0 ? "attention" : "missing",
    ...(active
      ? {}
      : {
          next:
            providers.length > 0
              ? "Your AI key is not active. Reconnect it."
              : "Add your own AI key (Anthropic, Google Gemini or OpenRouter). AI costs are billed to that key.",
        }),
    href: ADMIN_LINKS.aiProviders,
  };
  return { tool: "get_ai_key_status", facts: { item, providers } };
}

/** Accounting connection readiness from the database. No token refresh. */
export async function getAccountingConnection(
  ctx: OfficeToolContext,
): Promise<OfficeToolResult> {
  const ownerId = await tenantOwnerId(ctx);
  const providers = ["XERO", "QUICKBOOKS", "MYOB"] as const;
  const results = await Promise.all(
    providers.map(async (provider) => ({
      provider,
      result: await selectOAuthIntegration({
        prisma,
        userId: ownerId,
        provider,
        requireReady: true,
      }),
    })),
  );
  const ready = results.find((r) => r.result.ok);
  const notReady = results.find(
    (r) => !r.result.ok && r.result.reason === "NOT_READY",
  );
  const ambiguous = results.some(
    (r) => !r.result.ok && r.result.reason === "AMBIGUOUS",
  );
  const item: SetupItem = ready
    ? {
        key: "accounting",
        label: "Accounting connected",
        status: "done",
        href: ADMIN_LINKS.connections,
      }
    : {
        key: "accounting",
        label: "Accounting connected",
        status: notReady || ambiguous ? "attention" : "missing",
        next: ambiguous
          ? "More than one accounting connection was found. Choose one."
          : notReady
            ? `${notReady.provider} needs reconnecting.`
            : "Optional: connect Xero, QuickBooks or MYOB to sync invoices.",
        href: ADMIN_LINKS.connections,
      };
  return {
    tool: "get_accounting_connection",
    facts: { item, provider: ready?.provider ?? notReady?.provider ?? null },
  };
}

/**
 * Card payments to the business's own Stripe account (Stripe Connect), and
 * whether the RestoreAssist subscription is current.
 */
export async function getPaymentsSetup(
  ctx: OfficeToolContext,
): Promise<OfficeToolResult> {
  const ownerId = await tenantOwnerId(ctx);
  const [workspace, subscribed] = await Promise.all([
    prisma.workspace.findFirst({
      where: { ownerId, status: "READY" },
      orderBy: { createdAt: "asc" },
      select: {
        stripeConnectAccountId: true,
        stripeConnectChargesEnabled: true,
        stripeConnectDetailsSubmitted: true,
      },
    }),
    hasActiveSubscription(ownerId),
  ]);
  const charges = workspace?.stripeConnectChargesEnabled === true;
  const started = Boolean(workspace?.stripeConnectAccountId);
  const stripe: SetupItem = {
    key: "stripe_connect",
    label: "Card payments to your own Stripe account",
    status: charges ? "done" : started ? "attention" : "missing",
    ...(charges
      ? {}
      : {
          next: started
            ? "Finish your Stripe details so customers can pay invoices by card."
            : "Optional: connect your own Stripe account from any invoice to take card payments.",
        }),
    href: ADMIN_LINKS.invoices,
  };
  const subscription: SetupItem = {
    key: "subscription",
    label: "RestoreAssist subscription current",
    status: subscribed ? "done" : "missing",
    ...(subscribed ? {} : { next: "Billing has lapsed. Update your subscription." }),
    href: ADMIN_LINKS.subscription,
  };
  return {
    tool: "get_payments_setup",
    facts: { items: [stripe, subscription] },
    gaps: [
      "Self-hosted licence status is not recorded in this version (licence checks arrive with the own-server work).",
    ],
  };
}

/** Seats: active members and outstanding invitations. */
export async function getTeamSeats(
  ctx: OfficeToolContext,
): Promise<OfficeToolResult> {
  const ownerId = await tenantOwnerId(ctx);
  const workspace = await prisma.workspace.findFirst({
    where: { ownerId, status: "READY" },
    orderBy: { createdAt: "asc" },
    select: { id: true },
  });
  if (!workspace) {
    return {
      tool: "get_team_seats",
      facts: { active: 0, invited: 0, workspaceReady: false },
    };
  }
  const groups = await prisma.workspaceMember.groupBy({
    by: ["status"],
    where: { workspaceId: workspace.id },
    _count: { _all: true },
  });
  const count = (s: string) =>
    groups.find((g) => g.status === s)?._count._all ?? 0;
  return {
    tool: "get_team_seats",
    facts: {
      workspaceReady: true,
      active: count("ACTIVE"),
      invited: count("INVITED"),
      href: ADMIN_LINKS.team,
    },
  };
}

export const ADMIN_TOOLS = {
  get_setup_checklist: getSetupChecklist,
  get_ai_key_status: getAiKeyStatus,
  get_accounting_connection: getAccountingConnection,
  get_payments_setup: getPaymentsSetup,
  get_team_seats: getTeamSeats,
} as const;

export type AdminToolName = keyof typeof ADMIN_TOOLS;
