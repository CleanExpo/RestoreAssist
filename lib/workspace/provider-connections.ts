/**
 * RA-414: ProviderConnection Service Layer
 *
 * Manages workspace AI provider connections — stores encrypted BYOK API keys
 * in the ProviderConnection table and provides a clean interface for:
 *   - Upserting (saving) provider keys, AES-256-GCM encrypted at rest
 *   - Resolving (decrypting) keys for dispatch use
 *   - Validating keys by test-calling each provider
 *   - Listing masked connections for the settings UI
 *   - Resolving the active workspace for a given user
 *
 * SECURITY RULES:
 *   - Plaintext API keys are NEVER stored — only encrypted blobs
 *   - Plaintext keys are NEVER returned from this module — only masked versions
 *   - Decrypted keys flow only to the BYOK dispatch layer (never to API responses)
 */

import { prisma } from "../prisma";
import { encrypt, decrypt } from "../credential-vault";

// ─── Types ───────────────────────────────────────────────────────────────────

/** Mirrors the Prisma AiProvider enum */
export type AiProvider =
  | "ANTHROPIC"
  | "OPENAI"
  | "GOOGLE"
  | "GEMMA"
  | "ELEVENLABS"
  | "OPENROUTER"
  | "META"
  /** Voice & SMS add-on: the client's own Twilio account. Not an AI provider. */
  | "TWILIO";

/**
 * Hosted Meta Llama API (Meta Model API). Checked against
 * https://llama.developer.meta.com/docs/ on 2026-11-05: the official surface
 * is OpenAI-compatible Chat Completions at this base, with Bearer auth.
 * Keys are prefixed `LLM_`. GET `{base}/models` checks a key without running
 * a completion. `muse-spark-1.3` is the current standard-mode chat model.
 */
export const META_API_BASE_URL = "https://api.meta.ai/v1";
export const META_DEFAULT_CHAT_MODEL = "muse-spark-1.3";

/** Mirrors the Prisma ProviderConnectionStatus enum */
export type ProviderConnectionStatus = "ACTIVE" | "FAILED" | "DISABLED";

/** Schema-valid status for a provider key that failed validation */
export const CONNECTION_FAILED_STATUS = "FAILED" as const;

/** Shape stored (encrypted) in encryptedCredentials */
interface CredentialPayload {
  apiKey: string;
  /**
   * ELEVENLABS-only: the workspace's default Voice ID. Optional and rides
   * inside the same AES-256-GCM blob as the key (it is a preference, not a
   * secret, but co-locating it avoids a schema column for a single provider).
   */
  voiceId?: string;
  /**
   * OPENROUTER-only: the workspace's default model routing slug
   * (e.g. "deepseek/deepseek-chat"). Like voiceId, it is a preference co-located
   * in the encrypted blob to avoid a schema column for a single provider.
   */
  model?: string;
  /**
   * TWILIO-only: the Account SID (apiKey holds the Auth Token) and the
   * client's own number. Co-located in the encrypted blob, like voiceId.
   */
  accountSid?: string;
  fromNumber?: string;
}

/** Decrypted credentials for a provider connection (server-side only). */
export interface ResolvedProviderCredentials {
  lastValidatedAt?: Date | null;
  apiKey: string;
  voiceId?: string;
  model?: string;
  accountSid?: string;
  fromNumber?: string;
}

/** Safe public representation — no plaintext key exposed */
export interface ProviderConnectionSummary {
  id: string;
  workspaceId: string;
  provider: AiProvider;
  status: ProviderConnectionStatus;
  maskedKey: string; // e.g. "sk-ant-...•••••••••••••••••••••••••••••••••1234"
  lastValidatedAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertProviderConnectionInput {
  workspaceId: string;
  provider: AiProvider;
  /** Plaintext API key — encrypted before persistence */
  plaintextApiKey: string;
  /** ELEVENLABS-only: optional default Voice ID stored alongside the key. */
  voiceId?: string;
  /** OPENROUTER-only: optional default model slug stored alongside the key. */
  model?: string;
  /** TWILIO-only: Account SID and the client's own number (plaintextApiKey is the Auth Token). */
  accountSid?: string;
  fromNumber?: string;
  /** Optional WorkspaceMember.id of the member saving the key */
  memberId?: string;
}

export interface ValidateProviderResult {
  provider: AiProvider;
  valid: boolean;
  errorMessage?: string;
  latencyMs: number;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Mask a plaintext API key for safe display (first 10 + dots + last 4). */
export function maskApiKey(key: string): string {
  if (key.length <= 14) return "•".repeat(key.length);
  const prefix = key.slice(0, 10);
  const suffix = key.slice(-4);
  return `${prefix}${"•".repeat(Math.max(12, key.length - 14))}${suffix}`;
}

/** Encrypt a CredentialPayload to the string stored in the DB. */
function encryptCredentials(payload: CredentialPayload): string {
  return encrypt(JSON.stringify(payload));
}

/** Decrypt and parse the stored credentials blob. */
function decryptCredentials(encrypted: string): CredentialPayload {
  const json = decrypt(encrypted);
  return JSON.parse(json) as CredentialPayload;
}

/** Map a Prisma ProviderConnection row to the safe summary shape. */
function toSummary(row: any): ProviderConnectionSummary {
  let maskedKey = "•••••••••••••••••••";
  try {
    // Voice & SMS secrets (a Twilio Auth Token, an ElevenLabs key) are never
    // shown even in part: the constant mask above is all that leaves.
    if (row.encryptedCredentials && !VOICE_SMS_PROVIDERS.includes(row.provider)) {
      const payload = decryptCredentials(row.encryptedCredentials);
      maskedKey = maskApiKey(payload.apiKey);
    }
  } catch {
    // Decryption failed (e.g. empty placeholder) — show generic mask
  }

  return {
    id: row.id,
    workspaceId: row.workspaceId,
    provider: row.provider as AiProvider,
    status: row.status as ProviderConnectionStatus,
    maskedKey,
    lastValidatedAt: row.lastValidatedAt?.toISOString() ?? null,
    lastError: row.lastError ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Find the first READY workspace owned by or containing the given userId.
 * Returns null if the user has no workspace.
 */
export async function getWorkspaceForUser(
  userId: string,
): Promise<{ id: string; name: string } | null> {
  // Prefer the workspace the user owns
  const owned = await prisma.workspace.findFirst({
    where: { ownerId: userId, status: "READY" },
    select: { id: true, name: true },
    orderBy: { createdAt: "asc" },
  });
  if (owned) return owned;

  // Fall back to any workspace they're an active member of
  const membership = await prisma.workspaceMember.findFirst({
    where: { userId, status: "ACTIVE" },
    select: { workspace: { select: { id: true, name: true, status: true } } },
    orderBy: { joinedAt: "asc" },
  });
  if (membership?.workspace?.status === "READY") {
    return {
      id: membership.workspace.id,
      name: membership.workspace.name,
    };
  }

  return null;
}

/**
 * List all provider connections for a workspace (safe, masked keys).
 */
export async function listProviderConnections(
  workspaceId: string,
): Promise<ProviderConnectionSummary[]> {
  const rows = await prisma.providerConnection.findMany({
    where: { workspaceId },
    orderBy: { provider: "asc" },
  });
  return rows.map(toSummary);
}

/**
 * Get the decrypted API key for a given provider in a workspace.
 * Returns null if no ACTIVE connection exists or if the key is empty.
 *
 * IMPORTANT: The returned key must NEVER be sent to the client.
 * It should only be passed to byokDispatch / workspaceByokDispatch.
 */
export async function getProviderApiKey(
  workspaceId: string,
  provider: AiProvider,
): Promise<string | null> {
  const row = await prisma.providerConnection.findUnique({
    where: { workspaceId_provider: { workspaceId, provider } },
    select: { status: true, encryptedCredentials: true },
  });

  if (!row || row.status !== "ACTIVE" || !row.encryptedCredentials) {
    return null;
  }

  try {
    const payload = decryptCredentials(row.encryptedCredentials);
    return payload.apiKey?.trim() || null;
  } catch (err) {
    console.error(
      `[getProviderApiKey] Decryption failed for workspace ${workspaceId} / ${provider}:`,
      err,
    );
    return null;
  }
}

/**
 * Get the full decrypted credentials (key + optional voiceId) for a provider
 * in a workspace. Returns null if no ACTIVE connection exists or the key is
 * empty. Used by the ElevenLabs resolver, which needs the Voice ID alongside
 * the key.
 *
 * IMPORTANT: The returned credentials must NEVER be sent to the client.
 */
export async function getProviderCredentials(
  workspaceId: string,
  provider: AiProvider,
): Promise<ResolvedProviderCredentials | null> {
  const row = await prisma.providerConnection.findUnique({
    where: { workspaceId_provider: { workspaceId, provider } },
    select: { status: true, lastValidatedAt: true, encryptedCredentials: true },
  });

  if (!row || row.status !== "ACTIVE" || !row.encryptedCredentials) {
    return null;
  }

  try {
    const payload = decryptCredentials(row.encryptedCredentials);
    const apiKey = payload.apiKey?.trim();
    if (!apiKey) return null;
    return {
      apiKey,
      lastValidatedAt: row.lastValidatedAt,
      voiceId: payload.voiceId?.trim() || undefined,
      model: payload.model?.trim() || undefined,
      accountSid: payload.accountSid?.trim() || undefined,
      fromNumber: payload.fromNumber?.trim() || undefined,
    };
  } catch (err) {
    console.error(
      `[getProviderCredentials] Decryption failed for workspace ${workspaceId} / ${provider}:`,
      err,
    );
    return null;
  }
}

/**
 * Providers that power client report generation (the "operating" providers) —
 * a BYOK key for any one of these is enough to operate RestoreAssist. GEMMA is
 * the platform's own inference and ELEVENLABS is voice, so those do not count.
 * GOOGLE here is Gemini (Generative Language API), not Google Drive OAuth.
 * META is Meta Model API (hosted Llama). This is the SINGLE SOURCE OF TRUTH:
 * the setup gate's `byokKeysCheck` and the onboarding presence check below
 * both consume it.
 */
/** The Voice add-on's connections: the client's own accounts, never an AI key. */
export const VOICE_SMS_PROVIDERS: AiProvider[] = ["ELEVENLABS", "TWILIO"];

export const OPERATING_PROVIDERS: AiProvider[] = [
  "ANTHROPIC",
  "OPENAI",
  "GOOGLE",
  "OPENROUTER",
  "META",
];

/**
 * Lightweight presence check: does the user's workspace have at least one
 * ACTIVE operating-provider connection (Anthropic, OpenAI, Gemini,
 * OpenRouter, or Meta)?
 *
 * This is the onboarding-grade signal — it mirrors the setup gate's
 * `byokKeysCheck` operating-provider filter but WITHOUT the live network probe,
 * so it's cheap enough to run on every `/api/onboarding/status` call. The new
 * onboarding "Add your AI key" card writes to this ProviderConnection store
 * (not the legacy Integration table), so onboarding must read it here to agree
 * with the setup gate instead of nagging for a key the user already added.
 *
 * Returns false when the user has no workspace or no ACTIVE operating key.
 */
export async function hasActiveOperatingProviderConnection(
  userId: string,
): Promise<boolean> {
  const workspace = await getWorkspaceForUser(userId);
  if (!workspace) return false;

  const count = await prisma.providerConnection.count({
    where: {
      workspaceId: workspace.id,
      status: "ACTIVE",
      provider: { in: OPERATING_PROVIDERS },
    },
  });

  return count > 0;
}

/** A stored operating key that failed validation (401 / KEY_INVALID). */
export interface FailedOperatingProviderConnection {
  provider: AiProvider;
  rejectedAt: Date;
  lastError: string | null;
}

/**
 * RA-7428: the most recently rejected operating-provider key, if any.
 *
 * Used when there is no ACTIVE operating key so the dashboard can say the
 * stored key was rejected (with when) instead of asking the user to "add a
 * key" they already have. Returns null when the user has no workspace or no
 * FAILED operating connection.
 */
export async function getFailedOperatingProviderConnection(
  userId: string,
): Promise<FailedOperatingProviderConnection | null> {
  const workspace = await getWorkspaceForUser(userId);
  if (!workspace) return null;

  const row = await prisma.providerConnection.findFirst({
    where: {
      workspaceId: workspace.id,
      status: CONNECTION_FAILED_STATUS,
      provider: { in: OPERATING_PROVIDERS },
    },
    select: {
      provider: true,
      lastValidatedAt: true,
      lastError: true,
      updatedAt: true,
    },
    orderBy: [{ lastValidatedAt: "desc" }, { updatedAt: "desc" }],
  });

  if (!row) return null;

  return {
    provider: row.provider as AiProvider,
    rejectedAt: row.lastValidatedAt ?? row.updatedAt,
    lastError: row.lastError ?? null,
  };
}

/**
 * Upsert a provider connection — encrypt the plaintext key and persist.
 * Creates the row if it doesn't exist; updates it if it does.
 * Sets status to ACTIVE on successful save.
 */
export async function upsertProviderConnection(
  input: UpsertProviderConnectionInput,
): Promise<ProviderConnectionSummary> {
  const { workspaceId, provider, plaintextApiKey, voiceId, model, accountSid, fromNumber, memberId } =
    input;

  if (!plaintextApiKey?.trim()) {
    throw new Error("API key must not be empty");
  }

  const encrypted = encryptCredentials({
    apiKey: plaintextApiKey.trim(),
    voiceId: voiceId?.trim() || undefined,
    model: model?.trim() || undefined,
    accountSid: accountSid?.trim() || undefined,
    fromNumber: fromNumber?.trim() || undefined,
  });

  const row = await prisma.providerConnection.upsert({
    where: { workspaceId_provider: { workspaceId, provider } },
    create: {
      workspaceId,
      provider,
      status: "ACTIVE",
      encryptedCredentials: encrypted,
      createdByMemberId: memberId ?? null,
    },
    update: {
      status: "ACTIVE",
      encryptedCredentials: encrypted,
      lastError: null,
      lastValidatedAt: null,
    },
  });

  return toSummary(row);
}

/**
 * Mark a provider connection FAILED after a genuine auth failure (401 /
 * KEY_INVALID) surfaced at dispatch time, so the settings UI and onboarding
 * gate reflect the dead key instead of silently returning an error every call.
 *
 * Only call this for authentication failures — never for a transient
 * rate-limit (429/529), which does not mean the key is invalid.
 */
export async function markProviderConnectionFailed(
  workspaceId: string,
  provider: AiProvider,
  errorMessage?: string,
): Promise<void> {
  await prisma.providerConnection.updateMany({
    where: { workspaceId, provider },
    data: {
      status: CONNECTION_FAILED_STATUS,
      lastError: errorMessage ?? "Authentication failed (401) at dispatch time",
      lastValidatedAt: new Date(),
    },
  });
}

/**
 * Mark a provider connection as disabled (without deleting it).
 */
export async function disableProviderConnection(
  workspaceId: string,
  provider: AiProvider,
): Promise<void> {
  // An explicit disable must suppress legacy/platform fallback even when
  // the workspace only had a legacy key or an untouched provisioned row.
  // Preserve existing encrypted credentials and the audit history on update.
  await prisma.providerConnection.upsert({
    where: { workspaceId_provider: { workspaceId, provider } },
    create: {
      workspaceId, provider, status: "DISABLED", encryptedCredentials: "",
      lastError: "Disabled by user.",
    },
    update: { status: "DISABLED", lastError: "Disabled by user." },
    select: { id: true },
  });
}

/**
 * Validate a provider API key by making a minimal test call.
 * Updates lastValidatedAt on success, lastError on failure.
 * Sets status to ACTIVE on success, ERROR on failure.
 */
export async function validateProviderKey(
  workspaceId: string,
  provider: AiProvider,
): Promise<ValidateProviderResult> {
  const start = Date.now();

  // One snapshot of the saved details, read once. A FAILED connection can be
  // checked again (that is what the button is for); a DISABLED one cannot.
  const row = await prisma.providerConnection.findUnique({
    where: { workspaceId_provider: { workspaceId, provider } },
    select: { status: true, encryptedCredentials: true },
  });
  let snapshot: CredentialPayload | null = null;
  if (row && row.status !== "DISABLED" && row.encryptedCredentials) {
    try {
      snapshot = decryptCredentials(row.encryptedCredentials);
    } catch {
      snapshot = null;
    }
  }
  const apiKey = snapshot?.apiKey?.trim() || null;
  if (!apiKey) {
    return {
      provider,
      valid: false,
      errorMessage: "No active API key configured for this provider",
      latencyMs: Date.now() - start,
    };
  }

  let valid = false;
  let errorMessage: string | undefined;
  try {
    // Twilio's check needs the Account SID saved beside the Auth Token.
    await testProviderKey(provider, apiKey, { accountSid: snapshot?.accountSid, fromNumber: snapshot?.fromNumber });
    valid = true;
  } catch (err) {
    // The provider could not be reached or was busy: that says nothing about
    // the details, so the saved status stays as it was.
    if (err instanceof InconclusiveCheckError) {
      return { provider, valid: false, errorMessage: err.message, latencyMs: Date.now() - start };
    }
    const raw =
      err instanceof Error ? err.message : "Validation failed — unknown error";
    errorMessage = redactSecret(raw, apiKey);
  }

  const latencyMs = Date.now() - start;

  // Persist the result only on the row that was checked: if the details were
  // replaced or disabled meanwhile, this stale result changes nothing. Matched
  // on the stored details (every save encrypts them afresh), not updatedAt,
  // which another check of the same details also moves.
  const { count } = await prisma.providerConnection.updateMany({
    where: { workspaceId, provider, encryptedCredentials: row?.encryptedCredentials, status: { not: "DISABLED" } },
    data: valid
      ? { status: "ACTIVE", lastValidatedAt: new Date(), lastError: null }
      : {
          status: CONNECTION_FAILED_STATUS,
          lastError: errorMessage ?? "Validation failed",
          lastValidatedAt: new Date(),
        },
  });

  if (count === 0) {
    return {
      provider,
      valid: false,
      errorMessage: "Your details changed while we were checking. Check the account again.",
      latencyMs,
    };
  }

  return { provider, valid, errorMessage, latencyMs };
}

// ─── Provider Test Calls ─────────────────────────────────────────────────────

/**
 * Minimal test call to verify a provider API key is valid.
 * Uses the cheapest/fastest available model for each provider.
 * Throws on auth failure or other errors.
 */
async function testProviderKey(
  provider: AiProvider,
  apiKey: string,
  extra: { accountSid?: string; fromNumber?: string } = {},
): Promise<void> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);

  try {
    switch (provider) {
      case "ANTHROPIC":
        await testAnthropicKey(apiKey, controller.signal);
        break;
      case "OPENAI":
        await testOpenAiKey(apiKey, controller.signal);
        break;
      case "GOOGLE":
        await testGoogleKey(apiKey, controller.signal);
        break;
      case "GEMMA":
        await testGemmaKey(controller.signal);
        break;
      case "OPENROUTER":
        await testOpenRouterKey(apiKey, controller.signal);
        break;
      case "META":
        await testMetaKey(apiKey, controller.signal);
        break;
      case "ELEVENLABS":
        await testElevenLabsKey(apiKey, controller.signal);
        break;
      case "TWILIO":
        await testTwilioCredentials(extra.accountSid, apiKey, controller.signal, extra.fromNumber);
        break;
      default:
        throw new Error(`Unknown provider: ${provider}`);
    }
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * ElevenLabs: search the account's voices (GET /v2/voices, one result). Reads
 * only; no characters are spent. A key limited so it cannot list voices fails
 * here with what to change, instead of connecting and then failing in use. A
 * pass does not show the key may generate speech.
 */
async function testElevenLabsKey(apiKey: string, signal: AbortSignal): Promise<void> {
  const res = await reachProvider("ElevenLabs", () =>
    fetch("https://api.elevenlabs.io/v2/voices?page_size=1", {
      method: "GET",
      headers: { "xi-api-key": apiKey },
      signal,
    }),
  );
  if (res.status === 401 || res.status === 403) {
    const body = await res.json().catch(() => null);
    const detail = body?.detail;
    if (detail?.status === "missing_permissions" || detail?.code === "missing_permissions" || detail === "missing_permissions") {
      throw new Error("This key can't list your voices. In ElevenLabs, set the key's Voices permission to Read, then click 'Check account' again.");
    }
    if (res.status === 403) throw new Error("ElevenLabs refused this key. Check it in your ElevenLabs account.");
  }
  if (!res.ok) throw new Error(`ElevenLabs key check failed (${res.status})`);
}

/**
 * A key check that could not decide: the provider was unreachable, timed out,
 * rate-limited us or had a server error. Not a verdict on the details.
 */
export class InconclusiveCheckError extends Error {}

async function reachProvider(name: string, call: () => Promise<Response>): Promise<Response> {
  const unsure = `Couldn't reach ${name} to check. Your saved details haven't changed; try again in a few minutes.`;
  let res: Response;
  try {
    res = await call();
  } catch {
    throw new InconclusiveCheckError(unsure);
  }
  if (res.status === 429 || res.status >= 500) throw new InconclusiveCheckError(unsure);
  return res;
}

/**
 * Twilio: fetch the account record (GET /2010-04-01/Accounts/{SID}.json) with
 * the SID and Auth Token. Reads only: no message is sent and nothing is billed.
 */
async function testTwilioCredentials(
  accountSid: string | undefined,
  authToken: string,
  signal: AbortSignal,
  fromNumber?: string,
): Promise<void> {
  if (!accountSid) throw new Error("Twilio Account SID is missing. Save it with the Auth Token.");
  const auth = { Authorization: `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString("base64")}` };
  const base = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}`;
  const res = await reachProvider("Twilio", () => fetch(`${base}.json`, { method: "GET", headers: auth, signal }));
  if (!res.ok) throw new Error(`Twilio account check failed (${res.status})`);
  const account = await res.json().catch(() => null);
  const status = account?.status;
  if (typeof status !== "string" || !status.trim()) {
    throw new InconclusiveCheckError(
      "Couldn't reach Twilio to check. Your saved details haven't changed; try again in a few minutes.",
    );
  }
  if (status !== "active") {
    throw new Error(`Your Twilio account isn't active (status: ${status}). Reactivate it in Twilio, then check again.`);
  }

  // The sending number must be one of this account's own numbers, able to
  // send texts. Reads only: nothing is sent.
  if (!fromNumber) throw new Error("Your Twilio number is missing. Save it with the Auth Token.");
  const owned = await reachProvider("Twilio", () =>
    fetch(`${base}/IncomingPhoneNumbers.json?PhoneNumber=${encodeURIComponent(fromNumber)}`, {
      method: "GET",
      headers: auth,
      signal,
    }),
  );
  if (!owned.ok) throw new Error(`Twilio number check failed (${owned.status})`);
  const body = (await owned.json().catch(() => null)) as
    | { incoming_phone_numbers?: Array<{ phone_number?: string; capabilities?: Record<string, unknown> }> }
    | null;
  // An unreadable reply proves nothing about the number.
  if (!body || !Array.isArray(body.incoming_phone_numbers)) {
    throw new InconclusiveCheckError(
      "Couldn't reach Twilio to check. Your saved details haven't changed; try again in a few minutes.",
    );
  }
  const numbers = (body?.incoming_phone_numbers ?? []).filter((n) => n.phone_number === fromNumber);
  if (numbers.length === 0) {
    throw new Error(`${fromNumber} isn't a number on this Twilio account. Check "Your Twilio number".`);
  }
  // Twilio has spelled this key both "sms" and "SMS".
  const canText = (caps: Record<string, unknown> | undefined) =>
    Object.entries(caps ?? {}).some(([name, on]) => name.toLowerCase() === "sms" && on === true);
  if (!numbers.some((n) => canText(n.capabilities))) {
    throw new Error(`${fromNumber} can't send text messages. Choose a Twilio number with SMS.`);
  }
}

async function testAnthropicKey(
  apiKey: string,
  signal: AbortSignal,
): Promise<void> {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: "claude-haiku-4-5-20251001",
      max_tokens: 1,
      messages: [{ role: "user", content: "hi" }],
    }),
    signal,
  });

  if (res.status === 401) throw new Error("Invalid Anthropic API key");
  if (res.status === 403)
    throw new Error("Anthropic API key lacks permissions");
  // 200 or any non-auth error = key is valid
  if (res.status >= 500) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `Anthropic API server error ${res.status}: ${body.slice(0, 100)}`,
    );
  }
}

async function testOpenAiKey(
  apiKey: string,
  signal: AbortSignal,
): Promise<void> {
  // Use models endpoint — cheaper than a completions call
  const res = await fetch("https://api.openai.com/v1/models", {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal,
  });

  if (res.status === 401) throw new Error("Invalid OpenAI API key");
  if (res.status === 403) throw new Error("OpenAI API key lacks permissions");
  if (res.status >= 500) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `OpenAI API server error ${res.status}: ${body.slice(0, 100)}`,
    );
  }
}

async function testOpenRouterKey(
  apiKey: string,
  signal: AbortSignal,
): Promise<void> {
  // OpenRouter's key-introspection endpoint returns the key's rate-limit /
  // credit info on success and 401 for an invalid key — cheaper than a
  // completion and does not consume credits.
  const res = await fetch("https://openrouter.ai/api/v1/auth/key", {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal,
  });

  if (res.status === 401) throw new Error("Invalid OpenRouter API key");
  if (res.status === 403)
    throw new Error("OpenRouter API key lacks permissions");
  if (res.status >= 500) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `OpenRouter API server error ${res.status}: ${body.slice(0, 100)}`,
    );
  }
}

async function testGoogleKey(
  apiKey: string,
  signal: AbortSignal,
): Promise<void> {
  // Key in the x-goog-api-key header, never the URL query string (HTTP tracing
  // and proxy logs capture full URLs).
  const url = `https://generativelanguage.googleapis.com/v1beta/models`;
  const res = await fetch(url, {
    headers: { "x-goog-api-key": apiKey },
    signal,
  });

  if (res.status === 400 || res.status === 401 || res.status === 403) {
    throw new Error("Invalid Google AI API key");
  }
  if (res.status >= 500) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `Google AI server error ${res.status}: ${body.slice(0, 100)}`,
    );
  }
}

/**
 * Probe a Meta Model API key without running a billed completion.
 * GET /models is the documented unbilled auth check. A 200 is only valid when
 * the catalog lists META_DEFAULT_CHAT_MODEL — listing models does not mean
 * that model is enabled for the team. Non-2xx responses fail validation.
 * Error text is status-only so a body that echoes the key never reaches
 * lastError, logs, or the client.
 */
async function testMetaKey(
  apiKey: string,
  signal: AbortSignal,
): Promise<void> {
  const res = await fetch(`${META_API_BASE_URL}/models`, {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal,
  });

  if (res.status === 401) throw new Error("Invalid Meta API key");
  if (res.status === 403) throw new Error("Meta API key lacks permissions");
  if (res.status >= 500) {
    throw new Error(`Meta API server error ${res.status}`);
  }
  if (res.status !== 200) {
    throw new Error(`Meta API validation failed with status ${res.status}`);
  }

  let catalog: unknown;
  try {
    catalog = await res.json();
  } catch {
    throw new Error("Meta API returned an unreadable models catalog");
  }

  if (!metaCatalogIncludesDefaultChatModel(catalog)) {
    throw new Error(
      `Meta API key cannot use the required chat model ${META_DEFAULT_CHAT_MODEL}`,
    );
  }
}

/** OpenAI-compatible `{ data: [{ id }] }` catalog used by Meta Model API. */
function metaCatalogIncludesDefaultChatModel(body: unknown): boolean {
  if (!body || typeof body !== "object") return false;
  const data = (body as { data?: unknown }).data;
  if (!Array.isArray(data)) return false;
  return data.some(
    (entry) =>
      typeof entry === "object" &&
      entry !== null &&
      (entry as { id?: unknown }).id === META_DEFAULT_CHAT_MODEL,
  );
}

/** Drop a customer secret from text that may be persisted or returned. */
function redactSecret(text: string, secret: string): string {
  if (!secret) return text;
  return text.split(secret).join("[redacted]");
}

async function testGemmaKey(signal: AbortSignal): Promise<void> {
  // Self-hosted Gemma — validate by hitting the health endpoint
  const endpoint = process.env.RESTOREASSIST_AI_ENDPOINT;
  if (!endpoint) {
    throw new Error(
      "RESTOREASSIST_AI_ENDPOINT not configured — cannot validate Gemma connection",
    );
  }
  const healthUrl = endpoint.replace(/\/v1\/?$/, "") + "/health";
  const res = await fetch(healthUrl, { signal }).catch(() => null);
  if (!res || !res.ok) {
    throw new Error("Gemma self-hosted endpoint is unreachable");
  }
}
