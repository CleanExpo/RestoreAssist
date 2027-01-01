/** The list of invoices waiting for an accounting system, against a real database. */
import { afterAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/prisma";
import { queueInvoiceSync } from "../sync-queue";

const S = `sync-list-${Date.now().toString(36)}`;
const jobs = (invoiceId: string) => prisma.invoiceSyncJob.findMany({ where: { invoiceId } });

describe.skipIf(!process.env.DATABASE_URL)("an invoice put on the list", () => {
  afterAll(() => prisma.invoiceSyncJob.deleteMany({ where: { invoiceId: { startsWith: S } } }));

  it("is there once, however many ask at the same moment", async () => {
    const ids = await Promise.all(Array.from({ length: 8 }, () => queueInvoiceSync(`${S}-a`, "XERO")));
    expect(new Set(ids).size).toBe(1);
    expect(await jobs(`${S}-a`)).toMatchObject([{ status: "PENDING", priority: "NORMAL" }]);
  });

  it("moves up when asked for more urgently, and never down", async () => {
    await queueInvoiceSync(`${S}-b`, "XERO", "LOW");
    await queueInvoiceSync(`${S}-b`, "XERO", "HIGH");
    await queueInvoiceSync(`${S}-b`, "XERO", "NORMAL");
    expect(await jobs(`${S}-b`)).toMatchObject([{ priority: "HIGH" }]);
  });

  it.each(["COMPLETED", "FAILED", "PROCESSING"])("isn't opened again once it is %s", async (status) => {
    const id = await queueInvoiceSync(`${S}-${status}`, "XERO");
    await prisma.invoiceSyncJob.update({ where: { id }, data: { status } });
    expect(await queueInvoiceSync(`${S}-${status}`, "XERO", "HIGH")).toBe(id);
    expect(await jobs(`${S}-${status}`)).toMatchObject([{ status, priority: "NORMAL" }]);
  });
});
