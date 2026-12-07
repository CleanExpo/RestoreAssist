import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { getApiSession } from "@/lib/auth/get-api-session";
import { apiError, fromException } from "@/lib/api-errors";
import { leadEtag, parseIfMatch } from "@/lib/leads/lead-dto";
import { leadFailureResponse } from "@/lib/leads/lead-http";
import { parseLeadUpdate } from "@/lib/leads/lead-input";
import { deleteLead, getLead, updateLead } from "@/lib/leads/lead-service";

type Context = { params: Promise<{ id: string }> };

const unauthorised = (request: NextRequest) =>
  apiError(request, {
    code: "UNAUTHORIZED",
    message: "Unauthorized",
    status: 401,
  });

export async function GET(request: NextRequest, { params }: Context) {
  try {
    const session = await getApiSession(request);
    if (!session?.user?.id) return unauthorised(request);
    const { id } = await params;

    const result = await getLead(session, id);
    if (!result.ok) return leadFailureResponse(request, result);
    return NextResponse.json(
      { lead: result.data },
      { headers: { ETag: leadEtag(result.data.updatedAt) } },
    );
  } catch (error) {
    return fromException(request, error, { stage: "lead-get" });
  }
}

export async function PATCH(request: NextRequest, { params }: Context) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) return unauthorised(request);
    const { id } = await params;

    // A compare-and-set needs the version the caller read. A weak tag does not
    // promise the same bytes, so it counts as missing.
    const ifMatch = parseIfMatch(request.headers.get("if-match"));
    if (ifMatch.kind === "missing") {
      return apiError(request, {
        code: "PRECONDITION_REQUIRED",
        message: "Send an If-Match header with the lead's ETag.",
        status: 428,
        stage: "if-match-missing",
      });
    }
    if (ifMatch.kind === "invalid") {
      return apiError(request, {
        code: "VALIDATION",
        message: "The If-Match header is not a lead ETag.",
        status: 400,
        stage: "if-match-invalid",
      });
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return apiError(request, {
        code: "VALIDATION",
        message: "Invalid JSON body",
        status: 400,
        stage: "update-json",
      });
    }
    const parsed = parseLeadUpdate(body);
    if (!parsed.ok) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Check the lead details.",
        status: 400,
        stage: "update-validation",
        fields: parsed.fields,
      });
    }

    const result = await updateLead(session, id, parsed.data, ifMatch.updatedAt);
    if (!result.ok) return leadFailureResponse(request, result);
    return NextResponse.json(
      { lead: result.data },
      { headers: { ETag: leadEtag(result.data.updatedAt) } },
    );
  } catch (error) {
    return fromException(request, error, { stage: "lead-update" });
  }
}

export async function DELETE(request: NextRequest, { params }: Context) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) return unauthorised(request);
    const { id } = await params;

    const result = await deleteLead(session, id);
    if (!result.ok) return leadFailureResponse(request, result);
    return new NextResponse(null, { status: 204 });
  } catch (error) {
    return fromException(request, error, { stage: "lead-delete" });
  }
}
