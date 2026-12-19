import { parseAccept, qualityFor } from "@/lib/agent/accept-header";
import {
  dispatchPublicMcp,
  isSupportedProtocol,
  MCP_PROTOCOL_VERSIONS,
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

/** The reply format the caller ranks highest, JSON on a tie, or null when it accepts neither. */
function replyFormat(accept: string | null): "json" | "event-stream" | null {
  if (!accept) return "json";
  const items = parseAccept(accept);
  const jsonQuality = qualityFor(items, "application/json");
  const streamQuality = qualityFor(items, "text/event-stream");
  if (jsonQuality <= 0 && streamQuality <= 0) return null;
  return jsonQuality >= streamQuality ? "json" : "event-stream";
}

/**
 * Stops once the body exceeds maxBytes of UTF-8. A declared Content-Length
 * over the cap is rejected before any byte is buffered.
 */
async function readBodyWithinLimit(req: NextRequest, maxBytes: number): Promise<Uint8Array | null> {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  const reader = req.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      // The answer is 413 whether or not the sender's stream closes cleanly.
      await reader.cancel().catch(() => undefined);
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
  return bytes;
}

/**
 * The address one visitor's budget is kept under. DigitalOcean App Platform is
 * reported to end X-Forwarded-For with its own edge address, which many visitors
 * share, and to set DO-Connecting-IP to the visitor, replacing a value the caller
 * sends (github.com/buzzdrop/buzzdrop/issues/377; not yet measured on our own
 * deployment). On a host that does not set it a caller could vary it to get more budget for
 * these public facts; the proxy's baseline limit does not read it and still
 * applies.
 */
function visitorAddress(req: NextRequest): string {
  return req.headers.get("do-connecting-ip")?.trim() || getClientIp(req);
}

/** A JSON-RPC reply in the format the caller accepts. */
function rpcReply(
  format: "json" | "event-stream",
  body: unknown,
  status: number,
  extra: Record<string, string>,
): NextResponse {
  if (format === "json") return json(body, status, extra);
  return new NextResponse(`event: message\ndata: ${JSON.stringify(body)}\n\n`, {
    status,
    headers: { ...CORS, ...extra, "Content-Type": "text/event-stream; charset=utf-8" },
  });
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
  const format = replyFormat(req.headers.get("accept"));
  if (!format) {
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

  const limit = takePublicMcpRateLimit(visitorAddress(req));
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

  let raw: Uint8Array | null;
  try {
    raw = await readBodyWithinLimit(req, MAX_BODY_BYTES);
  } catch {
    // An upload that was cut off. There is no message to answer.
    return json(
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "The request body could not be read." },
      },
      400,
    );
  }
  if (raw === null) {
    return json(
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request body is too large." } },
      413,
    );
  }

  const budget = {
    "X-RateLimit-Limit": String(publicMcpRateLimitMax()),
    "X-RateLimit-Remaining": String(limit.remaining),
  };

  let message: unknown;
  try {
    // fatal: bytes that are not UTF-8 are a parse error, not silent replacements.
    message = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  } catch {
    return rpcReply(
      format,
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error." } },
      400,
      budget,
    );
  }

  // A request without the header is an older client and is allowed. A 400 with
  // an ordinary error tells a client on a newer revision to use initialize,
  // which settles the version in its body and so is never refused here.
  const version = req.headers.get("mcp-protocol-version");
  const isInitialize = (message as { method?: unknown } | null)?.method === "initialize";
  if (version !== null && !isInitialize && !isSupportedProtocol(version)) {
    return json(
      {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32600,
          message: `Unsupported MCP-Protocol-Version. Send initialize with one of: ${MCP_PROTOCOL_VERSIONS.join(", ")}.`,
        },
      },
      400,
      budget,
    );
  }

  const result = dispatchPublicMcp(message);
  if (result.status === 202 || result.body == null) {
    return new NextResponse(null, { status: 202, headers: CORS });
  }
  return rpcReply(format, result.body, result.status, budget);
}
