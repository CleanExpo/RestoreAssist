/**
 * P0-2: credit-note numbers are unique across the whole database. The route
 * numbered from count(this user's credit notes) + 1, so a second business's
 * first credit note took CN-<year>-0001, hit the unique index and failed.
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
const OTHER_BUSINESS_HOLDS = [`CN-${year}-0001`, `CN-${year}-0002`];

const { creditNoteCreate, creditNoteFindMany } = vi.hoisted(() => ({
  creditNoteCreate: vi.fn(),
  creditNoteFindMany: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: {
      findUnique: vi.fn().mockResolvedValue({ id: "owner_a", role: "ADMIN", organizationId: null }),
    },
    invoice: {
      findFirst: vi.fn().mockResolvedValue({ id: "inv_1", currency: "AUD" }),
    },
    creditNote: {
      count: vi.fn().mockResolvedValue(0),
      findMany: creditNoteFindMany,
      create: creditNoteCreate,
    },
  },
}));

import { POST } from "../route";

beforeEach(() => {
  vi.clearAllMocks();
  // Business A has no credit notes; another business already holds 0001 and 0002.
  creditNoteFindMany.mockImplementation(async ({ where }: any) =>
    where.creditNoteNumber?.in
      ? OTHER_BUSINESS_HOLDS.filter((n) => where.creditNoteNumber.in.includes(n)).map(
          (creditNoteNumber) => ({ creditNoteNumber }),
        )
      : [],
  );
  // The unique index, as the database enforces it.
  creditNoteCreate.mockImplementation(async ({ data }: any) => {
    if (OTHER_BUSINESS_HOLDS.includes(data.creditNoteNumber)) {
      throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
    }
    return { id: "cn_1", ...data };
  });
});

describe("POST /api/invoices/credit-notes: numbering", () => {
  it("issues a second business's first credit note instead of failing on another's CN-0001", async () => {
    const res = await POST(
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

    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.creditNote.creditNoteNumber).toBe(`CN-${year}-0003`);
  });
});
