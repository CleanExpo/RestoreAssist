import { finalizeMargotPublicReply } from "@/lib/margot/margot-system-extensions";

/**
 * Contractor pilot concierge reply hygiene.
 */
export function finalizeContractorConciergeReply(raw: string): string | null {
  const text = finalizeMargotPublicReply(raw);
  if (!text) return null;

  if (/\bAPPROVED PILOT CORPUS\b/i.test(text)) {
    return null;
  }

  return text;
}