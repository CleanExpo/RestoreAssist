/**
 * Plain words for a job or report status on the home page, never the stored
 * code: "In billing", not IN_BILLING. Invoice words belong to
 * lib/invoice-status.ts.
 */
export function statusWords(status: string | null | undefined): string {
  const words = (status ?? "").trim().replace(/_/g, " ").toLowerCase();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "Not set";
}
