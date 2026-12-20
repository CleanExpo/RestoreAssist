/**
 * D-05 (audit 2026-12-21) — an invoice email must never carry a public link
 * whose token was not saved.
 *
 * The send route minted a new publicToken, emailed it, and only THEN wrote it
 * inside the post-send transaction. If that write failed, the client held a
 * link that answered "Invoice not found", and a retry minted a different
 * token. The fix saves the token first and only then sends.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/auth/redact-money");

const order: string[] = [];
const persistedTokens: string[] = [];
const emailedHtml: string[] = [];

const invoiceUpdate = vi.fn();
const transaction = vi.fn();
const sendTransactionalEmail = vi.fn();

vi.mock("next-auth", () => ({
  getServerSession: async () => ({ user: { id: "user_1" } }),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/idempotency", () => ({
  withIdempotency: async (
    _req: NextRequest,
    _scope: string,
    handler: () => Promise<Response>,
  ) => handler(),
}));
vi.mock("@/lib/email/resolve-platform-config", () => ({
  isEmailServiceConfigured: () => true,
}));
vi.mock("@/lib/email/send-transactional", () => ({
  sendTransactionalEmail: (...args: unknown[]) =>
    sendTransactionalEmail(...args),
}));
vi.mock("@/lib/email", () => ({
  getFromEmail: () => "invoices@example.com",
  withEmailTimeout: <T>(p: Promise<T>) => p,
}));
vi.mock("@/lib/invoices/public-token", () => ({
  mintPublicToken: () => ({
    token: "tok_new_never_seen_before",
    expiresAt: new Date("2027-03-21T00:00:00Z"),
    rotatedAt: new Date("2026-12-21T00:00:00Z"),
  }),
}));
vi.mock("@/lib/invoices/email-templates", () => ({
  generateInvoiceSentEmail: (data: { publicToken: string }) =>
    `<a href="https://restoreassist.app/invoices/public/${data.publicToken}">View</a>`,
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    invoice: {
      findUnique: async () => ({
        id: "invoice_1",
        userId: "user_1",
        status: "DRAFT",
        invoiceNumber: "INV-0001",
        invoiceDate: new Date("2026-12-20T00:00:00Z"),
        dueDate: new Date("2027-01-03T00:00:00Z"),
        totalIncGST: 110_000,
        amountDue: 110_000,
        customerName: "Fictional Client Pty Ltd",
        customerEmail: "client@example.com",
        publicToken: null,
        publicTokenExpiresAt: null,
        lineItems: [],
        user: {
          name: "Test Owner",
          email: "owner@example.com",
          businessName: "Fictional Restorations",
          businessEmail: null,
          businessPhone: null,
          organizationId: null,
        },
      }),
      update: (...args: unknown[]) => invoiceUpdate(...args),
    },
    invoiceEmail: { create: vi.fn(() => "invoiceEmail.create") },
    invoiceAuditLog: { create: vi.fn(() => "invoiceAuditLog.create") },
    $transaction: (...args: unknown[]) => transaction(...args),
  },
}));

import { POST } from "../route";

const params = { params: Promise.resolve({ id: "invoice_1" }) };
const send = () =>
  POST(
    new NextRequest("http://localhost/api/invoices/invoice_1/send", {
      method: "POST",
    }),
    params,
  );

beforeEach(() => {
  vi.clearAllMocks();
  order.length = 0;
  persistedTokens.length = 0;
  emailedHtml.length = 0;
  // prisma.invoice.update returns a lazy operation, as Prisma does: awaiting
  // it alone writes it; passing it to $transaction([...]) writes it only if
  // the whole transaction commits.
  invoiceUpdate.mockImplementation(
    (args: { data: { publicToken?: string } }) => {
      const commit = () => {
        order.push("persist");
        if (args.data.publicToken) persistedTokens.push(args.data.publicToken);
      };
      return {
        commit,
        then(resolve: (v: unknown) => void, reject: (e: unknown) => void) {
          try {
            commit();
            resolve({ id: "invoice_1" });
          } catch (e) {
            reject(e);
          }
        },
      };
    },
  );
  sendTransactionalEmail.mockImplementation(async (msg: { html: string }) => {
    order.push("send");
    emailedHtml.push(msg.html);
    return { data: { id: "email_1" }, error: null };
  });
  transaction.mockImplementation(
    async (ops: Array<{ commit?: () => void }>) => {
      order.push("transaction");
      for (const op of ops) op?.commit?.();
      return ops;
    },
  );
});

describe("D-05 — persist the public token before sending the invoice email", () => {
  it("saves a newly minted token before the email goes out", async () => {
    const res = await send();
    expect(res.status).toBe(200);
    expect(order.indexOf("persist")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("persist")).toBeLessThan(order.indexOf("send"));
    expect(persistedTokens).toContain("tok_new_never_seen_before");
  });

  it("the emailed link still resolves when the post-send bookkeeping fails", async () => {
    // The post-send transaction fails, so nothing inside it is written.
    transaction.mockRejectedValueOnce(new Error("db write failed"));
    await send();
    expect(emailedHtml).toHaveLength(1);
    const linked = /invoices\/public\/([^"]+)/.exec(emailedHtml[0])?.[1];
    expect(linked).toBe("tok_new_never_seen_before");
    expect(persistedTokens).toContain(linked);
  });

  it("sends nothing when the token cannot be saved", async () => {
    invoiceUpdate.mockImplementationOnce(() =>
      Promise.reject(new Error("db down")),
    );
    const res = await send();
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(sendTransactionalEmail).not.toHaveBeenCalled();
  });
});
