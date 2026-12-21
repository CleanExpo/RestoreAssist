/**
 * RA-8069: credit-note numbers are unique per owner, and each business draws
 * from its own counter. The route used to number from count(this user's credit
 * notes) + 1 against a platform-wide unique index, so a second business's first
 * credit note took CN-<year>-0001, hit the index and failed.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next-auth", () => ({
  getServerSession: vi.fn().mockResolvedValue({ user: { id: "owner_a" } }),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/idempotency", () => ({
  withIdempotency: async (
    req: NextRequest,
    _userId: string,
    handler: (raw: string) => Promise<Response>,
  ) => handler(await req.text()),
}));

const year = new Date().getFullYear();

const { creditNoteCreate, creditNoteFindMany, seqUpsert, seqUpdate, transaction } = vi.hoisted(
  () => ({
    creditNoteCreate: vi.fn(),
    creditNoteFindMany: vi.fn(),
    seqUpsert: vi.fn(),
    seqUpdate: vi.fn(),
    transaction: vi.fn(),
  }),
);

vi.mock("@/lib/prisma", () => {
  const prisma: any = {
    user: {
      findUnique: vi.fn().mockResolvedValue({ id: "owner_a", role: "ADMIN", organizationId: null }),
    },
    invoice: {
      findFirst: vi.fn().mockResolvedValue({ id: "inv_1", currency: "AUD" }),
    },
    creditNote: { findMany: creditNoteFindMany, create: creditNoteCreate },
    creditNoteSequence: { upsert: seqUpsert, update: seqUpdate },
    $transaction: transaction,
  };
  return { prisma };
});

import { POST } from "../route";

function post() {
  return POST(
    new NextRequest("http://localhost/api/invoices/credit-notes", {
      method: "POST",
      body: JSON.stringify({
        invoiceId: "inv_1",
        reason: "PRICING_ERROR",
        lineItems: [{ description: "Labour", quantity: 1, unitPrice: 1000, gstRate: 10 }],
      }),
      headers: { "content-type": "application/json" },
    }),
  );
}

beforeEach(async () => {
  vi.clearAllMocks();
  const { prisma } = await import("@/lib/prisma");
  transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(prisma));
  // Business A has no credit notes of its own; its counter is new.
  creditNoteFindMany.mockResolvedValue([]);
  seqUpsert.mockResolvedValue({ id: "seq_a", lastNumber: 1 });
  creditNoteCreate.mockImplementation(async ({ data }: any) => ({ id: "cn_1", ...data }));
});

describe("POST /api/invoices/credit-notes: numbering", () => {
  it("issues a business's first credit note as CN-<year>-0001 from its own counter", async () => {
    const res = await post();

    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.creditNote.creditNoteNumber).toBe(`CN-${year}-0001`);
    expect(seqUpsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId_year: { userId: "owner_a", year } } }),
    );
    // Other businesses' numbers are never read.
    for (const [args] of creditNoteFindMany.mock.calls) {
      expect(args.where.creditNoteNumber.in).toBeUndefined();
    }
  });

  it("retries once when the first attempt hits a unique violation", async () => {
    seqUpsert
      .mockResolvedValueOnce({ id: "seq_a", lastNumber: 1 })
      .mockResolvedValueOnce({ id: "seq_a", lastNumber: 2 });
    creditNoteCreate.mockRejectedValueOnce(
      Object.assign(new Error("Unique constraint failed"), { code: "P2002" }),
    );

    const res = await post();

    expect(res.status).toBe(201);
    expect((await res.json()).creditNote.creditNoteNumber).toBe(`CN-${year}-0002`);
    expect(transaction).toHaveBeenCalledTimes(2);
  });
});
