/**
 * POST /api/webhooks/mailtrap — bounces for platform-sent customer email
 * (founder 17/12/2026, gap sweep item 10).
 *
 * Unsigned or wrongly signed requests change nothing; with no secret set the
 * route refuses everything. A signed bounce marks the report email failed,
 * writes a REPORT_EMAIL_FAILED audit row once (a repeat webhook is a no-op),
 * and marks a bounced invoice email. A soft bounce is ignored.
 */
import { createHmac } from "crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const emailAuditFindMany = vi.fn();
const emailAuditUpdateMany = vi.fn();
const inspectionFindFirst = vi.fn();
const auditLogCreate = vi.fn();
const invoiceEmailFindMany = vi.fn();
const invoiceEmailUpdateMany = vi.fn();
const invoiceAuditLogCreate = vi.fn();

vi.mock("@/lib/prisma", () => ({
  prisma: {
    emailAudit: {
      findMany: (...a: unknown[]) => emailAuditFindMany(...a),
      updateMany: (...a: unknown[]) => emailAuditUpdateMany(...a),
    },
    inspection: { findFirst: (...a: unknown[]) => inspectionFindFirst(...a) },
    auditLog: { create: (...a: unknown[]) => auditLogCreate(...a) },
    invoiceEmail: {
      findMany: (...a: unknown[]) => invoiceEmailFindMany(...a),
      updateMany: (...a: unknown[]) => invoiceEmailUpdateMany(...a),
    },
    invoiceAuditLog: { create: (...a: unknown[]) => invoiceAuditLogCreate(...a) },
  },
}));

import { POST } from "../route";

const SECRET = "0123456789abcdef0123456789abcdef";

function signed(body: string, secret = SECRET) {
  return new NextRequest("https://app.example.test/api/webhooks/mailtrap", {
    method: "POST",
    body,
    headers: {
      "content-type": "application/json",
      "Mailtrap-Signature": createHmac("sha256", secret).update(body).digest("hex"),
    },
  });
}

const bounce = (event: string, messageId = "mt-1") =>
  JSON.stringify({
    events: [
      {
        event,
        message_id: messageId,
        email: "customer@example.com",
        response: "550 5.1.1 mailbox does not exist",
        timestamp: 1_766_000_000,
      },
    ],
  });

let failed: Set<string>;

beforeEach(() => {
  vi.clearAllMocks();
  process.env.MAILTRAP_WEBHOOK_SIGNING_SECRET = SECRET;
  failed = new Set();
  emailAuditFindMany.mockImplementation(async ({ where }: { where: { providerMessageId: string } }) =>
    where.providerMessageId === "mt-1" && !failed.has("audit-1")
      ? [{ id: "audit-1", reportId: "report-1", userId: "user-1" }]
      : [],
  );
  emailAuditUpdateMany.mockImplementation(async ({ where }: { where: { id: string } }) => {
    if (failed.has(where.id)) return { count: 0 };
    failed.add(where.id);
    return { count: 1 };
  });
  inspectionFindFirst.mockResolvedValue({ id: "inspection-1" });
  invoiceEmailFindMany.mockImplementation(async ({ where }: { where: { resendEmailId: string } }) =>
    where.resendEmailId === "mt-inv" ? [{ id: "ie-1", invoiceId: "inv-1" }] : [],
  );
  invoiceEmailUpdateMany.mockResolvedValue({ count: 1 });
});

describe("Mailtrap bounce webhook", () => {
  it("refuses everything when no signing secret is set", async () => {
    delete process.env.MAILTRAP_WEBHOOK_SIGNING_SECRET;
    const res = await POST(signed(bounce("bounce")));
    expect(res.status).toBe(503);
    expect(emailAuditUpdateMany).not.toHaveBeenCalled();
  });

  it("refuses a wrong signature and changes nothing", async () => {
    const res = await POST(signed(bounce("bounce"), "f".repeat(32)));
    expect(res.status).toBe(401);
    expect(emailAuditFindMany).not.toHaveBeenCalled();
  });

  it("marks a bounced report email failed and records it once", async () => {
    const first = await POST(signed(bounce("bounce")));
    expect(first.status).toBe(200);
    expect(emailAuditUpdateMany).toHaveBeenCalledTimes(1);
    const update = emailAuditUpdateMany.mock.calls[0][0];
    expect(update.where).toEqual({ id: "audit-1", failedAt: null });
    expect(update.data.failureReason).toMatch(/^Bounced: 550/);
    expect(auditLogCreate).toHaveBeenCalledTimes(1);
    expect(auditLogCreate.mock.calls[0][0].data).toMatchObject({
      action: "REPORT_EMAIL_FAILED",
      entityId: "report-1",
      inspectionId: "inspection-1",
    });

    // Mailtrap retries the same webhook: nothing more is written.
    await POST(signed(bounce("bounce")));
    expect(auditLogCreate).toHaveBeenCalledTimes(1);
  });

  it("marks a bounced invoice email", async () => {
    await POST(signed(bounce("spam", "mt-inv")));
    expect(invoiceEmailUpdateMany.mock.calls[0][0].where).toEqual({ id: "ie-1", bouncedAt: null });
    expect(invoiceEmailUpdateMany.mock.calls[0][0].data.bounceReason).toMatch(/spam/i);
    expect(invoiceAuditLogCreate.mock.calls[0][0].data).toMatchObject({
      invoiceId: "inv-1",
      action: "email_bounced",
    });
  });

  it("ignores a soft bounce, which Mailtrap retries", async () => {
    const res = await POST(signed(bounce("soft bounce")));
    expect(res.status).toBe(200);
    expect(emailAuditFindMany).not.toHaveBeenCalled();
  });

  it("accepts JSON Lines", async () => {
    const line = JSON.stringify({ event: "reject", message_id: "mt-1", reason: "suppressed" });
    const res = await POST(signed(`${line}\n`));
    expect(res.status).toBe(200);
    expect(emailAuditUpdateMany.mock.calls[0][0].data.failureReason).toMatch(/^Rejected before sending: suppressed/);
  });
});
