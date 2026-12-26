/**
 * Address to layout (17/12/2026): look up the building outline for a job.
 *
 * GET  — the stored outline for this job (or null).
 * POST — look it up now. Body (optional): { latitude, longitude } from the
 *        technician's device when on site. Free by default (OpenStreetMap);
 *        Geoscape or LINZ only with the business's own saved key.
 *
 * The outline is a labelled starting point ("…, not surveyed"), never a survey.
 */

import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import {
  assertInspectionAssignedWrite,
  writeWithinInspectionScope,
  assertInspectionReadable,
} from "@/lib/auth/assert-tenancy";
import { apiError, fromException } from "@/lib/api-errors";
import { prisma } from "@/lib/prisma";
import { applyRateLimit } from "@/lib/rate-limiter";
import { getPropertyDataKey } from "@/lib/property/outline/connections";
import { lookupBuildingOutline } from "@/lib/property/outline/lookup";

export const dynamic = "force-dynamic";

const OUTLINE_SELECT = {
  source: true,
  attribution: true,
  licence: true,
  label: true,
  outlineMetres: true,
  footprintAreaM2: true,
  estimatedFloors: true,
  roofHeightM: true,
  eaveHeightM: true,
  roofShape: true,
  geocodedBy: true,
  retrievedAt: true,
} as const;

const FAILURE_MESSAGES = {
  no_location:
    "We couldn't place that address on the map. On site, tap \"Use my location\" instead, or scan the rooms with your phone.",
  no_building:
    "No building outline is mapped at that spot yet. Scan the rooms with your phone, or ask the homeowner for a plan.",
  geocoder_off:
    "Address lookup is switched off on this server. On site, tap \"Use my location\" instead.",
} as const;

type Params = { params: Promise<{ id: string }> };

export async function GET(request: NextRequest, { params }: Params) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, { code: "UNAUTHORIZED", message: "Unauthorized", status: 401 });
    }
    const { id } = await params;
    const tenancy = await assertInspectionReadable(session, id);
    if (!tenancy.ok) {
      return apiError(request, {
        code: tenancy.status === 404 ? "NOT_FOUND" : "FORBIDDEN",
        message: tenancy.reason ?? "Inspection not found",
        status: tenancy.status,
      });
    }
    const outline = await prisma.inspectionPropertyOutline.findUnique({
      where: { inspectionId: tenancy.data.id },
      select: OUTLINE_SELECT,
    });
    return NextResponse.json({ data: outline ?? null });
  } catch (error) {
    return fromException(request, error, { stage: "property-outline:get" });
  }
}

export async function POST(request: NextRequest, { params }: Params) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, { code: "UNAUTHORIZED", message: "Unauthorized", status: 401 });
    }
    const userId = session.user.id;
    const { id } = await params;
    const tenancy = await assertInspectionAssignedWrite(session, id);
    if (!tenancy.ok) {
      return apiError(request, {
        code: tenancy.status === 404 ? "NOT_FOUND" : "FORBIDDEN",
        message: tenancy.reason ?? "Inspection not found",
        status: tenancy.status,
      });
    }

    const perUser = await applyRateLimit(request, {
      prefix: "property-outline",
      key: userId,
      windowMs: 60_000,
      maxRequests: 6,
    });
    if (perUser) return perUser;
    // Nominatim's policy is one request a second for the whole app.
    const appWide = await applyRateLimit(request, {
      prefix: "property-outline-geocoder",
      key: "app",
      windowMs: 1_000,
      maxRequests: 1,
    });
    if (appWide) return appWide;

    const inspection = await prisma.inspection.findFirst({
      where: tenancy.data.inspectionManyWhere,
      select: {
        id: true,
        workspaceId: true,
        propertyAddress: true,
        propertyPostcode: true,
        propertyCountry: true,
      },
    });
    if (!inspection) {
      return apiError(request, { code: "NOT_FOUND", message: "Inspection not found", status: 404 });
    }

    let body: { latitude?: unknown; longitude?: unknown } = {};
    try {
      body = (await request.json()) ?? {};
    } catch {
      body = {};
    }

    const country = inspection.propertyCountry === "NZ" ? "NZ" : "AU";
    const workspaceId = inspection.workspaceId;
    const [geoscapeKey, linzKey] = workspaceId
      ? await Promise.all([
          country === "AU" ? getPropertyDataKey(workspaceId, "GEOSCAPE") : null,
          country === "NZ" ? getPropertyDataKey(workspaceId, "LINZ") : null,
        ])
      : [null, null];

    const result = await lookupBuildingOutline({
      address: [inspection.propertyAddress, inspection.propertyPostcode]
        .filter(Boolean)
        .join(" "),
      country,
      deviceLatitude: body.latitude,
      deviceLongitude: body.longitude,
      geoscapeKey,
      linzKey,
    });
    if (!result.ok) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: FAILURE_MESSAGES[result.reason],
        status: 404,
      });
    }

    const now = new Date();
    const data = {
      source: result.outline.source,
      sourceFeatureId: result.outline.sourceFeatureId,
      attribution: result.outline.attribution,
      licence: result.outline.licence,
      label: result.label,
      outlineLonLat: result.outline.ring,
      outlineMetres: result.outlineMetres as unknown as object,
      footprintAreaM2: result.footprintAreaM2,
      estimatedFloors: result.outline.estimatedFloors,
      roofHeightM: result.outline.roofHeightM,
      eaveHeightM: result.outline.eaveHeightM,
      roofShape: result.outline.roofShape,
      queryLatitude: result.query.latitude,
      queryLongitude: result.query.longitude,
      geocodedBy: result.geocodedBy,
      retrievedAt: now,
      lookedUpByUserId: userId,
    };
    const saved = await writeWithinInspectionScope(
      tenancy.data.inspectionManyWhere,
      { updatedAt: now },
      (tx) =>
        tx.inspectionPropertyOutline.upsert({
          where: { inspectionId: inspection.id },
          create: { inspectionId: inspection.id, ...data },
          update: data,
          select: OUTLINE_SELECT,
        }),
    );
    if (!saved) {
      return apiError(request, { code: "NOT_FOUND", message: "Inspection not found", status: 404 });
    }
    return NextResponse.json({ data: saved }, { status: 201 });
  } catch (error) {
    return fromException(request, error, { stage: "property-outline:lookup" });
  }
}
