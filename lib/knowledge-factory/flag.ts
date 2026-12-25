/**
 * Knowledge Factory switch. DARK BY DEFAULT: the evaluate endpoint returns 404
 * unless KNOWLEDGE_FACTORY_ENABLED is exactly 1 / true / on. Server-side only
 * (no NEXT_PUBLIC_), so turning it on never changes a customer screen.
 */
import { readEnv } from "@/lib/env";

export function isKnowledgeFactoryEnabled(
  raw: string | undefined = readEnv("KNOWLEDGE_FACTORY_ENABLED"),
): boolean {
  if (!raw) return false;
  const v = raw.trim().toLowerCase();
  return v === "1" || v === "true" || v === "on";
}
