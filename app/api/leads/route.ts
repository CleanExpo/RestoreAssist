import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { getApiSession } from "@/lib/auth/get-api-session";
import { apiError, fromException } from "@/lib/api-errors";
import { getIdempotencyKey, withIdempotency } from "@/lib/idempotency";
import { leadEtag } from "@/lib/leads/lead-dto";
import { leadFailureResponse } from "@/lib/leads/lead-http";
import { LEAD_STAGES, parseLeadCreate } from "@/lib/leads/lead-input";
import {
  checkLeadClientWritable,
  createLead,
  listLeads,
  noteLeadReplay,
} from "@/lib/leads/lead-service";

// RA-8011 Slice B: GET lists the leads the caller's business may see; POST
// files one against a client the caller may write for.
export async function GET(request: NextRequest) {
  try {
    const session = await getApiSession(request);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    const { searchParams } = new URL(request.url);
    const stage = searchParams.get("stage");
    const clientId = searchParams.get("clientId");
    const scope = searchParams.get("scope");
    if (scope !== null && scope !== "own") {
      return apiError(request, {
        code: "VALIDATION",
        message: "Scope can only be own.",
        status: 400,
        stage: "list-scope",
        fields: { scope: "Scope can only be own." },
      });
    }
    if (stage && !(LEAD_STAGES as readonly string[]).includes(stage)) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Choose a pipeline stage.",
        status: 400,
        stage: "list-stage",
        fields: { stage: "Choose a pipeline stage." },
      });
    }
    // The client id and the page ceiling are validated by the service, which
    // owns those rules for every caller. Bounded as the clients list is
    // (RA-1307): a negative page or a huge limit cannot reach the database.
    const page = Math.max(1, parseInt(searchParams.get("page") || "1") || 1);
    const limit = Math.min(
      100,
      Math.max(1, parseInt(searchParams.get("limit") || "20") || 20),
    );

    const result = await listLeads(session, {
      page,
      limit,
      ...(stage ? { stage: stage as (typeof LEAD_STAGES)[number] } : {}),
      ...(clientId ? { clientId } : {}),
      ...(scope === "own" ? { scope: "own" as const } : {}),
    });
    if (!result.ok) return leadFailureResponse(request, result);
    return NextResponse.json(result.data);
  } catch (error) {
    return fromException(request, error, { stage: "list" });
  }
}

export async function POST(request: NextRequest) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return apiError(request, {
      code: "UNAUTHORIZED",
      message: "Unauthorized",
      status: 401,
    });
  }
  const userId = session.user.id;

  // Checked before the idempotency wrapper: without a key the wrapper passes
  // the request straight through, and a retried create would file twice.
  const keyHeader = request.headers.get("idempotency-key");
  if (keyHeader === null || keyHeader.trim() === "") {
    return apiError(request, {
      code: "PRECONDITION_REQUIRED",
      message: "Send an Idempotency-Key header with a new lead.",
      status: 428,
      stage: "idempotency-key-missing",
    });
  }

  // A replay is answered from the cache without running the create, so the
  // client is checked against the caller's CURRENT write reach first: someone
  // who has lost the client gets the 404 a fresh create would. A body the
  // parser refuses goes on to the wrapper, which answers it as before.
  const preBody = await request.clone().text();
  let preParsed: ReturnType<typeof parseLeadCreate> | null = null;
  try {
    preParsed = parseLeadCreate(preBody ? JSON.parse(preBody) : {});
  } catch {
    preParsed = null;
  }
  let replayCheck: { platform: boolean } | null = null;
  if (preParsed?.ok) {
    const writable = await checkLeadClientWritable(session, preParsed.data.clientId);
    if (!writable.ok) return leadFailureResponse(request, writable);
    replayCheck = writable.data;
  }

  const response = await withIdempotency(
    request,
    userId,
    async (rawBody) => {
      try {
        let body: unknown;
        try {
          body = rawBody ? JSON.parse(rawBody) : {};
        } catch {
          return apiError(request, {
            code: "VALIDATION",
            message: "Invalid JSON body",
            status: 400,
            stage: "create-json",
          });
        }
        const parsed = parseLeadCreate(body);
        if (!parsed.ok) {
          return apiError(request, {
            code: "VALIDATION",
            message: "Check the lead details.",
            status: 400,
            stage: "create-validation",
            fields: parsed.fields,
          });
        }

        // The wrapper has already validated this header.
        const keyResult = getIdempotencyKey(request);
        const key = keyResult.ok ? keyResult.key : null;
        if (!key) {
          return apiError(request, {
            code: "PRECONDITION_REQUIRED",
            message: "Send an Idempotency-Key header with a new lead.",
            status: 428,
            stage: "idempotency-key-missing",
          });
        }

        const created = await createLead(session, parsed.data, {
          scope: userId,
          key,
          path: request.nextUrl.pathname,
          rawBody,
        });
        if (!created.ok) return leadFailureResponse(request, created);

        return NextResponse.json(
          { lead: created.data },
          {
            status: 201,
            headers: {
              ETag: leadEtag(created.data.updatedAt),
              "X-RestoreAssist-Idempotency-Completed-In-Transaction": "true",
            },
          },
        );
      } catch (error) {
        return fromException(request, error, { stage: "create" });
      }
    },
    { successCompletedInHandler: "when-marked" },
  );

  // The cache keeps the body, not the headers, so a replayed 201 gets its ETag
  // back from the cached lead: the version as created, which is what the first
  // reply carried (A10).
  if (response.status === 201 && response.headers.get("Idempotent-Replayed") === "true") {
    try {
      const cached = (await response.clone().json()) as {
        lead?: { id?: unknown; updatedAt?: unknown };
      };
      const updatedAt =
        typeof cached.lead?.updatedAt === "string" ? new Date(cached.lead.updatedAt) : null;
      if (updatedAt && !Number.isNaN(updatedAt.getTime())) {
        response.headers.set("ETag", leadEtag(updatedAt));
      }
      if (replayCheck && typeof cached.lead?.id === "string") {
        noteLeadReplay(replayCheck, userId, cached.lead.id);
      }
    } catch {
      // A cached body that is not the lead shape is returned as it is.
    }
  }
  return response;
}
