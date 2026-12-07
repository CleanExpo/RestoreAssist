/**
 * RA-8959. Validate the public /api/health/reference-data answer. Production
 * once had zero active authority form templates and nothing noticed; this
 * makes the production smoke run fail when that happens again.
 *
 * Throws on anything other than a 200 JSON "ok" answer that carries a whole
 * number of active templates of at least one. A missing, non-numeric or zero
 * count fails: absence of evidence is never read as a pass.
 */
export function assertReferenceDataHealthPayload(payload, httpStatus) {
  if (!payload || typeof payload !== "object") {
    throw new Error(
      `reference-data health response is not a JSON object (HTTP ${httpStatus})`,
    );
  }
  const count = payload.counts?.activeAuthorityFormTemplates;
  if (count === 0) {
    throw new Error(
      "production has zero active authority form templates: customers cannot create an authority form (RA-8959)",
    );
  }
  if (httpStatus !== 200 || payload.status !== "ok") {
    throw new Error(
      `reference-data health is not ok: HTTP ${httpStatus}, status ${JSON.stringify(payload.status)}`,
    );
  }
  if (!Number.isSafeInteger(count) || count < 1) {
    throw new Error(
      `reference-data health did not prove any active authority form templates: ${JSON.stringify(count)}`,
    );
  }
  return true;
}
