/**
 * Founder ruling 17/12/2026: every client-facing event on a job is recorded in
 * an append-only chain of custody, starting with the first introduction and
 * authority form sent to the client.
 *
 * This module only ever CREATES rows; there is no update or delete path, and
 * the database trigger in migration 20261217230000_auto_authority_form refuses
 * both. contentSha256 is the SHA-256 of exactly what was sent (the email HTML,
 * the released report bytes), so the record can later prove what the client
 * received. A failed write is logged and never breaks the action it records.
 */
import { createHash } from "crypto";
import { prisma } from "@/lib/prisma";

export type CommsEventKind =
  | "INTRO_AND_AUTHORITY_SENT"
  | "AUTHORITY_FORM_SENT"
  | "AUTHORITY_FORM_VIEWED"
  | "AUTHORITY_FORM_SIGNED"
  | "REMINDER_SENT"
  | "DEPOSIT_PAID"
  | "READY_TO_BOOK"
  | "BOOKING_OVERRIDE"
  | "BOOKING_CONFIRMED"
  | "REPORT_RELEASED";

export type CommsChannel = "EMAIL" | "PORTAL" | "SYSTEM" | "IN_APP";

export function sha256Hex(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

export async function recordCommsEvent(input: {
  reportId: string;
  workspaceId?: string | null;
  kind: CommsEventKind;
  channel: CommsChannel;
  /** The staff user who acted; omit for the client or the system. */
  actorUserId?: string | null;
  actorKind?: "client" | "system" | "staff";
  summary: string;
  /** What was sent, hashed here. Omit when nothing was sent (e.g. a view). */
  content?: string | Uint8Array | null;
}): Promise<void> {
  try {
    let workspaceId = input.workspaceId;
    if (workspaceId === undefined) {
      const report = await prisma.report.findUnique({
        where: { id: input.reportId },
        select: { workspaceId: true },
      });
      workspaceId = report?.workspaceId ?? null;
    }
    await prisma.jobCommsEvent.create({
      data: {
        reportId: input.reportId,
        workspaceId,
        kind: input.kind,
        channel: input.channel,
        actorUserId: input.actorUserId ?? null,
        actorKind: input.actorKind ?? (input.actorUserId ? "staff" : "system"),
        summary: input.summary.slice(0, 500),
        contentSha256:
          input.content == null ? null : sha256Hex(input.content),
      },
    });
  } catch (err) {
    console.error("[comms-chain] failed to record event:", input.kind, err);
  }
}

/** The job's chain, oldest first. Callers must have checked access to the job. */
export async function listCommsEvents(reportId: string) {
  return prisma.jobCommsEvent.findMany({
    where: { reportId },
    orderBy: { occurredAt: "asc" },
    take: 500,
    select: {
      id: true,
      kind: true,
      channel: true,
      actorKind: true,
      actorUserId: true,
      summary: true,
      contentSha256: true,
      occurredAt: true,
    },
  });
}
