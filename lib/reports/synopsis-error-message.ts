import { apiErrorMessage } from "@/lib/api-error-message";

/** RA-8908: what to tell the person when a report synopsis is refused. */
export function synopsisErrorMessage(payload: unknown): string {
  const error =
    payload && typeof payload === "object"
      ? (payload as { error?: unknown }).error
      : undefined;
  // The synopsis route answers a missing key with this bare code (RA-6941).
  if (error === "KEY_MISSING") {
    return "Add your own Anthropic API key in Workspace Settings -> AI Providers to generate AI summaries.";
  }
  return apiErrorMessage(payload) ?? "Could not generate the synopsis";
}
