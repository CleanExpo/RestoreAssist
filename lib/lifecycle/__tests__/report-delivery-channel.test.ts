/**
 * Founder 17/12/2026: the report "sent" record says which mailbox sent it, so
 * the owner can tell a business-mailbox send from a platform send, and a
 * bounce webhook can find the row by the provider's message id.
 */
import { describe, expect, it, vi } from "vitest";
import { recordReportSent } from "../report-delivery";

function fakeTx() {
  const emailAuditCreate = vi.fn(async () => ({ id: "audit-1" }));
  const auditLogCreate = vi.fn(async () => ({ id: "log-1" }));
  return {
    tx: { emailAudit: { create: emailAuditCreate }, auditLog: { create: auditLogCreate } },
    emailAuditCreate,
    auditLogCreate,
  };
}

describe("recordReportSent channel", () => {
  it("records a business-mailbox send with its from address and message id", async () => {
    const { tx, emailAuditCreate, auditLogCreate } = fakeTx();
    await recordReportSent(tx as never, {
      reportId: "r1",
      inspectionId: "i1",
      userId: "u1",
      recipient: "c@example.com",
      providerMessageId: "gmail:abc",
      sentVia: "business_mailbox",
      fromAddress: "office@firm.example",
    });
    expect(emailAuditCreate.mock.calls[0][0].data).toMatchObject({
      channel: "business_mailbox",
      fromAddress: "office@firm.example",
      providerMessageId: "gmail:abc",
    });
    const changes = JSON.parse(auditLogCreate.mock.calls[0][0].data.changes);
    expect(changes).toMatchObject({ channel: "email", sentVia: "business_mailbox" });
  });

  it("defaults older callers to the platform channel", async () => {
    const { tx, emailAuditCreate } = fakeTx();
    await recordReportSent(tx as never, {
      reportId: "r1",
      inspectionId: "i1",
      userId: "u1",
      recipient: "c@example.com",
      providerMessageId: null,
    });
    expect(emailAuditCreate.mock.calls[0][0].data.channel).toBe("platform");
  });
});
