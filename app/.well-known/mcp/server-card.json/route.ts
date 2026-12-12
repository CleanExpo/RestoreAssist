import { MCP_SERVER_CARD } from "@/lib/agent/mcp-server-card";
import { NextResponse } from "next/server";

export const dynamic = "force-static";
export const revalidate = 86_400;

export function GET(): NextResponse {
  return NextResponse.json(MCP_SERVER_CARD, {
    headers: {
      "Cache-Control": "public, max-age=3600",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
