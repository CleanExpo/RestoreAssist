/**
 * Voice & SMS add-on — the shapes of a client's own Twilio and ElevenLabs
 * details, checked before anything is stored. Pure: no network, no database.
 *
 * The client brings their own accounts (A$11/month add-on, owner decision
 * 17/12/2026). RestoreAssist stores the details encrypted per workspace and
 * never uses a platform Twilio or ElevenLabs account for a client.
 */

/** Twilio Account SID: "AC" and 32 hexadecimal characters. */
const ACCOUNT_SID = /^AC[0-9a-fA-F]{32}$/;
/** A number in international form (E.164): "+61412345678", "+6421234567". */
const E164 = /^\+[1-9][0-9]{7,14}$/;
/** ElevenLabs Voice ID: letters and digits. */
const VOICE_ID = /^[A-Za-z0-9]{8,64}$/;

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

export interface TwilioDetails {
  accountSid: string;
  /** The client's own Twilio number messages and calls come from. */
  fromNumber: string;
}

/** Remove spaces, brackets and dashes; turn an Australian 04… mobile into +614…. */
export function toE164(raw: string): string {
  const compact = raw.replace(/[\s()-]/g, "");
  if (/^04[0-9]{8}$/.test(compact)) return `+61${compact.slice(1)}`;
  return compact;
}

export function parseTwilioDetails(body: { accountSid?: unknown; fromNumber?: unknown }): Parsed<TwilioDetails> {
  const sid = typeof body.accountSid === "string" ? body.accountSid.trim() : "";
  if (!ACCOUNT_SID.test(sid)) {
    return { ok: false, error: "Account SID must start with AC and be 34 characters (find it in the Twilio Console)" };
  }
  const from = typeof body.fromNumber === "string" ? toE164(body.fromNumber.trim()) : "";
  if (!E164.test(from)) {
    return { ok: false, error: "Twilio number must be in international form, for example +61412345678" };
  }
  return { ok: true, value: { accountSid: sid, fromNumber: from } };
}

/** Optional ElevenLabs Voice ID. Blank is allowed (the default voice is used). */
export function parseVoiceId(raw: unknown): Parsed<string | undefined> {
  if (raw === undefined || raw === null || (typeof raw === "string" && !raw.trim())) {
    return { ok: true, value: undefined };
  }
  if (typeof raw !== "string" || !VOICE_ID.test(raw.trim())) {
    return { ok: false, error: "Voice ID should be letters and numbers only (copy it from ElevenLabs → Voices)" };
  }
  return { ok: true, value: raw.trim() };
}
