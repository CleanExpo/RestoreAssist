import crypto from "crypto";
import { prisma } from "@/lib/prisma";
import { selectOAuthIntegration } from "@/lib/services/integrations/select-oauth";
import { decrypt } from "@/lib/credential-vault";
import { getValidXeroAccessToken } from "@/lib/services/xero/credentials";
import { getValidQuickBooksAccessToken } from "@/lib/services/quickbooks/credentials";
import { getValidMYOBAccessToken } from "@/lib/services/myob/credentials";
import {
  getWorkspaceForUser,
  listProviderConnections,
  validateProviderKey,
  OPERATING_PROVIDERS,
  type AiProvider,
} from "@/lib/workspace/provider-connections";
import { generateIICRCReportPDF } from "@/lib/generate-iicrc-report-pdf";
import { validateOrganizationLocaleProfile } from "@/lib/locale/validate-organization-profile";
import {
  describeFundedTrial,
  type FundedTrialCoverage,
} from "@/lib/ai/platform-trial-credential";
import { TRIAL_AI_KEY_BODY } from "@/lib/signup-pricing-honesty";

/**
 * New-client startup readiness checks.
 *
 * A new organisation cannot use the app until `Organization.setupCompletedAt`
 * is set, which `POST /api/setup/activate` does ONLY after `runAllChecks`
 * returns zero `red` results (server-side re-validation — the client cannot
 * skip steps). Status meaning:
 *
 *   red    = REQUIRED / blocking — activation is refused while any check is red.
 *   yellow = OPTIONAL — surfaced in the wizard but does not block activation
 *            (the client can complete it later in Settings).
 *   green  = satisfied.
 *
 * Required (RED-when-unmet) — must pass to start using the app:
 *   - business_profile       (legalName + region + timezone + ABN/NZBN or PRE_TRADING)
 *   - pricing                (master qualified hours + administration fee)
 *   - sample_report_render   (IICRC PDF generation works — system health)
 *   - chain_of_custody       (hashing + UTC timestamps work — system health)
 *   - byok_keys              (≥1 ACTIVE operating-provider key that validates,
 *                            or a funded TRIAL with platform credits — yellow)
 *
 * Optional (YELLOW-when-unmet) — do not block activation:
 *   - cloud_storage, accounting, welcome_email
 *   - branding               (the wizard labels the step OPTIONAL; PDFs fall
 *                            back to the default brand)
 *
 * Prelaunch audit J-02: branding, welcome_email and a platform AI probe (since
 * removed, RA-8908) used to be red, so a blank optional step, or platform
 * settings the tenant cannot see, refused "Generate your first report" for
 * every new business.
 */
export type CheckStatus = "green" | "yellow" | "red";

export interface CheckResult {
  capability: string;
  label: string;
  status: CheckStatus;
  note?: string;
}

type Check = (orgId: string) => Promise<CheckResult>;

export const businessProfileCheck: Check = async (orgId) => {
  const org = await prisma.organization.findUnique({
    where: { id: orgId },
    select: {
      legalName: true,
      country: true,
      abn: true,
      nzbn: true,
      state: true,
      timezone: true,
      tradingStatus: true,
    },
  });
  if (!org) {
    return {
      capability: "business_profile",
      label: "Business profile complete",
      status: "red",
      note: "Organization not found",
    };
  }
  const localeValidation = validateOrganizationLocaleProfile(
    org,
    { requireComplete: org.tradingStatus !== "PRE_TRADING" },
  );
  const missing =
    !org.legalName ||
    !org.state ||
    !localeValidation.valid;
  return {
    capability: "business_profile",
    label: "Business profile complete",
    status: missing ? "red" : "green",
    note: missing
      ? !localeValidation.valid
        ? localeValidation.error
        : `Add legal name and region${org.tradingStatus === "PRE_TRADING" ? "" : `, plus a valid ${org.country === "NZ" ? "NZBN" : "ABN"}`}`
      : undefined,
  };
};

export const brandingCheck: Check = async (orgId) => {
  const org = await prisma.organization.findUnique({
    where: { id: orgId },
    select: { logoUrl: true, primaryColor: true },
  });
  if (!org)
    return {
      capability: "branding",
      label: "Branding set",
      status: "red",
      note: "Organization not found",
    };
  if (!org.logoUrl && !org.primaryColor)
    return {
      capability: "branding",
      label: "Branding set",
      status: "yellow",
      note: "No logo or primary colour set",
    };
  if (!org.logoUrl || !org.primaryColor)
    return {
      capability: "branding",
      label: "Branding set",
      status: "yellow",
      note: "Logo or primary colour missing",
    };
  return { capability: "branding", label: "Branding set", status: "green" };
};

export const pricingCheck: Check = async (orgId) => {
  const p = await prisma.organizationPricingConfig.findUnique({
    where: { organizationId: orgId },
    select: { masterQualifiedNormalHours: true, administrationFee: true },
  });
  const ready =
    p != null &&
    p.masterQualifiedNormalHours != null &&
    p.administrationFee != null;
  return {
    capability: "pricing",
    label: "Pricing config",
    status: ready ? "green" : "red",
    note: ready ? undefined : "Set labour rates and admin fee",
  };
};

// Renders a minimal IICRC PDF in-memory using the hydrated organization profile.
// Green when pdf-lib returns a non-trivial byte buffer (> 1 KB); red on any throw.
export const sampleReportRenderCheck: Check = async (orgId) => {
  try {
    const org = await prisma.organization.findUnique({
      where: { id: orgId },
      select: {
        legalName: true,
        tradingName: true,
        name: true,
        abn: true,
        address: true,
      },
    });
    const businessName = org?.legalName ?? org?.tradingName ?? org?.name ?? "—";
    const bytes = await generateIICRCReportPDF({
      id: orgId || "setup-health-probe",
      user: {
        businessName,
        businessAddress: org?.address ?? null,
        businessABN: org?.abn ?? null,
      },
    });
    if (bytes.byteLength <= 1024) {
      return {
        capability: "sample_report_render",
        label: "Sample report rendering",
        status: "red",
        note: `PDF too small (${bytes.byteLength} bytes)`,
      };
    }
    return {
      capability: "sample_report_render",
      label: "Sample report rendering",
      status: "green",
    };
  } catch (err) {
    console.error("[setup-check] sample_report_render failed:", err);
    return {
      capability: "sample_report_render",
      label: "Sample report rendering",
      status: "red",
      note: "Sample report rendering failed",
    };
  }
};

// Smoke-tests the C2PA-style manifest primitives (CLAUDE.md rule #21): hashes a
// 1-px PNG fixture with SHA-256 and stamps a UTC timestamp. Green when both
// primitives return well-formed values; red on any throw. The fuller manifest
// (GPS + device + user hash) is exercised at evidence-capture time — this check
// confirms the crypto + clock primitives are available in the runtime.
const ONE_PX_PNG_FIXTURE = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6300010000000500010d0a2db40000000049454e44ae426082",
  "hex",
);

const chainOfCustodyCheck: Check = async () => {
  try {
    const sha256 = crypto
      .createHash("sha256")
      .update(ONE_PX_PNG_FIXTURE)
      .digest("hex");
    const capturedAt = new Date().toISOString();
    if (!/^[a-f0-9]{64}$/.test(sha256)) {
      return {
        capability: "chain_of_custody",
        label: "Photo chain-of-custody",
        status: "red",
        note: "SHA-256 returned malformed digest",
      };
    }
    if (Number.isNaN(Date.parse(capturedAt))) {
      return {
        capability: "chain_of_custody",
        label: "Photo chain-of-custody",
        status: "red",
        note: "UTC timestamp not parseable",
      };
    }
    return {
      capability: "chain_of_custody",
      label: "Photo chain-of-custody",
      status: "green",
    };
  } catch (err) {
    console.error("[setup-check] chain_of_custody failed:", err);
    return {
      capability: "chain_of_custody",
      label: "Photo chain-of-custody",
      status: "red",
      note: "Chain-of-custody primitives failed",
    };
  }
};

// ─── cloud_storage ──────────────────────────────────────────────────────────
//
// The BYOK Google Drive integration stores tokens on the `Organization`
// storage-provider fields (RA-408 / SP-1), NOT the next-auth `Account` row —
// that is a separate sign-in credential the Drive mirror never reads. We only
// attempt a token probe when the org has selected GOOGLE_DRIVE and holds a
// non-null access token; otherwise the workspace simply hasn't connected Drive
// yet (yellow). A single `files.list?pageSize=1` call confirms the access
// token is still live without listing real files.
const cloudStorageCheck: Check = async (orgId) => {
  const capability = "cloud_storage";
  const label = "Cloud storage";

  const org = await prisma.organization.findUnique({
    where: { id: orgId },
    select: {
      storageProvider: true,
      storageProviderAccessToken: true,
    },
  });
  if (
    !org ||
    org.storageProvider !== "GOOGLE_DRIVE" ||
    !org.storageProviderAccessToken
  ) {
    return {
      capability,
      label,
      status: "yellow",
      note: "Not connected — optional",
    };
  }

  // storageProviderAccessToken is encrypted at rest via lib/credential-vault —
  // decrypt before using it as a Bearer.
  const accessToken = decrypt(org.storageProviderAccessToken);

  try {
    const res = await fetch(
      "https://www.googleapis.com/drive/v3/files?pageSize=1&fields=files(id)",
      { headers: { Authorization: `Bearer ${accessToken}` } },
    );
    if (res.ok) {
      return {
        capability,
        label,
        status: "green",
        note: "Google Drive connected",
      };
    }
    if (res.status === 401 || res.status === 403) {
      return {
        capability,
        label,
        status: "red",
        note: "Google Drive token rejected — reconnect required",
      };
    }
    return {
      capability,
      label,
      status: "red",
      note: `Google Drive API returned ${res.status}`,
    };
  } catch {
    return {
      capability,
      label,
      status: "red",
      note: "Google Drive API unreachable",
    };
  }
};

// ─── accounting ─────────────────────────────────────────────────────────────
//
// Accounting integrations live on the `Integration` table keyed by userId. A
// user connects ONE bookkeeping system, so we validate whichever of Xero,
// QuickBooks, or MYOB is CONNECTED (day-1 readiness — RA follow-up). For Xero we
// keep the `GET /connections` probe (the cheapest authenticated call it
// exposes). For QuickBooks/MYOB the token helper both refreshes a near-expiry
// token AND surfaces DISCONNECTED/RECONNECT_REQUIRED/REFRESH_FAILED, so its
// `ok` result is itself the readiness signal. ServiceM8/Ascora still fall
// through to yellow until they get their own token-manager helper.
const ACCOUNTING_PROVIDERS = ["XERO", "QUICKBOOKS", "MYOB"] as const;
type AccountingProvider = (typeof ACCOUNTING_PROVIDERS)[number];

const ACCOUNTING_PROVIDER_LABEL: Record<AccountingProvider, string> = {
  XERO: "Xero",
  QUICKBOOKS: "QuickBooks",
  MYOB: "MYOB",
};

function reconnectNote(name: string, reason: string): string {
  if (reason === "DISCONNECTED") return `${name} not connected`;
  if (reason === "RECONNECT_REQUIRED")
    return `${name} reconnect required (refresh token unavailable)`;
  return `${name} token refresh failed — reconnect required`;
}

export const accountingCheck: Check = async (orgId) => {
  const capability = "accounting";
  const label = "Accounting integration";
  const notConnected = {
    capability,
    label,
    status: "yellow" as const,
    note: "Not connected — optional",
  };

  const org = await prisma.organization.findUnique({
    where: { id: orgId },
    select: { ownerId: true },
  });
  if (!org) return notConnected;

  const selections = await Promise.all(ACCOUNTING_PROVIDERS.map(provider =>
    selectOAuthIntegration({ prisma, userId: org.ownerId, provider, requireReady: true }),
  ));
  if (selections.some(result => !result.ok && result.reason === "AMBIGUOUS")) {
    return { capability, label, status: "yellow", note: "Choose an accounting workspace connection before checking it." };
  }
  const selected = selections.find(result => result.ok);
  const integration = selected?.ok ? selected.data : null;
  if (!integration) return notConnected;

  const provider = integration.provider as AccountingProvider;
  const name = ACCOUNTING_PROVIDER_LABEL[provider];

  // QuickBooks / MYOB: the token helper validates + refreshes; its ok is green.
  if (provider === "QUICKBOOKS" || provider === "MYOB") {
    const helper =
      provider === "QUICKBOOKS"
        ? getValidQuickBooksAccessToken
        : getValidMYOBAccessToken;
    const cred = await helper(integration.id);
    if (cred.ok) {
      return { capability, label, status: "green", note: `${name} connected` };
    }
    console.error(`[SetupChecks/${name}]`, {
      integrationId: integration.id,
      reason: cred.reason,
      detail: cred.detail,
    });
    return {
      capability,
      label,
      status: "red",
      note: reconnectNote(name, cred.reason),
    };
  }

  // Xero: refresh the token, then probe the cheapest authenticated endpoint.
  const credResult = await getValidXeroAccessToken(integration.id, { expectedTenantId: integration.tenantId ?? undefined, expectedUserId: integration.userId, expectedWorkspaceId: integration.workspaceId });
  if (!credResult.ok) {
    console.error("[SetupChecks/Xero]", {
      integrationId: integration.id,
      reason: credResult.reason,
      detail: credResult.detail,
    });
    return {
      capability,
      label,
      status: "red",
      note: reconnectNote(name, credResult.reason),
    };
  }
  const accessToken = credResult.data;

  try {
    const res = await fetch("https://api.xero.com/connections", {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (res.ok) {
      return { capability, label, status: "green", note: "Xero connected" };
    }
    if (res.status === 401 || res.status === 403) {
      return {
        capability,
        label,
        status: "red",
        note: "Xero token rejected — reconnect required",
      };
    }
    return {
      capability,
      label,
      status: "red",
      note: `Xero API returned ${res.status}`,
    };
  } catch {
    return {
      capability,
      label,
      status: "red",
      note: "Xero API unreachable",
    };
  }
};

// ─── byok_keys ──────────────────────────────────────────────────────────────
//
// BYOK provider keys live in `ProviderConnection`, keyed by workspaceId. We
// resolve the org owner's active workspace, list ACTIVE provider connections,
// filter to OPERATING providers only (OPERATING_PROVIDERS — the ones that
// power client report generation), and call `validateProviderKey`
// for each. That helper makes the minimal probe (`/v1/models`, `/auth/key`,
// etc.) and persists the validation status.
//
// GREEN  = ≥1 ACTIVE operating-provider connection passes validateProviderKey
// RED    = no operating provider available (no workspace, zero connections,
//          only non-operating providers such as GEMMA or ELEVENLABS present,
//          or all operating keys fail validation)
//
// GOOGLE here is a Gemini API key and counts as an operating provider (see
// OPERATING_PROVIDERS). GEMMA is the platform's own inference service and is
// not probed (RA-8908): the probe was a model call on our account for every
// new business.
/** Customer-facing names for each operating AI provider. */
const OPERATING_PROVIDER_LABELS: Record<string, string> = {
  ANTHROPIC: "Anthropic",
  OPENAI: "OpenAI",
  GOOGLE: "Google Gemini",
  OPENROUTER: "OpenRouter",
  META: "Meta",
};

/**
 * The no-key message, generated from OPERATING_PROVIDERS so it never names
 * fewer providers than the gate actually accepts.
 */
export function noOperatingKeyNote(): string {
  const names = OPERATING_PROVIDERS.map((p) => OPERATING_PROVIDER_LABELS[p] ?? p);
  const list =
    names.length > 1
      ? `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`
      : names.join("");
  return `Add your ${list} API key to operate RestoreAssist.`;
}

function trialByokResult(
  trial: FundedTrialCoverage | null | undefined,
): CheckResult | null {
  // Missing / undefined coverage is the paid path: hard-require BYOK.
  // Live-probe mocks and a failed describe() must not throw here.
  if (!trial?.fundedTrial) return null;
  const connectionNote = trial.anthropicStatus === "DISABLED"
    ? "Anthropic connection disabled — review the connection before generating AI reports."
    : trial.anthropicStatus === "FAILED"
      ? "Anthropic connection failed validation — review the connection before generating AI reports."
      : null;
  return {
    capability: "byok_keys",
    label: "BYOK AI keys",
    // Yellow: a funded trial can finish setup without a key. AI reports
    // stay refused until it adds one (RA-8908).
    status: "yellow",
    note: connectionNote ?? TRIAL_AI_KEY_BODY,
  };
}

export const byokKeysCheck: Check = async (orgId) => {
  const capability = "byok_keys";
  const label = "BYOK AI keys";
  const NO_KEY_NOTE = noOperatingKeyNote();

  const org = await prisma.organization.findUnique({
    where: { id: orgId },
    select: { ownerId: true },
  });
  if (!org) {
    return {
      capability,
      label,
      status: "red",
      note: NO_KEY_NOTE,
    };
  }

  const trialResult = trialByokResult(await describeFundedTrial(org.ownerId));

  const workspace = await getWorkspaceForUser(org.ownerId);
  if (!workspace) {
    if (trialResult) return trialResult;
    return {
      capability,
      label,
      status: "red",
      note: NO_KEY_NOTE,
    };
  }

  const connections = await listProviderConnections(workspace.id);

  // Operating providers (see OPERATING_PROVIDERS, including Meta) power client
  // report generation. Sourced from that shared list so this gate
  // and the onboarding presence check never disagree about what "has a key" is.
  const operatingActive = connections.filter(
    (c) =>
      c.status === "ACTIVE" &&
      OPERATING_PROVIDERS.includes(c.provider as AiProvider),
  );

  if (operatingActive.length === 0) {
    // RA-6801 / RA-8908: a funded trial may activate without a key, so Skip
    // is not the only way out of the wizard. Paid / expired / zero-credit
    // orgs still red-block here.
    if (trialResult) return trialResult;
    return {
      capability,
      label,
      status: "red",
      note: NO_KEY_NOTE,
    };
  }

  const results = await Promise.all(
    operatingActive.map(async (c) => ({
      provider: c.provider as AiProvider,
      result: await validateProviderKey(workspace.id, c.provider as AiProvider),
    })),
  );

  const valid = results.filter((r) => r.result.valid);
  if (valid.length > 0) {
    return {
      capability,
      label,
      status: "green",
      note: `${valid.length}/${results.length} key(s) verified (${valid.map((v) => v.provider).join(", ")})`,
    };
  }

  const failed = results.map((r) => r.provider);
  return {
    capability,
    label,
    status: "red",
    note: `BYOK key rejected: ${failed.join(", ")} — re-enter API key`,
  };
};

/**
 * welcome_email — Mailtrap Sending API + SENDER_EMAIL are present.
 * Does not send a test email.
 */
function extractFromDomain(fromEmail: string | undefined): string | null {
  if (!fromEmail) return null;
  // Accepts "Name <addr@domain>" or "addr@domain".
  const angle = fromEmail.match(/<([^>]+)>/);
  const addr = (angle ? angle[1] : fromEmail).trim();
  const at = addr.lastIndexOf("@");
  if (at < 0) return null;
  return addr.slice(at + 1).toLowerCase();
}

const welcomeEmailCheck: Check = async () => {
  const capability = "welcome_email";
  const label = "Welcome email";

  const mailtrapKey = process.env.MAILTRAP_API_KEY?.trim();
  const senderEmail = process.env.SENDER_EMAIL?.trim();
  if (mailtrapKey && senderEmail) {
    const domain =
      extractFromDomain(senderEmail) ?? extractFromDomain(`x@${senderEmail}`);
    return {
      capability,
      label,
      status: "green",
      note: `Mailtrap Sending API configured (from ${domain ?? senderEmail})`,
    };
  }

  return {
    capability,
    label,
    status: "yellow",
    note: "MAILTRAP_API_KEY+SENDER_EMAIL not configured",
  };
};

export const CHECKS: Check[] = [
  businessProfileCheck,
  brandingCheck,
  pricingCheck,
  sampleReportRenderCheck,
  chainOfCustodyCheck,
  cloudStorageCheck,
  accountingCheck,
  byokKeysCheck,
  welcomeEmailCheck,
];

export async function runAllChecks(orgId: string): Promise<CheckResult[]> {
  return Promise.all(CHECKS.map((c) => c(orgId)));
}
