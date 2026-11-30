import { finalizeMargotPublicReply } from "@/lib/margot/margot-system-extensions";

const DASHBOARD_PATH = /\/dashboard\/[a-z0-9/_-]+/gi;

/**
 * Customer-safe concierge reply: no meta leaks, no contractor paths invented by the model.
 */
export function finalizeConciergeReply(raw: string): string | null {
  const text = finalizeMargotPublicReply(raw);
  if (!text) return null;

  if (/\bAPPROVED HELP CORPUS\b/i.test(text)) {
    return null;
  }

  return text.replace(DASHBOARD_PATH, "/portal/help");
}