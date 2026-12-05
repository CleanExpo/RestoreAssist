import { readEnv } from "@/lib/env";

export function isContractorConciergeServerEnabled(): boolean {
  return readEnv("CONTRACTOR_CONCIERGE_ENABLED") === "true";
}

export function isContractorConciergeUiEnabled(): boolean {
  return readEnv("NEXT_PUBLIC_CONTRACTOR_CONCIERGE_ENABLED") === "true";
}