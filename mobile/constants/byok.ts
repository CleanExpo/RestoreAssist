/**
 * BYOK (Bring Your Own Key) model allowlist.
 * Updated for Sprint H (RA-403): gemma-4-31b-it added as self-hosted tier.
 */
export const BYOK_ALLOWED_MODELS = [
  // Self-hosted tier — no API key needed (RestoreAssist AI Included)
  "gemma-4-31b-it",
  // BYOK providers — customer supplies their own API key
  "claude-opus-4-6",
  "claude-sonnet-4-6",
  "claude-sonnet-5",
  "claude-opus-4-8",
  // Claude 5.5 family (IDs/prices verified against platform.claude.com docs, 16/12/2026)
  "claude-fable-5-2",
  "claude-opus-5-5",
  "claude-sonnet-5-5",
  "claude-haiku-5-5",
  "gemini-3.1-pro-preview",
  "gemini-3.8-flash",
  "gpt-5.4",
  "gpt-5.4-mini",
] as const;

export type AllowedModel = (typeof BYOK_ALLOWED_MODELS)[number];
