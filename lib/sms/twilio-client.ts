/**
 * Voice & SMS add-on — send a text message through the CLIENT's own Twilio
 * account. Technicians use this to send "On my way" texts to the job's client.
 *
 * Rules that any caller inherits:
 *   - only for a workspace with the Voice & SMS add-on active
 *     (FeatureEntitlement VOICE, A$11/month) AND its own Twilio connected;
 *   - only while the business's own plan is current (RULES 8): the add-on is
 *     billed separately and can outlive it;
 *   - never a platform Twilio account (there isn't one);
 *   - the Auth Token never appears in an error or log.
 */
import { requireAddon, requireAddonForResource, type AddonGateResult } from "@/lib/entitlements/require-addon";
import { hasActiveSubscription, isEffectivePlanCurrent } from "@/lib/billing/subscription-gate";
import { getEffectiveSubscriptionForResource } from "@/lib/organization-credits";
import { getProviderCredentials } from "@/lib/workspace/provider-connections";
import { toE164 } from "./twilio-credentials";

const TWILIO_API = "https://api.twilio.com/2010-04-01";
/** Twilio's limit for one message body. */
export const SMS_MAX_LENGTH = 1600;
const E164 = /^\+[1-9][0-9]{7,14}$/;

export interface WorkspaceTwilio {
  workspaceId: string;
  accountSid: string;
  authToken: string;
  fromNumber: string;
}

export type WorkspaceTwilioResult =
  | { ok: true; twilio: WorkspaceTwilio }
  | { ok: false; reason: "PLAN_INACTIVE" | "ADDON_INACTIVE" | "NOT_CONNECTED"; message: string };

const PLAN_INACTIVE = {
  ok: false,
  reason: "PLAN_INACTIVE",
  message: "Text messages need a current RestoreAssist plan.",
} as const;

/**
 * The workspace's own Twilio details, only when the add-on is active and the
 * account is active and checked. Otherwise a plain reason.
 */
export async function resolveWorkspaceTwilio(userId: string): Promise<WorkspaceTwilioResult> {
  if (!(await hasActiveSubscription(userId))) return PLAN_INACTIVE;
  return twilioForGate(await requireAddon(userId, "VOICE"));
}

/**
 * The Twilio account of the business a JOB belongs to (RA-7893: its creator
 * and creation date decide the business, never who is signed in). Use this
 * for any text about a job, so the job's own business is the one billed.
 */
export async function resolveJobTwilio(job: { userId: string; createdAt: Date }): Promise<WorkspaceTwilioResult> {
  if (!isEffectivePlanCurrent(await getEffectiveSubscriptionForResource(job.userId, job.createdAt))) {
    return PLAN_INACTIVE;
  }
  return twilioForGate(await requireAddonForResource(job.userId, job.createdAt, "VOICE"));
}

async function twilioForGate(gate: AddonGateResult): Promise<WorkspaceTwilioResult> {
  if (!gate.allowed) {
    return {
      ok: false,
      reason: "ADDON_INACTIVE",
      message: "Text messages need the Voice add-on. Turn it on from the Add-ons page.",
    };
  }
  const creds = await getProviderCredentials(gate.workspaceId, "TWILIO");
  // getProviderCredentials already requires ACTIVE, even for newly saved details.
  if (!creds?.lastValidatedAt || !creds.accountSid || !creds.fromNumber) {
    return {
      ok: false,
      reason: "NOT_CONNECTED",
      message: "Connect your Twilio account in Settings → AI Providers and click 'Check account' before texts can be sent.",
    };
  }
  return {
    ok: true,
    twilio: {
      workspaceId: gate.workspaceId,
      accountSid: creds.accountSid,
      authToken: creds.apiKey,
      fromNumber: creds.fromNumber,
    },
  };
}

export class TwilioSendError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    /** Twilio's error code, e.g. 21211 (invalid "To" number). */
    readonly code: number | null,
  ) {
    super(message);
    this.name = "TwilioSendError";
  }
}

/**
 * Send one SMS for this user's workspace, from its own Twilio number. The only
 * way to send: the Voice add-on and the connected account are checked first,
 * every time. Returns Twilio's message id, or why nothing was sent.
 */
export async function sendWorkspaceSms(
  userId: string,
  msg: { to: string; body: string },
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; sid: string; status: string } | Extract<WorkspaceTwilioResult, { ok: false }>> {
  const resolved = await resolveWorkspaceTwilio(userId);
  if (!resolved.ok) return resolved;
  const sent = await sendTwilioSms(resolved.twilio, msg, fetchImpl);
  return { ok: true, ...sent };
}

/**
 * Send with Twilio details already resolved through resolveJobTwilio or
 * resolveWorkspaceTwilio (the only ways to get a WorkspaceTwilio), so the
 * add-on gate has run.
 */
export async function sendResolvedSms(
  twilio: WorkspaceTwilio,
  msg: { to: string; body: string },
  fetchImpl: typeof fetch = fetch,
): Promise<{ sid: string; status: string }> {
  return sendTwilioSms(twilio, msg, fetchImpl);
}

/**
 * True when Twilio definitely did not take the message: refused before
 * sending (bad number, empty) or answered with an error status. Anything
 * else (a timeout, a lost or unreadable reply) is uncertain: the message may
 * have gone, so it must not be retried automatically.
 */
export function isDefinitiveSmsFailure(err: unknown): boolean {
  // A 4xx is Twilio refusing; a 5xx may come from a gateway after Twilio
  // took the message, so it is uncertain.
  return err instanceof TwilioSendError && (err.status === null || (err.status >= 400 && err.status < 500));
}

/** The transport. Not exported: callers go through the gated functions above. */
async function sendTwilioSms(
  twilio: Pick<WorkspaceTwilio, "accountSid" | "authToken" | "fromNumber">,
  msg: { to: string; body: string },
  fetchImpl: typeof fetch = fetch,
): Promise<{ sid: string; status: string }> {
  const to = toE164(msg.to.trim());
  if (!E164.test(to)) throw new TwilioSendError("The mobile number is not valid", null, null);
  const body = msg.body.trim();
  if (!body) throw new TwilioSendError("The message is empty", null, null);
  if (body.length > SMS_MAX_LENGTH) {
    throw new TwilioSendError(`The message is longer than ${SMS_MAX_LENGTH} characters`, null, null);
  }

  const res = await fetchImpl(`${TWILIO_API}/Accounts/${encodeURIComponent(twilio.accountSid)}/Messages.json`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${twilio.accountSid}:${twilio.authToken}`).toString("base64")}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ To: to, From: twilio.fromNumber, Body: body }).toString(),
    signal: AbortSignal.timeout(15_000),
  });
  const json = (await res.json().catch(() => null)) as
    | { sid?: string; status?: string; code?: number; message?: string }
    | null;
  if (!res.ok || !json?.sid) {
    // Twilio's own message is safe to show (it never echoes the token).
    throw new TwilioSendError(
      `Twilio refused the message${json?.message ? `: ${json.message}` : ""} (${res.status})`,
      res.status,
      typeof json?.code === "number" ? json.code : null,
    );
  }
  return { sid: json.sid, status: json.status ?? "queued" };
}
