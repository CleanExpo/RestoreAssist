import { readEnv } from "@/lib/env";

export function isClientConciergeServerEnabled(): boolean {
  return readEnv("CLIENT_CONCIERGE_ENABLED") === "true";
}

export function isClientConciergeUiEnabled(): boolean {
  return readEnv("NEXT_PUBLIC_CLIENT_CONCIERGE_ENABLED") === "true";
}