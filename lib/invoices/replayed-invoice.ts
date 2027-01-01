import type { NextRequest, NextResponse } from "next/server";
import { apiError } from "@/lib/api-errors";
import { ownRecords } from "@/lib/auth/own-records";
import { prisma } from "@/lib/prisma";

/**
 * A kept answer shows an invoice as it was first made, so it goes only to
 * someone who can open that invoice now.
 */
export async function onlyIfStillReadable(
  request: NextRequest,
  response: NextResponse,
  userId: string,
  name: "invoice" | "variation",
): Promise<NextResponse> {
  if (!response.ok || response.headers.get("Idempotent-Replayed") !== "true") return response;
  const id = (await response.clone().json())?.[name]?.id;
  const readable =
    typeof id === "string" &&
    (await prisma.invoice.findFirst({
      where: { id, ...(await ownRecords(userId)) },
      select: { id: true },
    }));
  return readable
    ? response
    : apiError(request, { code: "NOT_FOUND", message: "Invoice not found", status: 404 });
}
