import { describe, expect, it, vi } from "vitest";
import {
  createWithIssuedCreditNoteNumber,
  creditNoteSequence,
  issueCreditNoteNumber,
} from "@/lib/invoices/credit-note-number";

type Row = { creditNoteNumber: string; userId: string; org: string | null };
type Seq = { id: string; userId: string; year: number; lastNumber: number };

/** In-memory CreditNote and CreditNoteSequence tables, as a transaction sees them. */
function fakeTx(rows: Row[], seqs: Seq[] = []) {
  return {
    seqs,
    creditNote: {
      findMany: vi.fn(async ({ where }: any) => {
        const prefix = where.creditNoteNumber.startsWith;
        const inBusiness = (r: Row) =>
          where.OR
            ? r.userId === where.OR[0].userId || r.org === where.OR[1].user.organizationId
            : r.userId === where.userId;
        return rows.filter((r) => r.creditNoteNumber.startsWith(prefix) && inBusiness(r));
      }),
    },
    creditNoteSequence: {
      upsert: vi.fn(async ({ where, create }: any) => {
        const { userId, year } = where.userId_year;
        const found = seqs.find((s) => s.userId === userId && s.year === year);
        if (found) {
          found.lastNumber += 1;
          return { ...found };
        }
        const row = { id: `seq_${seqs.length + 1}`, ...create };
        seqs.push(row);
        return { ...row };
      }),
      update: vi.fn(async ({ where, data }: any) => {
        const found = seqs.find((s) => s.id === where.id)!;
        found.lastNumber = data.lastNumber;
        return { ...found };
      }),
    },
  } as any;
}

const BIZ_A = { ownerId: "owner_a", organizationId: "org_a" };

describe("issueCreditNoteNumber", () => {
  it("starts a business with no credit notes at 0001, whatever other businesses hold", async () => {
    // Business B already holds CN-2026-0001 and 0002. The number is unique per
    // owner now (RA-8069), so A's first is 0001 too, with no gap.
    const tx = fakeTx([
      { creditNoteNumber: "CN-2026-0001", userId: "owner_b", org: "org_b" },
      { creditNoteNumber: "CN-2026-0002", userId: "owner_b", org: "org_b" },
    ]);
    expect(await issueCreditNoteNumber(tx, BIZ_A, 2026)).toBe("CN-2026-0001");
    expect(await issueCreditNoteNumber(tx, BIZ_A, 2026)).toBe("CN-2026-0002");
  });

  it("keeps one counter for the whole business, keyed on the owner", async () => {
    const tx = fakeTx([]);
    await issueCreditNoteNumber(tx, BIZ_A, 2026);
    await issueCreditNoteNumber(tx, BIZ_A, 2026);
    expect(tx.seqs).toEqual([{ id: "seq_1", userId: "owner_a", year: 2026, lastNumber: 2 }]);
  });

  it("never numbers over credit notes issued before the counter existed", async () => {
    const tx = fakeTx([
      { creditNoteNumber: "CN-2026-0007", userId: "manager_a", org: "org_a" },
      { creditNoteNumber: "CN-2025-0040", userId: "owner_a", org: "org_a" },
    ]);
    expect(await issueCreditNoteNumber(tx, BIZ_A, 2026)).toBe("CN-2026-0008");
    expect(tx.seqs[0].lastNumber).toBe(8);
    expect(await issueCreditNoteNumber(tx, BIZ_A, 2026)).toBe("CN-2026-0009");
  });

  it("restarts at 0001 in a new year", async () => {
    const tx = fakeTx(
      [{ creditNoteNumber: "CN-2026-0012", userId: "owner_a", org: "org_a" }],
      [{ id: "seq_1", userId: "owner_a", year: 2026, lastNumber: 12 }],
    );
    expect(await issueCreditNoteNumber(tx, BIZ_A, 2027)).toBe("CN-2027-0001");
  });

  it("compares by value past 9999", async () => {
    const tx = fakeTx([
      { creditNoteNumber: "CN-2026-9999", userId: "owner_a", org: "org_a" },
      { creditNoteNumber: "CN-2026-10000", userId: "owner_a", org: "org_a" },
    ]);
    expect(await issueCreditNoteNumber(tx, BIZ_A, 2026)).toBe("CN-2026-10001");
  });
});

describe("createWithIssuedCreditNoteNumber", () => {
  function fakeDb() {
    const tx = fakeTx([]);
    return { tx, db: { $transaction: vi.fn(async (fn: any) => fn(tx)) } as any };
  }

  it("creates inside one transaction with the issued number", async () => {
    const { db } = fakeDb();
    const create = vi.fn(async (_tx: unknown, n: string) => ({ id: "cn_1", n }));
    await expect(createWithIssuedCreditNoteNumber(db, BIZ_A, 2026, create)).resolves.toEqual({
      id: "cn_1",
      n: "CN-2026-0001",
    });
    expect(db.$transaction).toHaveBeenCalledTimes(1);
  });

  it("retries a transaction that hit a unique violation", async () => {
    const { db } = fakeDb();
    const create = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("unique"), { code: "P2002" }))
      .mockResolvedValueOnce({ id: "cn_1" });
    await expect(createWithIssuedCreditNoteNumber(db, BIZ_A, 2026, create)).resolves.toEqual({
      id: "cn_1",
    });
    expect(db.$transaction).toHaveBeenCalledTimes(2);
  });

  it("does not retry other errors", async () => {
    const { db } = fakeDb();
    const create = vi.fn().mockRejectedValue(new Error("db down"));
    await expect(createWithIssuedCreditNoteNumber(db, BIZ_A, 2026, create)).rejects.toThrow(
      "db down",
    );
    expect(db.$transaction).toHaveBeenCalledTimes(1);
  });

  it("gives up after three unique violations", async () => {
    const { db } = fakeDb();
    const create = vi.fn().mockRejectedValue(Object.assign(new Error("unique"), { code: "P2002" }));
    await expect(createWithIssuedCreditNoteNumber(db, BIZ_A, 2026, create)).rejects.toMatchObject({
      code: "P2002",
    });
    expect(db.$transaction).toHaveBeenCalledTimes(3);
  });
});

describe("creditNoteSequence", () => {
  it("reads only this year's well-formed numbers", () => {
    expect(creditNoteSequence("CN-2026-0042", 2026)).toBe(42);
    expect(creditNoteSequence("CN-2025-0042", 2026)).toBeNull();
    expect(creditNoteSequence("CN-2026-IMPORT", 2026)).toBeNull();
  });
});
