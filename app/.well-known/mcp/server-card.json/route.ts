import { MCP_SERVER_CARD } from "@/lib/agent/mcp-server-card";
import { NextResponse } from "next/server";

export const dynamic = "force-static";
export const revalidate = 86_400;

/** Required by the server card discovery rules, so a browser client can read the card. */
const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET",
  "Access-Control-Allow-Headers": "Content-Type, If-None-Match",
  "Access-Control-Expose-Headers": "ETag",
};

export function OPTIONS(): NextResponse {
  return new NextResponse(null, { status: 204, headers: CORS });
}

export function GET(): NextResponse {
  return NextResponse.json(MCP_SERVER_CARD, {
    headers: {
      ...CORS,
      "Content-Type": "application/mcp-server-card+json; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
