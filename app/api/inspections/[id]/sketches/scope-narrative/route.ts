import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { assertInspectionTenancy } from "@/lib/auth/assert-tenancy";
import { apiError, fromException } from "@/lib/api-errors";
import { buildScopeExport } from "@/lib/export/scope-contract";
import {
  PLAN_INPUT_SELECT,
  planInputsFromRow,
  type PlanInputRow,
} from "@/lib/restoration/fetch-plan-inputs";
import { standardsWordingCountry } from "@/lib/documents/job-jurisdiction";
import { buildScopeNarrative } from "@/lib/export/scope-narrative";
import { serverAuthoritativeFloors } from "@/lib/sketch/measured-sketch-data";
import {
  AI_RAISED_ACM_PHOTOS_SELECT,
  jobHasAiRaisedAcm,
} from "@/lib/anz/photo-ai-whs";
import type { DamageCause } from "@/lib/nz/nhcover";

// POST /api/inspections/[id]/sketches/scope-narrative
// Renders the plain-English S500 scope-of-works document (Markdown) from the same
// versioned contract the PDF and structured export use — one source, no drift.
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Sign in required",
        status: 401,
      });
    }

    const { id } = await params;

    const tenancy = await assertInspectionTenancy(session, id);
    if (!tenancy.ok) {
      return apiError(request, {
        code: tenancy.status === 404 ? "NOT_FOUND" : "FORBIDDEN",
        message: tenancy.reason ?? "Forbidden",
        status: tenancy.status,
      });
    }

    const body = await request.json();
    if (!Array.isArray(body.floors)) {
      return apiError(request, {
        code: "VALIDATION",
        message: "floors[] is required",
        status: 422,
      });
    }

    const inspection = await prisma.inspection.findUnique({
      where: { id },
      // RA-7005: the mould signals and the power assessment come from the same
      // row and the same shared select the report uses, so the scope's drying
      // plan cannot contradict the report's for one job.
      // RA-7640: photo-AI asbestos latch, so a flagged room stays flagged.
      select: {
        propertyAddress: true,
        propertyCountry: true,
        user: { select: { organization: { select: { country: true } } } },
        ...PLAN_INPUT_SELECT,
        ...AI_RAISED_ACM_PHOTOS_SELECT,
      },
    });
    const planInputs = planInputsFromRow(inspection as PlanInputRow | null);
    // ra-query-ok: Material is a seed-only reference catalogue (no tenant write path).
    const materials = await (prisma as any).material.findMany({
      select: { slug: true, name: true, isPotentialAcm: true },
    });
    const sketchRows = await (prisma as any).claimSketch.findMany({
      where: { inspectionId: id },
      select: {
        floorLabel: true,
        sketchData: true,
        moisturePoints: true,
        country: true,
      },
      take: 100,
    });
    const moisturePins = sketchRows.flatMap((s: { moisturePoints: unknown }) =>
      Array.isArray(s.moisturePoints) ? s.moisturePoints : [],
    ) as Array<{ wme: number; material: string; note?: string }>;
    const country: "AU" | "NZ" = sketchRows.some(
      (s: { country?: string }) => s.country === "NZ",
    )
      ? "NZ"
      : "AU";

    const scope = buildScopeExport({
      ...planInputs,
      // RA-6761: server-authoritative, measured-only geometry for scope.
      floors: serverAuthoritativeFloors(body.floors, sketchRows),
      materials,
      propertyAddress:
        body.propertyAddress ?? inspection?.propertyAddress ?? "",
      reportNumber: body.reportNumber ?? id.slice(-8).toUpperCase(),
      moisturePins,
      country,
      nhCause: body.nhCause as DamageCause | undefined,
      estimatedRepairNzd: body.estimatedRepairNzd,
      aiRaisedAcm: jobHasAiRaisedAcm(inspection?.photos ?? []),
    });

    const markdown = buildScopeNarrative(
      scope,
      standardsWordingCountry(
        country,
        inspection?.propertyCountry,
        inspection?.user?.organization?.country,
      ),
    );

    return new NextResponse(markdown, {
      headers: {
        "Content-Type": "text/markdown; charset=utf-8",
        "Content-Disposition": `attachment; filename="scope-of-works-${id.slice(-8)}.md"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    return fromException(request, error, { stage: "scope-narrative" });
  }
}
