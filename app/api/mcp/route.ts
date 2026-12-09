import {
  dispatchPublicMcp,
} from "@/lib/agent/public-mcp";
import {
  publicMcpRateLimitMax,
  takePublicMcpRateLimit,
} from "@/lib/agent/public-mcp-rate-limit";
import { getClientIp } from "@/lib/rate-limiter-edge";
import { NextRequest, NextResponse } from "next/server";

export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 32_768;

const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept, Mcp-Protocol-Version",
  "Access-Control-Max-Age": "86400",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

function json(body: unknown, status: number, extra?: Record<string, string>): NextResponse {
  return NextResponse.json(body, { status, headers: { ...CORS, ...extra } });
}

function acceptsJson(accept: string | null): boolean {
  if (!accept) return true;
  const value = accept.toLowerCase();
  return (
    value.includes("application/json") ||
    value.includes("text/event-stream") ||
    value.includes("*/*")
  );
}

/**
 * Stops once the body exceeds maxBytes of UTF-8. A declared Content-Length
 * over the cap is rejected before any byte is buffered.
 */
async function readBodyWithinLimit(req: NextRequest, maxBytes: number): Promise<string | null> {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  const reader = req.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function wantsEventStreamOnly(accept: string | null): boolean {
  if (!accept) return false;
  const value = accept.toLowerCase();
  const jsonOk = value.includes("application/json") || value.includes("*/*");
  return value.includes("text/event-stream") && !jsonOk;
}

export function OPTIONS(): NextResponse {
  return new NextResponse(null, { status: 204, headers: CORS });
}

export function GET(): NextResponse {
  return json(
    {
      jsonrpc: "2.0",
      id: null,
      error: {
        code: -32600,
        message: "This server is stateless. Send JSON-RPC requests with POST.",
      },
    },
    405,
    { Allow: "POST, OPTIONS" },
  );
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  if (!acceptsJson(req.headers.get("accept"))) {
    return json(
      {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32600,
          message: "Accept must include application/json or text/event-stream.",
        },
      },
      406,
    );
  }

  const limit = takePublicMcpRateLimit(getClientIp(req));
  if (!limit.ok) {
    return json(
      { error: "Too many requests. Please try again later." },
      429,
      {
        "Retry-After": String(limit.retryAfterSec),
        "X-RateLimit-Limit": String(publicMcpRateLimitMax()),
        "X-RateLimit-Remaining": "0",
      },
    );
  }

  const raw = await readBodyWithinLimit(req, MAX_BODY_BYTES);
  if (raw === null) {
    return json(
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request body is too large." } },
      413,
    );
  }

  let message: unknown;
  try {
    message = raw ? JSON.parse(raw) : null;
  } catch {
    return json(
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error." } },
      200,
    );
  }

  const result = dispatchPublicMcp(message);
  if (result.status === 202 || result.body == null) {
    return new NextResponse(null, { status: 202, headers: CORS });
  }

  if (wantsEventStreamOnly(req.headers.get("accept"))) {
    const payload = `event: message\ndata: ${JSON.stringify(result.body)}\n\n`;
    return new NextResponse(payload, {
      status: result.status,
      headers: { ...CORS, "Content-Type": "text/event-stream; charset=utf-8" },
    });
  }

  return json(result.body, result.status, {
    "X-RateLimit-Limit": String(publicMcpRateLimitMax()),
    "X-RateLimit-Remaining": String(limit.remaining),
  });
}
