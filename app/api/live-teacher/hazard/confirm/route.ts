import { ownsRecord } from "@/lib/auth/own-records";
import { NextRequest } from "next/server";
import { getServerSession } from "next-auth";
import { Prisma } from "@prisma/client";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { assertInspectionTenancy } from "@/lib/auth/assert-tenancy";
import { applyRateLimit } from "@/lib/rate-limiter";
import { apiError, fromException } from "@/lib/api-errors";
import { dispatchTool } from "@/lib/live-teacher/tools";
import { ToolAccessError } from "@/lib/live-teacher/tools/access-error";
import { flagWhsHazardSchema } from "@/lib/live-teacher/tools/flag-whs-hazard";

/**
 * POST /api/live-teacher/hazard/confirm — RA-1132f-3
 *
 * Writes a WHSIncident that the Live Teacher PROPOSED (flag_whs_hazard) and the
 * technician has now confirmed. Security model:
 *  - The client sends ONLY the proposal's toolCallId. The hazard data is read
 *    from the server-stored proposal row — never trusted from the client.
 *  - The proposal must belong to a Live Teacher session owned by the caller.
 *  - The write goes through the IDOR-guarded dispatchTool (re-checks inspection
 *    tenancy) with source forced to user_reported and the session's real id.
 *  - Idempotent: the proposal is atomically claimed, so a double-confirm cannot
 *    create two incidents.
 */
interface ConfirmBody {
  toolCallId: string;
}

const notFound = (request: NextRequest) =>
  apiError(request, {
    code: "NOT_FOUND",
    message: "Proposal not found",
    status: 404,
  });

/**
 * The hazard as it is saved now, for the page to read out. It can have been
 * corrected since it was proposed.
 */
const asSaved = (incident: {
  incidentType: string;
  severity: string;
  location: string | null;
}) => ({
  hazardType: incident.incidentType,
  severity: incident.severity,
  location: incident.location,
});

/**
 * The answer to a second tap, or a retry after the first answer was lost: which
 * incident it is. An incident can be moved to another job or deleted since, and
 * then it is not on this one.
 */
async function alreadyRecorded(
  request: NextRequest,
  incidentId: string,
  inspectionId: string,
) {
  const incident = await prisma.wHSIncident.findFirst({
    where: { id: incidentId, inspectionId },
    select: { incidentType: true, severity: true, location: true },
  });
  if (incident) return Response.json({ data: { incidentId, hazard: asSaved(incident) } });
  return apiError(request, {
    code: "CONFLICT",
    message:
      "This hazard was recorded, and has since been moved or removed. It is no longer on this job.",
    status: 409,
  });
}

export async function POST(request: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }
    const userId = session.user.id;

    const limited = await applyRateLimit(request, {
      maxRequests: 30,
      windowMs: 15 * 60 * 1000,
      prefix: "live-teacher-hazard-confirm",
      key: userId,
    });
    if (limited) return limited;

    let body: ConfirmBody;
    try {
      const parsed = await request.json();
      body = (
        parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? parsed
          : {}
      ) as ConfirmBody;
    } catch {
      return apiError(request, {
        code: "VALIDATION",
        message: "Invalid JSON",
        status: 400,
      });
    }
    if (!body.toolCallId || typeof body.toolCallId !== "string") {
      return apiError(request, {
        code: "VALIDATION",
        message: "toolCallId is required",
        status: 400,
      });
    }

    // Load the proposal + its owning session. Ownership is enforced here; the
    // dispatcher re-checks inspection tenancy as defence in depth.
    const proposal = await prisma.teacherToolCall.findUnique({
      where: { id: body.toolCallId },
      select: {
        id: true,
        toolName: true,
        args: true,
        result: true,
        session: { select: { userId: true, inspectionId: true, startedAt: true } },
      },
    });
    if (
      !proposal ||
      !(await ownsRecord(userId, {
        userId: proposal.session.userId,
        createdAt: proposal.session.startedAt,
      }))
    ) {
      return notFound(request);
    }
    // Someone who has lost the job is told the same before and after it is
    // confirmed.
    const access = await assertInspectionTenancy(
      session,
      proposal.session.inspectionId,
    );
    if (!access.ok) {
      return notFound(request);
    }
    if (proposal.toolName !== "flag_whs_hazard") {
      return apiError(request, {
        code: "VALIDATION",
        message: "Not a hazard proposal",
        status: 400,
      });
    }
    const state = (proposal.result ?? {}) as Record<string, unknown>;
    // Already confirmed: this is a second tap, or a retry after the answer was
    // lost. The hazard is recorded, so say which incident it is.
    if (state.confirmed === true && typeof state.incidentId === "string") {
      return await alreadyRecorded(
        request,
        state.incidentId,
        proposal.session.inspectionId,
      );
    }
    if (state.proposed !== true || state.confirmed === true) {
      return apiError(request, {
        code: "CONFLICT",
        message: "Proposal is not awaiting confirmation",
        status: 409,
      });
    }

    // Write from the SERVER-stored args, forcing the real inspectionId and
    // source=user_reported (the technician confirmed).
    const storedArgs = (proposal.args ?? {}) as Record<string, unknown>;
    const hazardArgs = {
      ...storedArgs,
      inspectionId: proposal.session.inspectionId,
      source: "user_reported",
    };

    if (!flagWhsHazardSchema.safeParse(hazardArgs).success) {
      return apiError(request, {
        code: "VALIDATION",
        message:
          "This hazard is missing details, so it cannot be recorded from here. Add it to the job's safety records instead.",
        status: 422,
      });
    }

    // The claim, the incident and the confirmation are saved together or not at
    // all. Only one request can flip proposed:true, so a double confirm cannot
    // write two incidents, and a failed one leaves the proposal to try again.
    const incident = (await dispatchTool("flag_whs_hazard", hazardArgs, {
      userId,
      saveWith: (write) =>
        prisma.$transaction(async (tx) => {
          const claim = await tx.teacherToolCall.updateMany({
            where: {
              id: proposal.id,
              result: { path: ["proposed"], equals: true },
            },
            data: { result: { proposed: false } as Prisma.InputJsonValue },
          });
          if (claim.count === 0) return null;

          const created = (await write(tx)) as { id: string };
          await tx.teacherToolCall.update({
            where: { id: proposal.id },
            data: {
              result: {
                proposed: false,
                confirmed: true,
                incidentId: created.id,
              } as Prisma.InputJsonValue,
            },
          });
          return created;
        }),
    })) as ({ id: string } & Parameters<typeof asSaved>[0]) | null;
    if (!incident) {
      // Another tap confirmed it while this one waited: answer with its incident.
      const winner = await prisma.teacherToolCall.findUnique({
        where: { id: proposal.id },
        select: { result: true },
      });
      const { confirmed, incidentId } = (winner?.result ?? {}) as Record<
        string,
        unknown
      >;
      if (confirmed === true && typeof incidentId === "string") {
        return await alreadyRecorded(
          request,
          incidentId,
          proposal.session.inspectionId,
        );
      }
      return apiError(request, {
        code: "CONFLICT",
        message: "Proposal already handled",
        status: 409,
      });
    }

    return Response.json(
      { data: { incidentId: incident.id, hazard: asSaved(incident) } },
      { status: 201 },
    );
  } catch (error) {
    // Lost the job after the check above.
    if (error instanceof ToolAccessError) return notFound(request);
    return fromException(request, error, {
      stage: "live-teacher-hazard-confirm",
    });
  }
}
