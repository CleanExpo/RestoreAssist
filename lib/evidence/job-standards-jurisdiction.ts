import { resolveJobJurisdiction } from "@/lib/documents/job-jurisdiction";
import type { StandardsJurisdiction } from "@/lib/nir-standards-mapping";

/**
 * Which edition of a standard a job's recorded property country calls for.
 * Null when no country is recorded: the citation then names no edition.
 */
export function standardsJurisdictionFor(
  propertyCountry: string | null | undefined,
): StandardsJurisdiction | null {
  const { jurisdiction } = resolveJobJurisdiction({
    inspectionPropertyCountry: propertyCountry ?? null,
  });
  if (jurisdiction === null) return null;
  return jurisdiction === "NZ" ? "NZ" : "AU";
}
