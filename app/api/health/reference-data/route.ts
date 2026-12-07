/**
 * GET /api/health/reference-data — reference rows the product cannot work without.
 *
 * RA-8959. On 07/12/2026 production had zero active authority form templates.
 * Templates are one global list, so every business saw an empty "Create
 * Authority Form" dialog and could not create an authority form. Nothing
 * noticed: /api/health only proves the database answers, and the migration
 * probe only proves the schema history is clean. An empty table passes both.
 *
 * This probe counts the rows the authority form dialog would list, using the
 * same filter as GET /api/authority-forms/templates, and answers 503 when the
 * count is zero. scripts/run-smoke.mjs calls it on every production smoke run.
 *
 * No auth, like /api/health/migrations, so the smoke run and external monitors
 * can probe without credentials. It returns only a count of global reference
 * rows: no business data, names or identifiers.
 */

import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { applyRateLimit } from "@/lib/rate-limiter";

const NO_STORE = { "Cache-Control": "no-store, must-revalidate" };

export async function GET(request: NextRequest) {
  const rateLimited = await applyRateLimit(request, {
    maxRequests: 60,
    windowMs: 60_000,
    prefix: "health-reference-data",
    // Same reason as /api/health/migrations: a health probe must not write
    // RateLimitHit rows before it can answer.
    memoryOnly: true,
  });
  if (rateLimited) {
    rateLimited.headers.set("Cache-Control", "no-store, must-revalidate");
    return rateLimited;
  }

  let activeAuthorityFormTemplates: number;
  try {
    // Keep this filter identical to GET /api/authority-forms/templates: the
    // probe must count exactly what the customer's dialog lists.
    activeAuthorityFormTemplates = await prisma.authorityFormTemplate.count({
      where: { isActive: true },
    });
  } catch (err) {
    // A failed read is not "zero rows": report it as unknown, never as ok.
    console.error("[health.reference-data] count failed", err);
    return NextResponse.json(
      {
        status: "unknown",
        error: "Could not read reference data",
      },
      { status: 503, headers: NO_STORE },
    );
  }

  const missing: string[] = [];
  if (activeAuthorityFormTemplates < 1) {
    missing.push("activeAuthorityFormTemplates");
    console.error(
      "[health.reference-data] no active authority form templates; customers cannot create authority forms",
    );
  }

  const ok = missing.length === 0;
  return NextResponse.json(
    {
      status: ok ? "ok" : "missing",
      counts: { activeAuthorityFormTemplates },
      missing,
    },
    { status: ok ? 200 : 503, headers: NO_STORE },
  );
}
