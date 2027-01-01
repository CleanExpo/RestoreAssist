import type { NextRequest } from "next/server";
import { POST as syncInvoice } from "../sync/route";

/**
 * POST /api/invoices/[id]/retry-sync - try a failed sync again.
 *
 * The sync itself, now, with all its checks and its answer. It used to put the
 * invoice on a list nothing works through, and say that it was queued.
 */
export function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  return syncInvoice(request, context);
}
