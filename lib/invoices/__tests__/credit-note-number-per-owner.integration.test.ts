/**
 * RA-8069: credit-note numbers are unique per owner, not across the platform.
 *
 * On a migrated Postgres (npm run test:db) this proves what migration
 * 20261221120000_ra_8069_credit_note_number_unique_per_owner leaves behind:
 *   - two businesses can each hold CN-<year>-0001;
 *   - one owner still cannot hold the same number twice;
 *   - the CreditNoteSequence counter is one row per owner per year.
 *
 * Before the migration the second business's CN-<year>-0001 fails with P2002
 * on "CreditNote_creditNoteNumber_key".
 *
 * Runs only when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { prisma } from "@/lib/prisma";

if (process.env.RELEASE_DB_PROFILE === "1" && !process.env.DATABASE_URL) {
  throw new Error("RELEASE_DB_PROFILE requires DATABASE_URL; credit-note numbering may not skip");
}

const HAS_DB = !!process.env.DATABASE_URL;
const S = `ra8069-${Date.now().toString(36)}`;
const NUMBER = `CN-${new Date().getFullYear()}-0001`;

const ownerIds: string[] = [];
const invoiceIds: string[] = [];

async function businessWithInvoice(label: string): Promise<{ userId: string; invoiceId: string }> {
  const owner = await prisma.user.create({
    data: { email: `${S}-${label}@test.local`, role: "ADMIN" },
  });
  ownerIds.push(owner.id);
  const invoice = await prisma.invoice.create({
    data: {
      invoiceNumber: `${S}-${label}-INV`,
      status: "SENT",
      dueDate: new Date(Date.now() + 7 * 86_400_000),
      customerName: "Fixture Customer",
      customerEmail: `${S}-${label}-customer@test.local`,
      subtotalExGST: 10_000,
      gstAmount: 1_000,
      totalIncGST: 11_000,
      amountPaid: 0,
      amountDue: 11_000,
      currency: "AUD",
      userId: owner.id,
    },
  });
  invoiceIds.push(invoice.id);
  return { userId: owner.id, invoiceId: invoice.id };
}

function creditNote(userId: string, invoiceId: string) {
  return prisma.creditNote.create({
    data: {
      creditNoteNumber: NUMBER,
      userId,
      invoiceId,
      reason: "PRICING_ERROR",
      subtotalExGST: 1_000,
      gstAmount: 100,
      totalIncGST: 1_100,
    },
  });
}

describe.skipIf(!HAS_DB)("credit-note numbers on a real database (RA-8069)", () => {
  let a: { userId: string; invoiceId: string };
  let b: { userId: string; invoiceId: string };

  beforeAll(async () => {
    a = await businessWithInvoice("a");
    b = await businessWithInvoice("b");
  });

  afterAll(async () => {
    await prisma.creditNote.deleteMany({ where: { invoiceId: { in: invoiceIds } } }).catch(() => {});
    await prisma.creditNoteSequence.deleteMany({ where: { userId: { in: ownerIds } } }).catch(() => {});
    await prisma.invoice.deleteMany({ where: { id: { in: invoiceIds } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: ownerIds } } }).catch(() => {});
  });

  it("lets two businesses each hold the same credit-note number", async () => {
    await expect(creditNote(a.userId, a.invoiceId)).resolves.toMatchObject({
      creditNoteNumber: NUMBER,
    });
    await expect(creditNote(b.userId, b.invoiceId)).resolves.toMatchObject({
      creditNoteNumber: NUMBER,
    });
  });

  it("still refuses the same number twice for one owner", async () => {
    await expect(creditNote(a.userId, a.invoiceId)).rejects.toMatchObject({ code: "P2002" });
  });

  it("keeps one credit-note counter per owner per year", async () => {
    const year = new Date().getFullYear();
    await prisma.creditNoteSequence.create({ data: { userId: a.userId, year, lastNumber: 1 } });
    await expect(
      prisma.creditNoteSequence.create({ data: { userId: a.userId, year, lastNumber: 2 } }),
    ).rejects.toMatchObject({ code: "P2002" });
    await expect(
      prisma.creditNoteSequence.create({ data: { userId: b.userId, year, lastNumber: 1 } }),
    ).resolves.toMatchObject({ lastNumber: 1 });
  });
});
