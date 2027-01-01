import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: {
      findUnique: vi.fn(async ({ where }: any) => ({
        organizationId: where.id === "owner_1" ? "org_1" : null,
      })),
    },
  },
}));
vi.mock("@/lib/organization-credits", () => ({
  getOrganizationOwner: vi.fn(async (userId: string) =>
    userId === "manager_1" || userId === "owner_1" ? "owner_1" : null,
  ),
}));

import {
  formatInvoiceNumber,
  invoiceSequenceScope,
  issueInvoiceNumber,
} from "@/lib/invoices/invoice-number";

/** A tiny in-memory InvoiceSequence table with the calls the issuer uses. */
function fakeTx(rows: Array<{ id: string; userId: string; year: number; lastNumber: number; org: string | null }>) {
  const userOrg = new Map(rows.map((r) => [r.userId, r.org]));
  userOrg.set("owner_1", "org_1");
  const tx = {
    invoiceSequence: {
      upsert: vi.fn(async ({ where, create }: any) => {
        const { userId, year } = where.userId_year;
        const row = rows.find((r) => r.userId === userId && r.year === year);
        if (row) {
          row.lastNumber += 1;
          return { ...row, prefix: "RA" };
        }
        const created = { id: `seq_${rows.length}`, userId, year, lastNumber: create.lastNumber, org: userOrg.get(userId) ?? null };
        rows.push(created);
        return { ...created, prefix: "RA" };
      }),
      aggregate: vi.fn(async ({ where }: any) => {
        const max = rows
          .filter((r) => r.year === where.year && r.userId !== where.userId.not && r.org === where.user.organizationId)
          .reduce((m, r) => Math.max(m, r.lastNumber), 0);
        return { _max: { lastNumber: max || null } };
      }),
      update: vi.fn(async ({ where, data }: any) => {
        const row = rows.find((r) => r.id === where.id)!;
        row.lastNumber = data.lastNumber;
        return { ...row, prefix: "RA" };
      }),
    },
  };
  return { tx: tx as any, rows };
}

describe("invoice numbers are per business", () => {
  it("numbers a manager's invoice from the owner's sequence", async () => {
    expect(await invoiceSequenceScope("manager_1")).toEqual({ ownerId: "owner_1", organizationId: "org_1" });
    expect(await invoiceSequenceScope("solo_1")).toEqual({ ownerId: "solo_1", organizationId: null });
  });

  it("gives an owner and a manager in one business distinct numbers", async () => {
    const { tx } = fakeTx([]);
    const owner = await invoiceSequenceScope("owner_1");
    const manager = await invoiceSequenceScope("manager_1");
    const a = await issueInvoiceNumber(tx, owner, 2026);
    const b = await issueInvoiceNumber(tx, manager, 2026);
    expect(a.invoiceNumber).toBe("RA-2026-0001");
    expect(b.invoiceNumber).toBe("RA-2026-0002");
  });

  it("starts above any number a colleague's old per-user sequence already issued", async () => {
    // Before this change the manager issued up to RA-2026-0007 on their own sequence.
    const { tx } = fakeTx([
      { id: "seq_m", userId: "manager_1", year: 2026, lastNumber: 7, org: "org_1" },
      { id: "seq_o", userId: "owner_1", year: 2026, lastNumber: 3, org: "org_1" },
    ]);
    const scope = { ownerId: "owner_1", organizationId: "org_1" };
    const first = await issueInvoiceNumber(tx, scope, 2026);
    const second = await issueInvoiceNumber(tx, scope, 2026);
    expect(first.invoiceNumber).toBe("RA-2026-0008");
    expect(second.invoiceNumber).toBe("RA-2026-0009");
  });

  it("formats with four digits", () => {
    expect(formatInvoiceNumber("RA", 2026, 42)).toBe("RA-2026-0042");
  });
});
