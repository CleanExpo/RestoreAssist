/**
 * Integration Development Mode
 *
 * Enables mock OAuth flows and bypasses subscription checks for local testing.
 * NEVER enable in production.
 */

import {
  isProductionRuntime,
  servesProductionHost,
} from "@/lib/deployment-environment";

// RA-6940 production boot guard — a single env-var misconfig must not be
// enough to swap real OAuth for mock flows in production. Mirrors the
// lib/credential-vault.ts prod guard: fail loudly at module init rather
// than silently honouring the flag. D-03: production is any NODE_ENV or
// VERCEL_ENV "production" runtime, or a deployment serving restoreassist.app;
// it used to be VERCEL_ENV alone, which DigitalOcean never sets.
if (
  process.env.INTEGRATION_DEV_MODE === "true" &&
  (isProductionRuntime() || servesProductionHost())
) {
  throw new Error(
    "INTEGRATION_DEV_MODE must not be enabled in production; refusing to start with mock OAuth flows.",
  );
}

export function isIntegrationDevMode(): boolean {
  return process.env.INTEGRATION_DEV_MODE === "true";
}

export const MOCK_CREDENTIALS = {
  XERO: {
    clientId: "mock-xero-client",
    clientSecret: "mock-xero-secret",
  },
  QUICKBOOKS: {
    clientId: "mock-qb-client",
    clientSecret: "mock-qb-secret",
  },
  MYOB: {
    clientId: "mock-myob-client",
    clientSecret: "mock-myob-secret",
  },
  SERVICEM8: {
    clientId: "mock-sm8-client",
    clientSecret: "mock-sm8-secret",
  },
  ASCORA: {
    apiKey: "mock-ascora-key",
    apiSecret: "mock-ascora-secret",
  },
  ZOHO: {
    clientId: "mock-zoho-client",
    clientSecret: "mock-zoho-secret",
  },
} as const;

export type MockProvider = keyof typeof MOCK_CREDENTIALS;
