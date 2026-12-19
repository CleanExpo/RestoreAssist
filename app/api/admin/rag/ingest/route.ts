import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import {
  verifyAdminFromDb,
  verifyPlatformSupportOperator,
} from "@/lib/admin-auth";
import { apiError, fromException } from "@/lib/api-errors";
import { ragIngestBodySchema } from "@/lib/rag/ingest-body";
import { runStandardsIngest } from "@/lib/rag/run-standards-ingest";
import {
  STANDARDS_TEXT_BLOCKED_MESSAGE,
  STANDARDS_TEXT_TO_AI_PERMITTED,
} from "@/lib/standards/ai-use-policy";

export const runtime = "nodejs";
export const maxDuration = 300;

export async function POST(request: NextRequest) {
  const session = await getServerSession(authOptions);
  const auth = await verifyAdminFromDb(session);
  if (auth.response) return auth.response;
  // Platform-owned surface: tenant ADMIN is every self-registered owner.
  const operator = await verifyPlatformSupportOperator(auth);
  if (operator.response) return operator.response;

  if (!STANDARDS_TEXT_TO_AI_PERMITTED) {
    return apiError(request, {
      code: "FORBIDDEN",
      message: STANDARDS_TEXT_BLOCKED_MESSAGE,
      status: 403,
    });
  }

  try {
    const body = ragIngestBodySchema.safeParse(await request.json());
    if (!body.success) {
      return apiError(request, {
        code: "VALIDATION",
        message: body.error.issues[0]?.message ?? "Invalid request",
        status: 400,
      });
    }

    const summary = await runStandardsIngest(body.data);
    return NextResponse.json(summary);
  } catch (error) {
    console.error("[admin-rag-ingest] failed:", error);
    return fromException(request, error, { stage: "admin-rag-ingest" });
  }
}
