import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { apiError } from "@/lib/api-errors";
import { POST as syncInvoice } from "../sync/route";

/**
 * POST /api/invoices/[id]/retry-sync - try a failed sync again.
 *
 * The sync itself, now, with all its checks and its answer. It used to put the
 * invoice on a list nothing works through, and say that it was queued.
 */
export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return apiError(request, { code: "UNAUTHORIZED", message: "Unauthorized", status: 401 });
  }
  return syncInvoice(request, context);
}
