import { describe, expect, it, vi } from "vitest";
import {
  createWithFreeCreditNoteNumber,
  creditNoteSequence,
  nextFreeCreditNoteNumber,
} from "@/lib/invoices/credit-note-number";

type Row = { creditNoteNumber: string; userId: string; org: string | null };

/** In-memory CreditNote table answering the two reads the numberer makes. */
function fakeDb(rows: Row[]) {
  return {
    creditNote: {
      findMany: vi.fn(async ({ where }: any) => {
        if (where.creditNoteNumber?.in) {
          const wanted = new Set(where.creditNoteNumber.in);
          return rows.filter((r) => wanted.has(r.creditNoteNumber));
        }
        const prefix = where.creditNoteNumber.startsWith;
        const inBusiness = (r: Row) =>
          where.OR
            ? r.userId === where.OR[0].userId || r.org === where.OR[1].user.organizationId
            : r.userId === where.userId;
        return rows.filter((r) => r.creditNoteNumber.startsWith(prefix) && inBusiness(r));
      }),
    },
  } as any;
}

const BIZ_A = { ownerId: "owner_a", organizationId: "org_a" };

describe("credit-note numbers", () => {
  it("gives a second business its own CN-2026-0001 path without colliding with the first", async () => {
    // Business B already holds CN-2026-0001 and 0002. Business A has none.
    // The old count+1 rule chose CN-2026-0001 for A and failed the unique index.
    const db = fakeDb([
      { creditNoteNumber: "CN-2026-0001", userId: "owner_b", org: "org_b" },
      { creditNoteNumber: "CN-2026-0002", userId: "owner_b", org: "org_b" },
    ]);
    expect(await nextFreeCreditNoteNumber(db, BIZ_A, 2026)).toBe("CN-2026-0003");
  });

  it("numbers from the whole business's highest, not one user's count", async () => {
    const db = fakeDb([
      { creditNoteNumber: "CN-2026-0007", userId: "manager_a", org: "org_a" },
      { creditNoteNumber: "CN-2025-0040", userId: "owner_a", org: "org_a" },
    ]);
    expect(await nextFreeCreditNoteNumber(db, BIZ_A, 2026)).toBe("CN-2026-0008");
  });

  it("compares by value past 9999", async () => {
    const db = fakeDb([
      { creditNoteNumber: "CN-2026-9999", userId: "owner_a", org: "org_a" },
      { creditNoteNumber: "CN-2026-10000", userId: "owner_a", org: "org_a" },
    ]);
    expect(await nextFreeCreditNoteNumber(db, BIZ_A, 2026)).toBe("CN-2026-10001");
  });

  it("looks past a full window of numbers other businesses hold", async () => {
    const rows = Array.from({ length: 60 }, (_, i) => ({
      creditNoteNumber: `CN-2026-${String(i + 1).padStart(4, "0")}`,
      userId: `owner_${i}`,
      org: `org_${i}`,
    }));
    expect(await nextFreeCreditNoteNumber(fakeDb(rows), BIZ_A, 2026)).toBe("CN-2026-0061");
  });

  it("retries a create that lost a race to the same number", async () => {
    const db = fakeDb([]);
    const create = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("unique"), { code: "P2002" }))
      .mockResolvedValueOnce({ id: "cn_1" });
    await expect(createWithFreeCreditNoteNumber(db, BIZ_A, 2026, create)).resolves.toEqual({ id: "cn_1" });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("does not retry other errors", async () => {
    const create = vi.fn().mockRejectedValue(new Error("db down"));
    await expect(createWithFreeCreditNoteNumber(fakeDb([]), BIZ_A, 2026, create)).rejects.toThrow("db down");
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("reads only this year's well-formed numbers", () => {
    expect(creditNoteSequence("CN-2026-0042", 2026)).toBe(42);
    expect(creditNoteSequence("CN-2025-0042", 2026)).toBeNull();
    expect(creditNoteSequence("CN-2026-IMPORT", 2026)).toBeNull();
  });
});
