import { NextRequest, NextResponse } from "next/server";
import { createHash } from "node:crypto";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import {
  assertInspectionAssignedWrite,
  assertInspectionReadable,
  writeWithinInspectionScope,
} from "@/lib/auth/assert-tenancy";
import { apiError, fromException } from "@/lib/api-errors";
import { decomposeElements } from "@/lib/sketch/decompose-elements";
import { isDataLessRoomPolygon } from "@/lib/sketch/pending-sketch-load";
import { pinsToMoistureReadingInputs } from "@/lib/sketch/moisture-readings-sync";
import {
  extractRoomGraphNodes,
  partitionStaleRooms,
  NO_ROOM_DEPENDENTS,
  applyRoomProvenanceToSketchData,
} from "@/lib/sketch/sync-room-graph";
import {
  confirmEmptyRooms,
  RoomLockError,
} from "@/lib/sketch/reconcile-stale-rooms";
import { SKETCH_ROOM_DEPENDENT_COUNT_SELECT } from "@/lib/sketch/room-dependents";
import { signStoredMediaUrl } from "@/lib/storage/sign-stored-url";
import { loadMediaOwner } from "@/lib/storage/media-owner";
import { isSupabaseServerConfigured } from "@/lib/supabase-server";
import {
  enforceUnverifiedUnderlayProvenance,
  evaluateUnderlayVerification,
} from "@/lib/sketch/underlay-verification";
import { stableStringify } from "@/lib/sketch/roomplan-custody-queue";
import {
  resolveSketchRoomConfirmAttribution,
  resolveSketchRoomProvenance,
  parseConfirmedFabricObjectIds,
  parseRoomMeasurementInputs,
} from "@/lib/sketch/ai-suggested-confirm";
import { AI_SUGGESTED_PROVENANCE } from "@/lib/sketch/measured-provenance";
import {
  reconcileRoomMeasurementEvidence,
  roomRevisionsFromSketchData,
  type RoomMeasurementResult,
} from "@/lib/sketch/room-measurement-evidence";
import {
  readAiSuggestedRoomIds,
  readRoomMeasurementEvidence,
  withAiSuggestedRoomIds,
  withRoomMeasurementEvidence,
} from "@/lib/sketch/sketch-field-status";
import {
  FLOOR_REVISION_HEADER,
  floorRevisionMatches,
  parseFloorRevision,
} from "@/lib/sketch/floor-revision";
import { floorRevisionOf } from "@/lib/sketch/floor-revision-server";
import { jsonIfDemoInspection } from "@/lib/inspections/demo-inspection-json";
import { isDemoInspectionId } from "@/lib/inspections/demo-inspection";
import {
  demoSketchRevision,
  upsertDemoSketch,
} from "@/lib/inspections/demo-sketch-store";

// GET /api/inspections/[id]/sketches — list all sketches for an inspection
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    const { id } = await params;

    const demo = jsonIfDemoInspection(id, "sketches", session.user.id);
    if (demo) return demo;

    // RA-1711 batch 4 — adopt shared tenancy helper.
    // RA-7755: read-only, so the organisation read reach applies (a colleague's
    // job is visible to every member of the business).
    const tenancy = await assertInspectionReadable(session, id);
    if (!tenancy.ok) {
      return apiError(request, {
        code: tenancy.status === 404 ? "NOT_FOUND" : "FORBIDDEN",
        message: tenancy.reason ?? "Forbidden",
        status: tenancy.status,
      });
    }

    const sketches = await (prisma as any).claimSketch.findMany({
      where: { inspectionId: id },
      include: {
        annotations: {
          orderBy: { createdAt: "asc" },
          select: {
            id: true,
            sketchId: true,
            type: true,
            data: true,
            createdAt: true,
            updatedAt: true,
          },
        },
        rooms: {
          where: { detachedAt: null },
          orderBy: [{ floorNumber: "asc" }, { name: "asc" }],
          select: {
            id: true,
            name: true,
            floorNumber: true,
            heightM: true,
          },
          take: 500,
        },
      },
      orderBy: [{ floorNumber: "asc" }, { createdAt: "asc" }],
      take: 50,
    });

    // RA-8929: a stored underlay or render address is signed only when the
    // object belongs to this job, whoever saved the address.
    const owner = await loadMediaOwner(id);
    const signedSketches = await Promise.all(
      sketches.map(async (sketch: Record<string, unknown>) => ({
        ...sketch,
        // RA-8056: the editor sends this back with each save of the floor.
        revision: floorRevisionOf(sketch.sketchData),
        backgroundImageUrl:
          typeof sketch.backgroundImageUrl === "string"
            ? await signStoredMediaUrl(sketch.backgroundImageUrl, owner)
            : sketch.backgroundImageUrl,
        renderedPngUrl:
          typeof sketch.renderedPngUrl === "string"
            ? await signStoredMediaUrl(sketch.renderedPngUrl, owner)
            : sketch.renderedPngUrl,
      })),
    );
    return NextResponse.json({ sketches: signedSketches });
  } catch (error) {
    return fromException(request, error, { stage: "sketches:list" });
  }
}

// POST /api/inspections/[id]/sketches — create or upsert a sketch
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    const { id } = await params;

    const body = await request.json();

    // RA-1711 batch 4 — adopt shared tenancy helper.
    // D-028 — the assigned technician saves the sketch too, but deletes no
    // rows: the derived rows below are rebuilt only for the owner's reach.
    const tenancy = await assertInspectionAssignedWrite(session, id);
    if (!tenancy.ok) {
      return apiError(request, {
        code: tenancy.status === 404 ? "NOT_FOUND" : "FORBIDDEN",
        message: tenancy.reason ?? "Forbidden",
        status: tenancy.status,
      });
    }

    if (isDemoInspectionId(id)) {
      const sketch = upsertDemoSketch(id, session.user.id, body);
      return NextResponse.json(
        {
          ...sketch,
          revision: demoSketchRevision(sketch),
          roomMeasurements: [],
          roomProvenance: {},
        },
        { status: 201 },
      );
    }

    const ownerReach = !tenancy.data.viaAssignment;
    const {
      floorNumber = 0,
      floorLabel = "Ground Floor",
      sketchType = "structural",
      sketchData,
      renderedPngUrl,
      backgroundImageUrl,
      backgroundImageOpacity,
      backgroundImageScale,
      backgroundImageOffsetX,
      backgroundImageOffsetY,
      moisturePoints,
      equipmentPoints,
      country,
      captureAdapter: captureAdapterRaw,
      confirmUnderlayVerification,
      requestCanonicalRender,
      confirmedFabricObjectIds: confirmedFabricObjectIdsRaw,
      roomMeasurements: roomMeasurementsRaw,
      userRemovedRooms: userRemovedRoomsRaw,
    } = body;

    // RA-7656: the editor sets this only when the user removed rooms on purpose
    // (Clear Canvas, or deleting a room). It lets a save without rooms reach
    // the normal room reconciliation below instead of being treated as a
    // disposed or partly loaded canvas. Only a literal `true` counts. It widens
    // nothing: the save is still this caller's, for this floor, under the same
    // reach checks as a save that leaves one room out.
    const userRemovedRooms = userRemovedRoomsRaw === true;
    if (
      userRemovedRooms &&
      !(
        sketchData &&
        typeof sketchData === "object" &&
        Array.isArray((sketchData as { objects?: unknown }).objects)
      )
    ) {
      return apiError(request, {
        code: "VALIDATION",
        message:
          "A save that removes rooms must carry the floor's canvas objects.",
        status: 400,
      });
    }

    const confirmedFabricObjectIds = parseConfirmedFabricObjectIds(
      confirmedFabricObjectIdsRaw,
    );
    // RA-8233: technician on-site measurements for AI-origin rooms. Only the
    // room id and dimensions are read; actor and time are stamped below.
    const roomMeasurementInputs = parseRoomMeasurementInputs(
      roomMeasurementsRaw,
    );
    let roomMeasurementResults: RoomMeasurementResult[] = [];

    // RA-120 (PR4): underlay opacity is a 0..1 slider value; clamp defensively
    // so a malformed client can't store an out-of-range opacity.
    const opacity =
      typeof backgroundImageOpacity === "number"
        ? Math.max(0, Math.min(1, backgroundImageOpacity))
        : undefined;

    // RA-120 (PR4b): underlay transform. Clamp scale to a sane range and drop
    // non-finite offsets so a malformed client can't store NaN/Infinity that
    // would blank the canvas. `undefined` leaves the column NULL (legacy fit).
    const clampNumber = (v: unknown, min: number, max: number) =>
      typeof v === "number" && Number.isFinite(v)
        ? Math.max(min, Math.min(max, v))
        : undefined;
    const bgScale = clampNumber(backgroundImageScale, 0.1, 10);
    const bgOffsetX = clampNumber(backgroundImageOffsetX, -100000, 100000);
    const bgOffsetY = clampNumber(backgroundImageOffsetY, -100000, 100000);

    // Canonical report images are generated from allowlisted geometry below.
    // Client PNG locators are retired because a source image can be relabelled
    // as a render even when its object path is tenant-scoped.
    let renderLocator: string | null | undefined;
    if (renderedPngUrl != null) {
      return apiError(request, {
        code: "FEATURE_UNAVAILABLE",
        message:
          "Client floor-plan renders are retired; request a canonical server render with the sketch save.",
        status: 409,
      });
    }

    // If a sketch already exists for this floor, update it; otherwise create
    const existing = await (prisma as any).claimSketch.findFirst({
      where: { inspectionId: id, floorNumber },
    });

    // RA-8056: the editor sends the floor revision it loaded. A save based on
    // any other revision is refused before storage, verification or database
    // state can change: its room snapshot would delete or detach rooms added
    // since. Not `stale: true` - the offline queue drops stale entries, and
    // this edit must stay with the user. The floor write below is also
    // conditional on the revision, so two saves racing past this check cannot
    // both apply.
    const revision = parseFloorRevision(
      request.headers.get(FLOOR_REVISION_HEADER),
    );
    if (revision.kind === "invalid") {
      return apiError(request, {
        code: "VALIDATION",
        message: "The floor plan revision is not valid.",
        status: 400,
      });
    }
    const revisionConflict = (serverRevision: string | null) =>
      NextResponse.json(
        {
          conflict: "revision",
          reason:
            "This floor was changed somewhere else after it was opened here.",
          serverRevision,
        },
        { status: 409 },
      );
    const storedRevision = existing ? floorRevisionOf(existing.sketchData) : null;
    if (!floorRevisionMatches(revision, storedRevision)) {
      return revisionConflict(storedRevision);
    }

    // Reject stale queue entries before storage, verification or database
    // state can change. A save carrying a revision was checked above; this
    // timestamp check remains for saves queued before the revision existed.
    const clientUpdatedAtRaw = request.headers.get("x-client-updated-at");
    if (existing && clientUpdatedAtRaw && revision.kind === "absent") {
      const clientMs = Number.isFinite(Number(clientUpdatedAtRaw))
        ? Number(clientUpdatedAtRaw)
        : Date.parse(clientUpdatedAtRaw);
      const serverMs = new Date(existing.updatedAt).getTime();
      if (Number.isFinite(clientMs) && clientMs < serverMs) {
        return NextResponse.json(
          {
            stale: true,
            reason: "Server has a newer sketch for this floor",
            serverUpdatedAt: existing.updatedAt,
          },
          { status: 409 },
        );
      }
    }

    const activeUnderlay = await (
      prisma as any
    ).sketchUnderlayReference.findFirst({
      where: {
        inspectionId: id,
        floorNumber,
        replacedAt: null,
        removedAt: null,
      },
      select: { id: true },
      orderBy: { createdAt: "desc" },
    });
    const underlayVerification = activeUnderlay
      ? confirmUnderlayVerification === true
        ? evaluateUnderlayVerification(sketchData)
        : {
            ok: false as const,
            reason: "Technician confirmation is required for this reference.",
          }
      : null;
    const securedSketchData =
      activeUnderlay &&
      !underlayVerification?.ok &&
      sketchData &&
      typeof sketchData === "object"
        ? enforceUnverifiedUnderlayProvenance(
            sketchData as Record<string, unknown>,
          )
        : sketchData;

    let existingRooms: Array<{
      id: string;
      fabricObjectId: string;
      name: string;
      geometryJson: unknown;
      originalAreaM2: number | null;
      originalGeometryJson: unknown;
      confirmedAt: Date | null;
      confirmedBy: string | null;
      provenance: string | null;
      detachedAt?: Date | null;
      _count: Record<string, number | undefined>;
    }> = [];
    // RA-7656: a failed read is not "no rooms"; the guard below fails closed.
    let existingRoomsUnknown = false;
    if (existing?.id) {
      try {
        existingRooms = await (prisma as any).sketchRoom.findMany({
          where: { sketchId: existing.id },
          select: {
            id: true,
            fabricObjectId: true,
            name: true,
            geometryJson: true,
            originalAreaM2: true,
            originalGeometryJson: true,
            confirmedAt: true,
            confirmedBy: true,
            provenance: true,
            detachedAt: true,
            // RA-8576: every table that links to a room, from the one list in
            // room-dependents.ts (contents pack-out items included, RA-8501).
            _count: { select: SKETCH_ROOM_DEPENDENT_COUNT_SELECT },
          },
          take: 500,
        });
      } catch (e) {
        existingRoomsUnknown = true;
        console.error(
          "[sketches] SketchRoom load for provenance resolution failed (non-fatal):",
          e,
        );
      }
    }
    if (userRemovedRooms && existingRoomsUnknown) {
      // The rooms to delete or detach are unknown, so the removal cannot be
      // applied. Refuse rather than answer success for a save that was not
      // made; the editor queues the save and retries it.
      return apiError(request, {
        code: "UPSTREAM_FAILED",
        message:
          "The floor's rooms could not be read, so the removal was not saved. It will be retried.",
        status: 503,
      });
    }

    // Guard: never let an empty Fabric blob (common after dispose-on-unmount)
    // wipe a previously saved drawing.
    // RA-7656: a blob with no objects array at all (missing, null, {}) is just
    // as empty. A save carrying objects but no room (freehand, walls, openings)
    // over a stored drawing that has rooms is ambiguous the same way, so the
    // stored drawing wins - unless the save carries `userRemovedRooms`, the
    // editor's mark for a deliberate clear or room delete. That save is
    // applied as sent: an empty or roomless floor, rooms reconciled below.
    // Incoming rooms are counted by the room sync's own extractor, so the two
    // agree. The stored floor has rooms when its SketchRoom rows say so (they
    // hold the evidence links) or its blob does, legacy data-less room
    // polygons included (RA-7655).
    // The canonical render, room-graph and element sync below use this same
    // flag, so a save that keeps the stored drawing never re-renders it blank
    // or deletes or detaches its rooms.
    const incomingObjects = Array.isArray(securedSketchData?.objects)
      ? securedSketchData.objects.length
      : -1;
    const existingObjects = Array.isArray(existing?.sketchData?.objects)
      ? existing.sketchData.objects.length
      : 0;
    const roomCount = (data: unknown) =>
      data && typeof data === "object"
        ? extractRoomGraphNodes(data as Record<string, unknown>).length
        : 0;
    const skipEmptyOverwrite =
      !!existing &&
      !userRemovedRooms &&
      ((incomingObjects <= 0 &&
        existingObjects > 0 &&
        !securedSketchData?.backgroundImage &&
        !securedSketchData?.background) ||
        (roomCount(securedSketchData) === 0 &&
          (existingRoomsUnknown ||
            existingRooms.some((r) => !r.detachedAt) ||
            roomCount(existing?.sketchData) > 0 ||
            (Array.isArray(existing?.sketchData?.objects) &&
              existing.sketchData.objects.some(isDataLessRoomPolygon)))));

    const { resolveSketchCaptureAdapter } =
      await import("@/lib/sketch/ingest-roomplan");
    const captureAdapter = resolveSketchCaptureAdapter({
      sketchData: securedSketchData,
      explicit: captureAdapterRaw,
      previous: existing?.captureAdapter ?? null,
    });

    // RA-7617: provenance is derived from the existing SketchRoom row and
    // from room ids the Vision import path recorded on this inspection.
    // Lookup is inspection-wide so an import on floor 2 cannot be re-posted
    // to floor 0 as operator_measured. The client tag is not authoritative.
    const rememberedAiRoomIds = new Set(
      readAiSuggestedRoomIds(existing?.sketchData),
    );
    try {
      const inspectionSketches = await (prisma as any).claimSketch.findMany({
        where: { inspectionId: id },
        select: { sketchData: true },
        take: 50,
      });
      for (const sketch of inspectionSketches ?? []) {
        for (const roomId of readAiSuggestedRoomIds(sketch.sketchData)) {
          rememberedAiRoomIds.add(roomId);
        }
      }
    } catch (e) {
      // RA-8239: without the job's record of AI rooms, a room the Vision
      // import suggested on another floor would be stored and rendered as
      // measured on the client's word. Refuse rather than resolve provenance
      // blind; nothing is written, and the editor queues the save and retries.
      return apiError(request, {
        code: "UPSTREAM_FAILED",
        message:
          "The job's room history could not be read, so the floor plan was not saved. It will be retried.",
        status: 503,
        err: e,
        stage: "ai-room-history",
      });
    }
    const byFabric = new Map(
      existingRooms.map(
        (r: {
          id: string;
          fabricObjectId: string;
          originalAreaM2: number | null;
          originalGeometryJson: unknown;
          confirmedAt: Date | null;
          confirmedBy: string | null;
          provenance: string | null;
        }) => [r.fabricObjectId, r],
      ),
    );
    const resolvedByFabricId = new Map<
      string,
      { provenance: string; isExplicitConfirm: boolean }
    >();

    let authoritativeSketchData = securedSketchData;
    if (
      !skipEmptyOverwrite &&
      securedSketchData &&
      typeof securedSketchData === "object"
    ) {
      const previewNodes = extractRoomGraphNodes(
        securedSketchData as Record<string, unknown>,
      );
      // RA-8233: measurement evidence comes only from what this route stored
      // on the floor earlier. Entries whose room geometry or scale changed
      // are invalidated (kept as history); new measurements are stamped with
      // the session user and server clock and bound to this save's geometry.
      const measurement = reconcileRoomMeasurementEvidence({
        stored: readRoomMeasurementEvidence(existing?.sketchData),
        rooms: roomRevisionsFromSketchData(
          securedSketchData as Record<string, unknown>,
        ),
        submissions: roomMeasurementInputs,
        sessionUserId: session.user.id,
      });
      roomMeasurementResults = measurement.results;
      for (const node of previewNodes) {
        const existingRoom = byFabric.get(node.fabricObjectId) as
          | { provenance: string | null }
          | undefined;
        resolvedByFabricId.set(
          node.fabricObjectId,
          resolveSketchRoomProvenance({
            existingProvenance: existingRoom?.provenance ?? null,
            incomingProvenance: node.provenance,
            fabricObjectId: node.fabricObjectId,
            rememberedAiRoomIds,
            explicitlyConfirmedIds: confirmedFabricObjectIds,
            measuredRoomIds: measurement.measuredRoomIds,
            captureAdapter: node.captureAdapter,
          }),
        );
      }
      const provenanceById = new Map<string, string>();
      for (const [fabricId, resolved] of resolvedByFabricId) {
        provenanceById.set(fabricId, resolved.provenance);
      }
      let nextData: Record<string, unknown> = applyRoomProvenanceToSketchData(
        securedSketchData as Record<string, unknown>,
        provenanceById,
      );
      if (rememberedAiRoomIds.size > 0) {
        nextData = withAiSuggestedRoomIds(nextData, [
          ...rememberedAiRoomIds,
        ]);
      }
      // Always written, so a client-posted evidence list never persists.
      nextData = withRoomMeasurementEvidence(nextData, measurement.evidence);
      authoritativeSketchData = nextData;
    }

    // Every canonical claim image is rendered from allowlisted geometry on the
    // server. Underlay pixels are never an input. RA-8239: it is rendered from
    // the server-trusted drawing (provenance resolved above), not from the
    // tags the client posted, so an unconfirmed AI room never reaches it. An active underlay must also
    // pass explicit technician verification before a canonical render exists.
    let cleanRenderReceipt:
      | { storagePath: string; renderSha256: string }
      | undefined;
    type CanonicalRenderMeta =
      | { status: "stored" }
      | { status: "skipped"; reason: string }
      | { status: "failed"; reason: string };
    let canonicalRenderMeta: CanonicalRenderMeta | undefined;
    if (activeUnderlay) {
      renderLocator = null;
    }
    if (requestCanonicalRender === true && skipEmptyOverwrite) {
      // RA-7656: the stored drawing was kept, so its render stays too. A render
      // of the empty blob would replace the report's floor image with a blank.
      canonicalRenderMeta = {
        status: "skipped",
        reason: "The save carried no drawing; the stored floor-plan render was kept.",
      };
    } else if (
      requestCanonicalRender === true &&
      (!activeUnderlay || underlayVerification?.ok)
    ) {
      if (!isSupabaseServerConfigured()) {
        canonicalRenderMeta = {
          status: "skipped",
          reason:
            "Sketch storage is not configured on this environment; geometry was saved without a server PNG.",
        };
        renderLocator = existing?.renderedPngUrl ?? null;
      } else {
        try {
          const { storeVerifiedCleanRender } = await import(
            "@/lib/sketch/server-clean-render"
          );
          const clean = await storeVerifiedCleanRender(
            id,
            floorNumber,
            authoritativeSketchData,
          );
          renderLocator = clean.storageLocator;
          cleanRenderReceipt = clean;
          canonicalRenderMeta = { status: "stored" };
        } catch (renderErr) {
          const reason =
            renderErr instanceof Error
              ? renderErr.message
              : "Canonical render failed";
          console.error("[sketches] canonical render failed (non-fatal):", renderErr);
          canonicalRenderMeta = { status: "failed", reason };
          renderLocator = existing?.renderedPngUrl ?? null;
        }
      }
    }

    const sketchDataToPersist = skipEmptyOverwrite
      ? undefined
      : (authoritativeSketchData ?? undefined);

    // Verification belongs to the complete save + normalized room graph, not
    // merely to a floor number. Revoke any previous verification as part of
    // the write of the new blob; only the successful graph-sync path below may
    // grant it again. A graph failure therefore fails closed for report export.
    const revokeUnderlayVerification = (client: any) =>
      client.sketchUnderlayReference.update({
        where: {
          id: activeUnderlay.id,
          ...(tenancy.data.childInspectionFilter && {
            inspection: tenancy.data.childInspectionFilter,
          }),
        },
        data: {
          verifiedByUserId: null,
          verifiedAt: null,
          verificationMethod: null,
          verificationJson: null,
        },
      });
    // A new floor has no race guard; revoke first, as before.
    if (activeUnderlay && !existing) {
      await revokeUnderlayVerification(prisma);
    }

    // RA-8056: a save that carried a revision writes only while the row is
    // unchanged since it was read for the check above. Another write landing
    // in between makes this one change no row (P2025). Nothing was written,
    // so the editor keeps its edit and the newer floor stays as it is.
    // RA-8197: the revoke runs in the same transaction as the guarded write,
    // so a save that loses the race revokes nothing. A P2025 is a conflict
    // only when the drawing itself changed: if the caller lost access to the
    // job it is answered as not found, and if only the row's timestamp moved
    // (an underlay or other non-drawing write) the write is retried once.
    const guardRevision = !!existing && revision.kind === "at";
    const REVISION_LOST = Symbol("revision-lost");
    const REACH_LOST = Symbol("reach-lost");
    let lostToRevision: string | null = null;
    const floorData = {
      sketchType,
      sketchData: sketchDataToPersist,
      renderedPngUrl: renderLocator,
      backgroundImageUrl: backgroundImageUrl ?? undefined,
      backgroundImageOpacity: opacity,
      backgroundImageScale: bgScale,
      backgroundImageOffsetX: bgOffsetX,
      backgroundImageOffsetY: bgOffsetY,
      moisturePoints: moisturePoints ?? undefined,
      equipmentPoints: equipmentPoints ?? undefined,
      country: country ?? undefined,
      captureAdapter,
    };
    const writeExistingFloor = (updatedAt: unknown) => {
      const update = (client: any) =>
        client.claimSketch.update({
          // D-028: re-check the caller's reach inside the write itself.
          where: {
            id: existing.id,
            ...(guardRevision && { updatedAt }),
            ...(tenancy.data.childInspectionFilter && {
              inspection: tenancy.data.childInspectionFilter,
            }),
          },
          data: floorData,
        });
      if (!activeUnderlay) return update(prisma);
      return (prisma as any).$transaction(async (tx: any) => {
        const written = await update(tx);
        await revokeUnderlayVerification(tx);
        return written;
      });
    };
    const writeGuardedFloor = async (
      updatedAt: unknown,
      retried: boolean,
    ): Promise<any> => {
      try {
        return await writeExistingFloor(updatedAt);
      } catch (writeErr) {
        if (
          !guardRevision ||
          (writeErr as { code?: unknown } | null)?.code !== "P2025"
        ) {
          throw writeErr;
        }
        const current = await (prisma as any).claimSketch.findFirst({
          where: {
            id: existing.id,
            ...(tenancy.data.childInspectionFilter && {
              inspection: tenancy.data.childInspectionFilter,
            }),
          },
          select: { sketchData: true, updatedAt: true },
        });
        if (!current) return REACH_LOST;
        const currentRevision = floorRevisionOf(current.sketchData);
        if (
          !retried &&
          currentRevision === storedRevision &&
          current.updatedAt !== undefined
        ) {
          return writeGuardedFloor(current.updatedAt, true);
        }
        lostToRevision = currentRevision;
        return REVISION_LOST;
      }
    };
    const sketch = existing
      ? await writeGuardedFloor(existing.updatedAt, false)
      : // D-028: a new floor is created inside a write that re-checks the
        // caller's reach, so a reassignment between the check and the
        // write changes 0 rows.
        await writeWithinInspectionScope(
          tenancy.data.inspectionManyWhere,
          { updatedAt: new Date() },
          (tx) =>
            (tx as any).claimSketch.create({
              data: {
                inspectionId: id,
                floorNumber,
                floorLabel,
                ...floorData,
              },
            }),
        );
    if (sketch === REVISION_LOST) return revisionConflict(lostToRevision);
    if (!sketch || sketch === REACH_LOST) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Inspection not found",
        status: 404,
      });
    }

    // RA Mapping V2 (spec §6.4): derive normalized SketchElement rows from the
    // authoritative Fabric blob. Non-fatal — the blob save is the source of truth,
    // so a decomposition failure must never reject the sketch save.
    try {
      const decomposed =
        authoritativeSketchData && typeof authoritativeSketchData === "object"
          ? decomposeElements(authoritativeSketchData as Record<string, unknown>)
          : [];
      const slugs = [
        ...new Set(
          decomposed
            .map((d) => d.materialSlug)
            .filter((s): s is string => Boolean(s)),
        ),
      ];
      const materials = slugs.length
        ? // ra-query-ok: materials filtered to slugs derived from one sketch
          await (prisma as any).material.findMany({
            where: { slug: { in: slugs } },
            select: { id: true, slug: true },
          })
        : [];
      const idBySlug = new Map(
        materials.map((m: { id: string; slug: string }) => [m.slug, m.id]),
      );
      // RA-6762: delete + recreate the normalized rows atomically so a failure
      // can't leave them half-written (these were two un-transactioned calls).
      // D-028: hazards and readings link to these rows, so the rebuild (a
      // delete) is the owner's; the technician's save leaves them for the
      // owner's next save.
      if (ownerReach && !skipEmptyOverwrite) {
        const elementOps: unknown[] = [
          (prisma as any).sketchElement.deleteMany({
            where: { sketchId: sketch.id },
          }),
        ];
        if (decomposed.length) {
          elementOps.push(
            (prisma as any).sketchElement.createMany({
              data: decomposed.map((d) => ({
                sketchId: sketch.id,
                type: d.type,
                geometryJson: d.geometryJson as unknown,
                dimensionsM: d.dimensionsM as unknown,
                materialId: d.materialSlug
                  ? (idBySlug.get(d.materialSlug) ?? null)
                  : null,
                provenance: d.provenance,
              })),
            }),
          );
        }
        await (prisma as any).$transaction(elementOps);
      }

      // D-028: the room graph and pin readings are written in one transaction
      // that first re-claims the inspection with the caller's scope, so a
      // reassignment after the sketch save writes none of them.
      const syncRoomGraph = (detachOnly: boolean) => writeWithinInspectionScope(
        tenancy.data.inspectionManyWhere,
        { updatedAt: new Date() },
        async (tx) => {
          const db = tx as any;
          // RoomGraph V1 — upsert rooms BEFORE moisture pin sync so pins can bind
          // to SketchRoom ids (EvidencePin / moisture / hazards join target).
          const roomNodes = extractRoomGraphNodes(
            (authoritativeSketchData ?? {}) as Record<string, unknown>,
          );
          const seenFabric = new Set<string>();
          for (const node of roomNodes) {
            seenFabric.add(node.fabricObjectId);
            const existingRoom = byFabric.get(node.fabricObjectId) as
              | {
                  id: string;
                  originalAreaM2: number | null;
                  originalGeometryJson: unknown;
                  confirmedAt: Date | null;
                  confirmedBy: string | null;
                  provenance: string | null;
                }
              | undefined;
            const resolved = resolvedByFabricId.get(node.fabricObjectId) ?? {
              provenance: node.provenance,
              isExplicitConfirm: false,
            };
            // RA-7611 P1 / RA-7617: confirmedBy/confirmedAt are server-stamped.
            // Client values are ignored. An already-confirmed row keeps its stamp.
            // RA-8233: a room that resolved to ai_suggested (never measured,
            // or its measurement was invalidated by an edit) carries no
            // confirm stamp; the measurement history keeps who measured what.
            const confirmStamp =
              resolved.provenance === AI_SUGGESTED_PROVENANCE
                ? { confirmedAt: null, confirmedBy: null }
                : resolveSketchRoomConfirmAttribution({
                    existingConfirmedAt: existingRoom?.confirmedAt ?? null,
                    existingConfirmedBy: existingRoom?.confirmedBy ?? null,
                    incomingConfirmedAt: node.confirmedAt,
                    incomingConfirmedBy: node.confirmedBy,
                    sessionUserId: session.user.id,
                    isExplicitConfirm: resolved.isExplicitConfirm,
                  });
            if (existingRoom) {
              await db.sketchRoom.update({
                where: { id: existingRoom.id },
                data: {
                  name: node.name,
                  areaM2: node.areaM2,
                  perimeterM: node.perimeterM,
                  // The row follows the canvas it is saved with: the estimate bills
                  // walls from the canvas, so a kept height the canvas no longer
                  // has would let equipment and billing disagree.
                  heightM: node.heightM,
                  materialSlug: node.materialSlug,
                  waterCategory: node.waterCategory,
                  provenance: resolved.provenance,
                  geometryJson: node.geometryJson,
                  floorNumber,
                  // RA-7611: confirmation state on SketchRoom (SketchElement is
                  // deleted and recreated on every save). original* is sticky —
                  // once captured, later canvas edits must not overwrite the
                  // first-suggested snapshot.
                  confirmedAt: confirmStamp.confirmedAt,
                  confirmedBy: confirmStamp.confirmedBy,
                  correctionHistory: node.correctionHistory ?? undefined,
                  originalAreaM2: existingRoom.originalAreaM2 ?? node.originalAreaM2,
                  originalGeometryJson:
                    existingRoom.originalGeometryJson ??
                    node.originalGeometryJson ??
                    undefined,
                  // Back on the canvas — clear any previous detachment so the room
                  // is a placement target again.
                  detachedAt: null,
                },
              });
            } else {
              await db.sketchRoom.create({
                data: {
                  sketchId: sketch.id,
                  fabricObjectId: node.fabricObjectId,
                  name: node.name,
                  areaM2: node.areaM2,
                  perimeterM: node.perimeterM,
                  heightM: node.heightM,
                  materialSlug: node.materialSlug,
                  waterCategory: node.waterCategory,
                  provenance: resolved.provenance,
                  geometryJson: node.geometryJson,
                  floorNumber,
                  confirmedAt: confirmStamp.confirmedAt,
                  confirmedBy: confirmStamp.confirmedBy,
                  correctionHistory: node.correctionHistory ?? undefined,
                  originalAreaM2: node.originalAreaM2,
                  originalGeometryJson: node.originalGeometryJson ?? undefined,
                },
              });
            }
          }
          // A room missing from the incoming canvas is only safe to delete when
          // nothing was captured in it. Deleting one that holds evidence would
          // SetNull the room link on those rows and silently lose which room
          // they came from - see partitionStaleRooms.
          // RA-7656: when the stored drawing was kept, no room left the canvas.
          const staleRooms = skipEmptyOverwrite
            ? []
            : existingRooms.filter(
                (r: { fabricObjectId: string }) => !seenFabric.has(r.fabricObjectId),
              );
          const partition = partitionStaleRooms(staleRooms);
          // RA-8576: a room that read empty is only a candidate. The owner's
          // save locks the candidates and recounts before deleting any.
          const confirmed = ownerReach && !detachOnly
            ? await confirmEmptyRooms(db, partition.deletableIds)
            : { deletableIds: [], detachableIds: partition.deletableIds };
          const deletableIds = confirmed.deletableIds;
          // D-028: the technician's save detaches every stale room (as it already
          // does for rooms holding evidence) instead of deleting any.
          const detachableIds = [
            ...partition.detachableIds,
            ...confirmed.detachableIds,
          ];

          if (deletableIds.length && ownerReach) {
            // The counts above were read earlier; an evidence item, scope item
            // or contents item can be filed against the room before this
            // statement runs, and deleting the room would SetNull its link. So
            // the delete itself only matches a room that still has no
            // dependent (RA-8501 review), and any room it spared is detached.
            const removed = await db.sketchRoom.deleteMany({
              where: { id: { in: deletableIds }, ...NO_ROOM_DEPENDENTS },
            });
            if ((removed?.count ?? 0) < deletableIds.length) {
              // Only a room the delete spared still exists to be stamped.
              await db.sketchRoom.updateMany({
                where: { id: { in: deletableIds }, detachedAt: null },
                data: { detachedAt: new Date() },
              });
            }
          }
          if (detachableIds.length) {
            // Only stamp rooms detaching for the first time, so a room that stays
            // off-canvas across saves keeps the timestamp it actually left at.
            await db.sketchRoom.updateMany({
              where: { id: { in: detachableIds }, detachedAt: null },
              data: { detachedAt: new Date() },
            });
          }

          const roomsForPins = await db.sketchRoom.findMany({
            // Detached rooms are history, not placement targets: hit-testing a
            // point against geometry that is no longer on the canvas would bind
            // new evidence to a room the operator cannot see.
            where: { sketchId: sketch.id, detachedAt: null },
            select: {
              id: true,
              name: true,
              fabricObjectId: true,
              geometryJson: true,
            },
            take: 500,
          });

          // RA-6763 pt2: mirror the moisture overlay pins into normalized
          // SketchMoistureReading rows (source="pin"). Scoped delete+recreate so the
          // technician's manual drying log (source="manual") is never touched.
          const pinReadings = pinsToMoistureReadingInputs(
            sketch.id,
            moisturePoints,
            roomsForPins,
          );
          if (moisturePoints == null) {
            // RA-7656: a save without pins keeps the stored pins column
            // (written as `moisturePoints ?? undefined`), so its readings stay.
          } else if (ownerReach) {
            await db.sketchMoistureReading.deleteMany({
              where: { sketchId: sketch.id, source: "pin" },
            });
            if (pinReadings.length) {
              await db.sketchMoistureReading.createMany({
                data: pinReadings,
              });
            }
          } else {
            // D-028: the technician's save only adds. A pin reading already on
            // record (same value, same room) is kept; anything new is created;
            // nothing is deleted, so a removed or changed pin leaves its earlier
            // reading as history until the owner's next save.
            const onRecord: Array<{ currentMc: number; sketchRoomId: string | null }> =
              await db.sketchMoistureReading.findMany({
                where: { sketchId: sketch.id, source: "pin" },
                select: { currentMc: true, sketchRoomId: true },
                take: 1000,
              });
            const remaining = onRecord.map((r) => `${r.currentMc}|${r.sketchRoomId ?? ""}`);
            const additions = pinReadings.filter((p) => {
              const i = remaining.indexOf(`${p.currentMc}|${p.sketchRoomId ?? ""}`);
              if (i === -1) return true;
              remaining.splice(i, 1);
              return false;
            });
            if (additions.length) {
              await db.sketchMoistureReading.createMany({
                data: additions,
              });
            }
          }
          return true;
        },
        // Rooms are written one by one, so a large sketch can pass Prisma's
        // 5 s interactive-transaction default and roll the whole sync back.
        { timeout: 20_000, maxWait: 10_000 },
      );
      // RA-8576: the room-graph failures below are non-fatal because the drawing
      // is already saved, but a failed lock or recount would silently skip the
      // owner's room removal. That one is retried once when it was transient
      // (deadlock, lock timeout); after that the sync reruns in detach-only
      // mode, so the room is kept as detached history rather than deleted.
      let graphSynced: boolean | null | undefined;
      let detachOnly = false;
      for (let attempt = 0; ; attempt++) {
        try {
          graphSynced = await syncRoomGraph(detachOnly);
          break;
        } catch (syncErr) {
          if (!(syncErr instanceof RoomLockError)) throw syncErr;
          if (attempt === 0 && syncErr.transient) continue;
          // The drawing is already stored, so answering an error here would
          // queue a replay the revision check rejects (409) and strand the
          // room row for good. Detaching needs no lock and can never blank a
          // room link: keep the room as detached history and succeed.
          console.warn("[sketches] stale-room lock failed; detaching instead of deleting", {
            inspectionId: id,
            message: syncErr.message,
          });
          detachOnly = true;
        }
      }
      if (!graphSynced) {
        console.warn("[sketches] scope lost after the sketch save; room graph not synced", {
          inspectionId: id,
        });
      }

      if (
        graphSynced &&
        activeUnderlay &&
        underlayVerification?.ok &&
        cleanRenderReceipt
      ) {
        const verifiedAt = new Date();
        const verificationJson = {
          roomCount: underlayVerification.roomCount,
          pxPerMetre: underlayVerification.pxPerMetre,
          scaleDescription: underlayVerification.scaleDescription,
          // RA-8239: the drawing that was rendered and stored, so the report's
          // check of the stored sketchData against this receipt matches.
          sketchSha256: createHash("sha256")
            .update(stableStringify(authoritativeSketchData))
            .digest("hex"),
          renderSha256: cleanRenderReceipt?.renderSha256,
          storagePath: cleanRenderReceipt?.storagePath,
        };
        await (prisma as any).$transaction([
          (prisma as any).sketchUnderlayReference.update({
            where: {
              id: activeUnderlay.id,
              ...(tenancy.data.childInspectionFilter && {
                inspection: tenancy.data.childInspectionFilter,
              }),
            },
            data: {
              sketchId: sketch.id,
              verifiedByUserId: session.user.id,
              verifiedAt,
              verificationMethod: underlayVerification.method,
              verificationJson,
            },
          }),
          (prisma as any).auditLog.create({
            data: {
              inspectionId: id,
              action: "Reference floor plan geometry verified",
              entityType: "SketchUnderlayReference",
              entityId: activeUnderlay.id,
              userId: session.user.id,
              changes: JSON.stringify({
                floorNumber,
                method: underlayVerification.method,
                ...verificationJson,
              }),
            },
          }),
        ]);
      }
    } catch (e) {
      console.error(
        "[sketches] SketchElement / moisture / room-graph decomposition failed (non-fatal):",
        e,
      );
    }

    return NextResponse.json(
      {
        ...sketch,
        revision: floorRevisionOf(sketch.sketchData),
        // RA-8233: which submitted room measurements the server recorded.
        roomMeasurements: roomMeasurementResults,
        // RA-8233: the provenance the server stored for each room in this
        // save, so the editor shows what bills — including after an edit
        // invalidated a measurement and no measurement was sent.
        roomProvenance: Object.fromEntries(
          [...resolvedByFabricId].map(([fabricId, r]) => [
            fabricId,
            r.provenance,
          ]),
        ),
        ...(canonicalRenderMeta
          ? { _saveMeta: { canonicalRender: canonicalRenderMeta } }
          : {}),
      },
      { status: 201 },
    );
  } catch (error) {
    return fromException(request, error, { stage: "sketches:save" });
  }
}
