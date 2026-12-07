import { FRESH } from "./classify-deployment-freshness.mjs";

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

/**
 * Decide what one production probe of /api/health/reference-data means.
 *
 * A 404 means the deployed build has no such route: it predates RA-8959. The
 * fifteen-minute watch runs against stale builds on purpose (--allow-stale),
 * and every deploy has a window where main is ahead of production, so a 404
 * there is "not deployed yet", reported as a warning, never an outage. Only
 * when production is proven to be this revision (FRESH) is a 404 a failure.
 * Every other answer goes through assertReferenceDataHealthPayload, so zero
 * active templates, a failed read or a malformed answer always fail.
 *
 * Returns { outcome: "pass" | "not-deployed", message }; throws on failure.
 */
export function judgeReferenceDataProbe({ httpStatus, payload, freshness }) {
  if (httpStatus === 404 && freshness !== FRESH) {
    return {
      outcome: "not-deployed",
      message:
        "the deployed build has no /api/health/reference-data route yet " +
        `(freshness: ${freshness ?? "not checked"}); active authority form ` +
        "templates were not checked on this run",
    };
  }
  assertReferenceDataHealthPayload(payload, httpStatus);
  return {
    outcome: "pass",
    message: `${payload.counts.activeAuthorityFormTemplates} active authority form templates`,
  };
}
