import { platformStaffEmbeddingKey } from "@/lib/ai/platform-trial-credential";
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import {
  verifyAdminFromDb,
  verifyPlatformSupportOperator,
} from "@/lib/admin-auth";
import { fromException } from "@/lib/api-errors";
import type { ChunkResult } from "@/lib/rag/retrieve";
import {
  STANDARDS_TEXT_BLOCKED_MESSAGE,
  STANDARDS_TEXT_TO_AI_PERMITTED,
} from "@/lib/standards/ai-use-policy";

export const runtime = "nodejs";

function sampleChunk(r: ChunkResult) {
  return {
    standard: r.standard,
    edition: r.edition,
    section: r.section,
    provenance: r.provenance,
    jurisdiction: r.jurisdiction,
    similarity: Math.round(r.similarity * 1000) / 1000,
    snippet: r.content.slice(0, 120),
  };
}

export async function GET(request: NextRequest) {
  const session = await getServerSession(authOptions);
  const auth = await verifyAdminFromDb(session);
  if (auth.response) return auth.response;
  // Platform-owned surface: tenant ADMIN is every self-registered owner.
  const operator = await verifyPlatformSupportOperator(auth);
  if (operator.response) return operator.response;

  // A blocked lookup must not read as one that found nothing.
  if (!STANDARDS_TEXT_TO_AI_PERMITTED) {
    return NextResponse.json(
      { error: STANDARDS_TEXT_BLOCKED_MESSAGE },
      { status: 403 },
    );
  }

  const query = (request.nextUrl.searchParams.get("q") ?? "")
    .trim()
    .slice(0, 300);
  if (!query) {
    return NextResponse.json(
      { error: "Query parameter q is required" },
      { status: 400 },
    );
  }

  try {
    const { retrieveForCitation, retrieveForReasoning } = await import(
      "@/lib/rag/retrieve"
    );
    const apiKey = platformStaffEmbeddingKey();
    if (!apiKey) {
      // A lookup that cannot run must not read as one that found nothing.
      return NextResponse.json(
        { error: "Standards search is not configured" },
        { status: 503 },
      );
    }
    const [citation, reasoning] = await Promise.all([
      retrieveForCitation(query, { apiKey, k: 3 }),
      retrieveForReasoning(query, { apiKey, k: 3 }),
    ]);

    return NextResponse.json({
      query,
      citation: citation.map(sampleChunk),
      reasoning: reasoning.map(sampleChunk),
    });
  } catch (error) {
    return fromException(request, error, { stage: "admin-rag-probe" });
  }
}
