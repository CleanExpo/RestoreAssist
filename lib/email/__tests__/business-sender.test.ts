/**
 * Founder 17/12/2026 — customer email from the business's own mailbox.
 *
 * Holds sendCustomerEmail to:
 *   - a connected mailbox sends through that mailbox, from its own address;
 *   - a revoked mailbox is marked NEEDS_RECONNECT and the email still goes out
 *     through the platform sender (visible fallback, not silent);
 *   - an unconfirmed mailbox send is never re-sent through the platform;
 *   - settings are read for the organisation the caller passes, and another
 *     organisation's connected mailbox is never used.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const findUnique = vi.fn();
const updateMany = vi.fn();
const platformSend = vi.fn();
const sendViaGmail = vi.fn();
const sendViaMicrosoftGraph = vi.fn();
const refreshMailboxToken = vi.fn();

vi.mock("@/lib/prisma", () => ({
  prisma: {
    businessEmailSender: {
      findUnique: (...a: unknown[]) => findUnique(...a),
      updateMany: (...a: unknown[]) => updateMany(...a),
      upsert: vi.fn(),
    },
  },
}));
vi.mock("@/lib/email/send-transactional", () => ({
  sendTransactionalEmail: (...a: unknown[]) => platformSend(...a),
}));
vi.mock("@/lib/email/email-connection-tokens", () => ({
  decryptStoredToken: (v: string) => v.replace(/^enc:/, ""),
  encryptTokenForStorage: (v: string) => `enc:${v}`,
}));
vi.mock("@/lib/email/business-mailbox", async (orig) => {
  const real = await orig<typeof import("@/lib/email/business-mailbox")>();
  return {
    ...real,
    sendViaGmail: (...a: unknown[]) => sendViaGmail(...a),
    sendViaMicrosoftGraph: (...a: unknown[]) => sendViaMicrosoftGraph(...a),
    refreshMailboxToken: (...a: unknown[]) => refreshMailboxToken(...a),
  };
});

import { sendCustomerEmail } from "../business-sender";
import { MailboxSendError } from "../business-mailbox";

const ORG_A = "org-a";
const ORG_B = "org-b";

const rows: Record<string, Record<string, unknown>> = {
  [ORG_A]: {
    displayName: "Firm A Restoration",
    businessEmail: "office@firm-a.example",
    replyTo: null,
    mode: "GOOGLE",
    status: "CONNECTED",
    connectedEmail: "office@firm-a.example",
    lastError: null,
    lastErrorAt: null,
    accessToken: "enc:access-a",
    refreshToken: "enc:refresh-a",
    tokenExpiresAt: new Date(Date.now() + 3600_000),
  },
  [ORG_B]: {
    displayName: "Firm B",
    businessEmail: "office@firm-b.example",
    replyTo: null,
    mode: "PLATFORM",
    status: "NOT_CONNECTED",
    connectedEmail: null,
    lastError: null,
    lastErrorAt: null,
    accessToken: null,
    refreshToken: null,
    tokenExpiresAt: null,
  },
};

const base = {
  to: "customer@example.com",
  subject: "Your report",
  html: "<p>Hi</p>",
};

beforeEach(() => {
  vi.clearAllMocks();
  process.env.SENDER_EMAIL = "noreply@restoreassist.example";
  findUnique.mockImplementation(async ({ where }: { where: { organizationId: string } }) =>
    rows[where.organizationId] ? { ...rows[where.organizationId] } : null,
  );
  updateMany.mockResolvedValue({ count: 1 });
  platformSend.mockResolvedValue({ data: { id: "mt-1" }, error: null });
  sendViaGmail.mockResolvedValue("gmail:abc");
});

describe("sendCustomerEmail", () => {
  it("sends through the connected mailbox from the business's own address", async () => {
    const res = await sendCustomerEmail({ ...base, organizationId: ORG_A });
    expect(res.channel).toBe("business_mailbox");
    expect(res.fromAddress).toBe("office@firm-a.example");
    expect(res.data).toEqual({ id: "gmail:abc" });
    expect(sendViaGmail).toHaveBeenCalledTimes(1);
    expect(sendViaGmail.mock.calls[0][0]).toBe("access-a");
    expect(platformSend).not.toHaveBeenCalled();
  });

  it("reads settings only for the organisation it is given", async () => {
    const res = await sendCustomerEmail({ ...base, organizationId: ORG_B });
    expect(findUnique).toHaveBeenCalledTimes(1);
    expect(findUnique.mock.calls[0][0].where).toEqual({ organizationId: ORG_B });
    // Firm B has no mailbox: Firm A's connected mailbox must never be used.
    expect(sendViaGmail).not.toHaveBeenCalled();
    expect(res.channel).toBe("platform");
    const sent = platformSend.mock.calls[0][0];
    expect(sent.from).toBe("Firm B via RestoreAssist <noreply@restoreassist.example>");
    expect(sent.replyTo).toBe("office@firm-b.example");
  });

  it("marks a revoked mailbox for reconnecting and falls back to the platform sender", async () => {
    sendViaGmail.mockRejectedValue(
      new MailboxSendError("auth", "Google says the connection was revoked."),
    );
    const res = await sendCustomerEmail({ ...base, organizationId: ORG_A });
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(updateMany.mock.calls[0][0].where).toEqual({ organizationId: ORG_A });
    expect(updateMany.mock.calls[0][0].data.status).toBe("NEEDS_RECONNECT");
    expect(res.channel).toBe("platform");
    expect(res.fallbackReason).toMatch(/revoked/);
    expect(platformSend).toHaveBeenCalledTimes(1);
    expect(platformSend.mock.calls[0][0].replyTo).toBe("office@firm-a.example");
  });

  it("never sends a second copy when the mailbox send is unconfirmed", async () => {
    sendViaGmail.mockRejectedValue(new MailboxSendError("ambiguous", "Timed out."));
    const res = await sendCustomerEmail({ ...base, organizationId: ORG_A });
    expect(res.error?.name).toBe("mailbox_send_unconfirmed");
    expect(platformSend).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("refreshes an expired token and stores the new one encrypted", async () => {
    findUnique.mockResolvedValueOnce({
      ...rows[ORG_A],
      tokenExpiresAt: new Date(Date.now() - 1000),
    });
    refreshMailboxToken.mockResolvedValue({
      accessToken: "access-new",
      refreshToken: null,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const res = await sendCustomerEmail({ ...base, organizationId: ORG_A });
    expect(refreshMailboxToken).toHaveBeenCalledWith("GOOGLE", "refresh-a");
    expect(updateMany.mock.calls[0][0].data.accessToken).toBe("enc:access-new");
    expect(sendViaGmail.mock.calls[0][0]).toBe("access-new");
    expect(res.channel).toBe("business_mailbox");
  });

  it("still sends through the platform when the settings read fails", async () => {
    findUnique.mockRejectedValueOnce(new Error("db down"));
    const res = await sendCustomerEmail({
      ...base,
      organizationId: ORG_A,
      fallbackDisplayName: "Firm A",
      fallbackReplyTo: "owner@firm-a.example",
    });
    expect(res.channel).toBe("platform");
    expect(platformSend.mock.calls[0][0].replyTo).toBe("owner@firm-a.example");
  });

  it("strips header-breaking characters from the display name", async () => {
    findUnique.mockResolvedValueOnce({
      ...rows[ORG_B],
      displayName: 'Evil "Co"\r\nBcc: x@y.z <a>',
    });
    await sendCustomerEmail({ ...base, organizationId: ORG_B });
    const from: string = platformSend.mock.calls[0][0].from;
    expect(from).not.toMatch(/[\r\n]/);
    expect(from.startsWith("Evil CoBcc: x@y.z a via RestoreAssist <")).toBe(true);
  });
});
