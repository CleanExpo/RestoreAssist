/**
 * RA-6966 — POST /api/authority-forms/[id]/send-signature-request IDOR.
 *
 * The read (findUnique) and the mutation (update) both keyed only by the
 * client-supplied `signatureId`, ignoring the `formId` (instanceId) in the
 * URL. A caller with access to one form (form-1) could pass a foreign
 * signatureId belonging to another tenant's form (form-2) and the route
 * would happily mint a signature-request token, flip
 * signatureRequestSent=true, and email the token to the OTHER tenant's
 * signatory — all authorised only by the caller's ownership of form-1.
 *
 * Fix scopes both the read and the write by `{ id: signatureId, instanceId:
 * formId }` — a findFirst for the read (404 if null) and an updateMany for
 * the write (404 on count===0). Mirrors the sibling fix at
 * app/api/authority-forms/[id]/signatures/route.ts (RA-6961).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const getServerSession = vi.fn();
const withIdempotency = vi.fn();
const instanceFindUnique = vi.fn();
const instanceUpdate = vi.fn();
const instanceUpdateMany = vi.fn();
const signatureFindFirst = vi.fn();
const signatureUpdateMany = vi.fn();
const emailSend = vi.fn();

vi.mock("@/lib/auth/own-records", () =>
  import("@/lib/auth/__tests__/helpers/own-records-current-member"),
);
vi.mock("next-auth", () => ({
  getServerSession: (...args: unknown[]) => getServerSession(...args),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/idempotency", () => ({
  withIdempotency: (...args: unknown[]) => withIdempotency(...args),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    authorityFormInstance: {
      findUnique: (...args: unknown[]) => instanceFindUnique(...args),
      update: (...args: unknown[]) => instanceUpdate(...args),
      updateMany: (...args: unknown[]) => instanceUpdateMany(...args),
    },
    authorityFormSignature: {
      findFirst: (...args: unknown[]) => signatureFindFirst(...args),
      updateMany: (...args: unknown[]) => signatureUpdateMany(...args),
    },
  },
}));
vi.mock("@/lib/email/send-transactional", () => ({
  EMAIL_SEND_TIMEOUT_MS: 10_000,
  sendTransactionalEmail: (...args: unknown[]) => emailSend(...args),
}));

import { POST } from "../route";

function makeRequest(body: Record<string, unknown>) {
  return new NextRequest(
    "http://localhost/api/authority-forms/form-1/send-signature-request",
    {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json" },
    },
  );
}
const params = () => ({ params: Promise.resolve({ id: "form-1" }) });

const ownedForm = {
  id: "form-1",
  status: "PENDING_SIGNATURES",
  clientName: "Client One",
  clientAddress: "1 Test St",
  companyName: "RestoreAssist",
  template: { name: "Authority to Commence Work" },
  report: {
    userId: "user-1",
    assignedManagerId: null,
    assignedAdminId: null,
  },
};

beforeEach(() => {
  process.env.MAILTRAP_API_KEY = "test-key";
  process.env.SENDER_EMAIL = "support@restoreassist.app";
  getServerSession.mockReset();
  withIdempotency.mockReset();
  instanceFindUnique.mockReset();
  instanceUpdate.mockReset();
  instanceUpdateMany.mockReset();
  signatureFindFirst.mockReset();
  signatureUpdateMany.mockReset();
  emailSend.mockReset();

  getServerSession.mockResolvedValue({ user: { id: "user-1" } });
  withIdempotency.mockImplementation(
    async (
      req: Request,
      _userId: string,
      fn: (rawBody: string) => Promise<Response>,
    ) => fn(await req.text()),
  );
  instanceFindUnique.mockResolvedValue(ownedForm);
  emailSend.mockResolvedValue({ data: { id: "email-1" }, error: null });
});

describe("POST /api/authority-forms/[id]/send-signature-request", () => {
  it("sends a signature request for a signature that belongs to the caller's form", async () => {
    const ownSignature = {
      id: "sig-1",
      instanceId: "form-1",
      signatoryName: "Jane Client",
      signatoryEmail: "jane@example.com",
      signedAt: null,
    };
    signatureFindFirst.mockResolvedValueOnce(ownSignature);
    signatureUpdateMany.mockResolvedValueOnce({ count: 1 });

    const res = await POST(makeRequest({ signatureId: "sig-1" }), params());
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.success).toBe(true);

    expect(signatureFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "sig-1", instanceId: "form-1" },
      }),
    );
    expect(signatureUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "sig-1",
          instanceId: "form-1",
          signedAt: null,
          // RA-8589: the write is conditional on the email and token read.
          signatoryEmail: "jane@example.com",
          signatureRequestToken: null,
          instance: { status: { notIn: ["CANCELLED", "COMPLETED"] } },
        },
      }),
    );
    expect(emailSend).toHaveBeenCalledTimes(1);
    expect(emailSend.mock.calls[0][0]).toMatchObject({
      to: "jane@example.com",
    });
  });

  it("RA-6966: a signatureId belonging to another tenant's form returns 404, mutates nothing, and sends no email", async () => {
    // The signature exists in the DB, but its instanceId is "form-2" — a
    // different form than the one the caller owns ("form-1"). The scoped
    // findFirst must return null (Prisma's compound where excludes it).
    signatureFindFirst.mockResolvedValueOnce(null);

    const res = await POST(
      makeRequest({ signatureId: "sig-belongs-to-form-2" }),
      params(),
    );
    const json = await res.json();

    expect(res.status).toBe(404);
    expect(json.error.code).toBe("NOT_FOUND");

    // The read itself was scoped to the caller's form.
    expect(signatureFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "sig-belongs-to-form-2", instanceId: "form-1" },
      }),
    );

    // Nothing downstream ran: no token mutation, no status write, no email.
    expect(signatureUpdateMany).not.toHaveBeenCalled();
    expect(instanceUpdate).not.toHaveBeenCalled();
    expect(emailSend).not.toHaveBeenCalled();
  });

  it("defence in depth: a zero-count updateMany (race between read and write) also 404s and sends no email", async () => {
    const ownSignature = {
      id: "sig-1",
      instanceId: "form-1",
      signatoryName: "Jane Client",
      signatoryEmail: "jane@example.com",
      signedAt: null,
    };
    signatureFindFirst.mockResolvedValueOnce(ownSignature);
    signatureUpdateMany.mockResolvedValueOnce({ count: 0 });

    const res = await POST(makeRequest({ signatureId: "sig-1" }), params());
    const json = await res.json();

    expect(res.status).toBe(404);
    expect(json.error.code).toBe("NOT_FOUND");
    expect(emailSend).not.toHaveBeenCalled();
  });

  // RA-8589: the send route and the signatory PATCH both write the email and
  // token of one slot. updateMany here behaves like the database: it matches
  // the where against the CURRENT row, so a correction or cancellation that
  // lands between the read and the write is seen, as it is in production.
  function fakeSlotDb(current: {
    signatoryEmail: string;
    signatureRequestToken: string | null;
  }) {
    const row = {
      id: "sig-1",
      instanceId: "form-1",
      signedAt: null,
      ...current,
    };
    signatureUpdateMany.mockImplementation(
      async ({
        where,
        data,
      }: {
        where: Record<string, unknown>;
        data: Record<string, unknown>;
      }) => {
        const matches =
          (where.signatoryEmail === undefined ||
            where.signatoryEmail === row.signatoryEmail) &&
          (where.signatureRequestToken === undefined ||
            where.signatureRequestToken === row.signatureRequestToken);
        if (!matches) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      },
    );
    return row;
  }

  it("RA-8589: an email correction that lands after the read gets no live link at the old address", async () => {
    const read = {
      id: "sig-1",
      instanceId: "form-1",
      signatoryName: "Jane Client",
      signatoryEmail: "wrong@example.com",
      signatureRequestToken: null,
      signedAt: null,
    };
    const row = fakeSlotDb({
      signatoryEmail: "wrong@example.com",
      signatureRequestToken: null,
    });
    signatureFindFirst
      .mockImplementationOnce(async () => {
        // The staff correction commits right after this read returns.
        queueMicrotask(() => {
          row.signatoryEmail = "right@example.com";
        });
        return read;
      })
      .mockResolvedValueOnce({ id: "sig-1" });

    const res = await POST(makeRequest({ signatureId: "sig-1" }), params());

    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe("CONFLICT");
    expect(emailSend).not.toHaveBeenCalled();
    expect(row.signatureRequestToken).toBeNull();
    expect(row.signatoryEmail).toBe("right@example.com");
  });

  it("RA-8589: a cancellation that lands after the read is not revived by the resend", async () => {
    const read = {
      id: "sig-1",
      instanceId: "form-1",
      signatoryName: "Jane Client",
      signatoryEmail: "jane@example.com",
      signatureRequestToken: "old-token",
      signedAt: null,
    };
    const row = fakeSlotDb({
      signatoryEmail: "jane@example.com",
      signatureRequestToken: "old-token",
    });
    signatureFindFirst
      .mockImplementationOnce(async () => {
        queueMicrotask(() => {
          row.signatureRequestToken = null;
        });
        return read;
      })
      .mockResolvedValueOnce({ id: "sig-1" });

    const res = await POST(makeRequest({ signatureId: "sig-1" }), params());

    expect(res.status).toBe(409);
    expect(emailSend).not.toHaveBeenCalled();
    expect(row.signatureRequestToken).toBeNull();
  });

  it("RA-8589: with no interleaved change the resend still goes to the address it read", async () => {
    const read = {
      id: "sig-1",
      instanceId: "form-1",
      signatoryName: "Jane Client",
      signatoryEmail: "jane@example.com",
      signatureRequestToken: "old-token",
      signedAt: null,
    };
    const row = fakeSlotDb({
      signatoryEmail: "jane@example.com",
      signatureRequestToken: "old-token",
    });
    signatureFindFirst.mockResolvedValueOnce(read);

    const res = await POST(makeRequest({ signatureId: "sig-1" }), params());

    expect(res.status).toBe(200);
    expect(emailSend).toHaveBeenCalledTimes(1);
    expect(emailSend.mock.calls[0][0]).toMatchObject({
      to: "jane@example.com",
    });
    expect(row.signatureRequestToken).not.toBe("old-token");
    expect(row.signatureRequestToken).not.toBeNull();
  });

  it("escapes HTML in tenant-controlled fields before interpolating them into the email body", async () => {
    // Every field below is user/tenant-controlled and reaches the email HTML.
    // Without escaping, the <script>/<img> payloads would render as live
    // markup in a legally-significant client-facing email (HTML injection).
    instanceFindUnique.mockResolvedValueOnce({
      ...ownedForm,
      companyName: '<script>alert("company")</script>',
      clientName: "<img src=x onerror=alert(1)>",
      clientAddress: '"><b>injected</b>',
      template: { name: "<h1>form & name</h1>" },
    });
    signatureFindFirst.mockResolvedValueOnce({
      id: "sig-1",
      instanceId: "form-1",
      signatoryName: "<script>alert('name')</script>",
      signatoryEmail: "jane@example.com",
      signedAt: null,
    });
    signatureUpdateMany.mockResolvedValueOnce({ count: 1 });

    const res = await POST(makeRequest({ signatureId: "sig-1" }), params());
    expect(res.status).toBe(200);

    expect(emailSend).toHaveBeenCalledTimes(1);
    const html = (emailSend.mock.calls[0][0] as { html: string }).html;

    // No raw payload markup survived into the body.
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("<b>injected</b>");
    expect(html).not.toContain("<h1>form & name</h1>");

    // The payloads are present, but entity-escaped.
    expect(html).toContain(
      "&lt;script&gt;alert(&quot;company&quot;)&lt;/script&gt;",
    );
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("&quot;&gt;&lt;b&gt;injected&lt;/b&gt;");
    expect(html).toContain("&lt;h1&gt;form &amp; name&lt;/h1&gt;");
    expect(html).toContain(
      "&lt;script&gt;alert(&#039;name&#039;)&lt;/script&gt;",
    );
  });

  it("403 when the caller has no relationship to the form", async () => {
    instanceFindUnique.mockResolvedValueOnce({
      ...ownedForm,
      report: {
        userId: "someone-else",
        assignedManagerId: null,
        assignedAdminId: null,
      },
    });

    const res = await POST(makeRequest({ signatureId: "sig-1" }), params());

    expect(res.status).toBe(403);
    expect(signatureFindFirst).not.toHaveBeenCalled();
    expect(emailSend).not.toHaveBeenCalled();
  });

  it("RA-8400: a cancelled form issues no signing link and sends no email", async () => {
    instanceFindUnique.mockResolvedValue({ ...ownedForm, status: "CANCELLED" });
    const res = await POST(makeRequest({ signatureId: "sig-1" }), params());
    expect(res.status).toBe(409);
    expect(signatureUpdateMany).not.toHaveBeenCalled();
    expect(emailSend).not.toHaveBeenCalled();
  });

  it("RA-8400: the status move is conditional on DRAFT, so a cancel after the read is not reopened", async () => {
    instanceFindUnique.mockResolvedValue({ ...ownedForm, status: "DRAFT" });
    signatureFindFirst.mockResolvedValue({
      id: "sig-1",
      instanceId: "form-1",
      signatoryName: "Jane Client",
      signatoryEmail: "jane@example.com",
      signedAt: null,
    });
    signatureUpdateMany.mockResolvedValue({ count: 1 });
    await POST(makeRequest({ signatureId: "sig-1" }), params());
    expect(instanceUpdate).not.toHaveBeenCalled();
    expect(instanceUpdateMany).toHaveBeenCalledWith({
      where: { id: "form-1", status: "DRAFT" },
      data: { status: "PENDING_SIGNATURES" },
    });
  });
});
