/**
 * RA-8806: the owner of "which invoices belong to this claim".
 */

import { describe, it, expect } from "vitest";
import {
  CLAIM_INVOICE_READ_CAP,
  invoiceLabel,
  invoicesWithoutPayment,
  issuedInvoiceOf,
  loadClaimInvoices,
  settlementOf,
  type ClaimInvoices,
} from "../claim-invoices";
import {
  INVOICE_STATUSES,
  ISSUED_STATUSES,
  isIssued,
  isPaid,
} from "@/lib/invoice-status";
import { fakeDb, invoice } from "./claim-invoice-fake-db";

function rowsOf(claim: ClaimInvoices) {
  if (claim.overCap) {
    throw new Error("expected rows, the claim is over the cap");
  }
  return claim.invoices;
}

describe("invoice status owner (RA-8806)", () => {
  it("issued means sent or any state that can only follow sending", () => {
    expect([...ISSUED_STATUSES].sort()).toEqual(
      ["OVERDUE", "PAID", "PARTIALLY_PAID", "SENT", "VIEWED"].sort(),
    );
  });

  it("isIssued sorts every known state", () => {
    const issued = INVOICE_STATUSES.filter((status) => isIssued(status));
    const notIssued = INVOICE_STATUSES.filter((status) => !isIssued(status));
    expect(issued.sort()).toEqual([...ISSUED_STATUSES].sort());
    expect(notIssued.sort()).toEqual(
      ["CANCELLED", "DRAFT", "REFUNDED", "WRITTEN_OFF"].sort(),
    );
    expect(isIssued("NOT_A_STATE")).toBe(false);
  });

  it("isPaid is true for PAID only", () => {
    expect(INVOICE_STATUSES.filter((status) => isPaid(status))).toEqual([
      "PAID",
    ]);
  });
});

describe("loadClaimInvoices", () => {
  it("reads only the report's invoices, newest first, with a bounded take", async () => {
    const oldest = invoice({ status: "PAID" });
    const other = invoice({ reportId: "r_other" });
    const newest = invoice({ status: "DRAFT" });
    const db = fakeDb({ invoices: [oldest, other, newest] });

    const claim = await loadClaimInvoices(db, "r_1");

    expect(rowsOf(claim).map((row) => row.id)).toEqual([newest.id, oldest.id]);
    const call = db.calls.find((entry) => entry.model === "invoice");
    expect(call?.method).toBe("findMany");
    expect(call?.args).toMatchObject({
      where: { reportId: "r_1" },
      orderBy: { createdAt: "desc" },
      take: CLAIM_INVOICE_READ_CAP + 1,
    });
  });

  it("hands out no rows when the report holds more invoices than the cap", async () => {
    const many = Array.from({ length: CLAIM_INVOICE_READ_CAP + 1 }, () =>
      invoice(),
    );
    const claim = await loadClaimInvoices(fakeDb({ invoices: many }), "r_1");
    expect(claim).toEqual({ overCap: true });
  });

  it("hands out every row at exactly the cap", async () => {
    const many = Array.from({ length: CLAIM_INVOICE_READ_CAP }, () =>
      invoice(),
    );
    const claim = await loadClaimInvoices(fakeDb({ invoices: many }), "r_1");
    expect(rowsOf(claim)).toHaveLength(CLAIM_INVOICE_READ_CAP);
  });
});

describe("issuedInvoiceOf", () => {
  const claimOf = (rows: ReturnType<typeof invoice>[]) =>
    loadClaimInvoices(fakeDb({ invoices: rows }), "r_1");

  it("skips drafts and cancelled invoices", async () => {
    const issued = invoice({ status: "OVERDUE" });
    const res = issuedInvoiceOf(
      await claimOf([
        issued,
        invoice({ status: "CANCELLED" }),
        invoice({ status: "DRAFT" }),
      ]),
    );
    expect(res.issued).toBe(true);
    if (res.issued) expect(res.invoice.id).toBe(issued.id);
  });

  it("names the draft when nothing has been issued", async () => {
    const draft = invoice({ status: "DRAFT" });
    const res = issuedInvoiceOf(await claimOf([draft]));
    expect(res.issued).toBe(false);
    if (!res.issued) expect(res.invoice?.id).toBe(draft.id);
  });

  it("answers no past the cap", async () => {
    const res = issuedInvoiceOf(
      await claimOf(
        Array.from({ length: CLAIM_INVOICE_READ_CAP + 1 }, () => invoice()),
      ),
    );
    expect(res.issued).toBe(false);
    if (!res.issued) expect(res.reason).toContain("More than 50");
  });
});

describe("settlementOf", () => {
  const claimOf = (rows: ReturnType<typeof invoice>[]) =>
    loadClaimInvoices(fakeDb({ invoices: rows }), "r_1");

  it("names the OLDEST blocking invoice first", async () => {
    const olderUnpaid = invoice({
      status: "SENT",
      amountDue: 500,
      invoiceNumber: "RA-OLD",
    });
    const newerDraft = invoice({ status: "DRAFT", invoiceNumber: "RA-NEW" });
    const res = settlementOf(
      await claimOf([olderUnpaid, newerDraft]),
      "paid_state",
    );
    expect(res.settled).toBe(false);
    if (!res.settled) {
      expect(res.invoice?.id).toBe(olderUnpaid.id);
      expect(res.reason).toContain("RA-OLD");
    }
  });

  it.each([["REFUNDED", "refunded"], ["WRITTEN_OFF", "written off"]])(
    "a %s invoice is not settled under either rule",
    async (status, label) => {
      const claim = await claimOf([invoice({ status, amountDue: 0 })]);
      expect(settlementOf(claim, "paid_state")).toMatchObject({
        settled: false, reason: expect.stringContaining(label),
      });
      expect(settlementOf(claim, "paid_or_nothing_due").settled).toBe(false);
    },
  );

  it("a draft with nothing due still blocks", async () => {
    const claim = await claimOf([invoice({ status: "DRAFT", amountDue: 0 })]);
    const res = settlementOf(claim, "paid_or_nothing_due");
    expect(res.settled).toBe(false);
    if (!res.settled) expect(res.reason).toContain("send it or delete it");
  });

  it("the two rules differ only for an issued invoice with nothing due", async () => {
    const claim = await claimOf([invoice({ status: "VIEWED", amountDue: 0 })]);
    expect(settlementOf(claim, "paid_state").settled).toBe(false);
    expect(settlementOf(claim, "paid_or_nothing_due").settled).toBe(true);
  });

  it("an amount still due is never settled", async () => {
    const claim = await claimOf([invoice({ status: "VIEWED", amountDue: 1 })]);
    expect(settlementOf(claim, "paid_or_nothing_due").settled).toBe(false);
  });

  it("returns the live invoices, without the cancelled ones", async () => {
    const paid = invoice();
    const claim = await claimOf([paid, invoice({ status: "CANCELLED" })]);
    const res = settlementOf(claim, "paid_state");
    expect(res).toEqual({
      settled: true,
      invoices: [expect.objectContaining({ id: paid.id })],
    });
  });
});

describe("invoicesWithoutPayment", () => {
  it("returns the invoices with no payment row, in one read", async () => {
    const first = invoice();
    const second = invoice();
    const db = fakeDb({
      invoices: [first, second],
      paidRowsFor: [first.id, first.id],
    });
    const claim = await loadClaimInvoices(db, "r_1");

    const missing = await invoicesWithoutPayment(db, rowsOf(claim));

    expect(missing.map((row) => row.id)).toEqual([second.id]);
    expect(
      db.calls.filter((entry) => entry.model === "invoicePayment"),
    ).toHaveLength(1);
  });

  it("counts an invoice once however many payment rows it has", async () => {
    const first = invoice();
    const second = invoice();
    const db = fakeDb({
      invoices: [first, second],
      paidRowsFor: [first.id, first.id, second.id],
    });
    const claim = await loadClaimInvoices(db, "r_1");
    expect(await invoicesWithoutPayment(db, rowsOf(claim))).toEqual([]);
  });

  it("is not thrown off by payment rows of other invoices", async () => {
    const mine = invoice();
    const other = invoice({ reportId: "r_other" });
    const db = fakeDb({
      invoices: [mine, other],
      paidRowsFor: [other.id, mine.id],
    });
    const claim = await loadClaimInvoices(db, "r_1");
    expect(await invoicesWithoutPayment(db, rowsOf(claim))).toEqual([]);
  });

  it("does not read at all for an empty list", async () => {
    const db = fakeDb();
    expect(await invoicesWithoutPayment(db, [])).toEqual([]);
    expect(db.calls).toHaveLength(0);
  });
});

describe("invoiceLabel", () => {
  it("prefers the invoice number and falls back to the id", () => {
    const row = {
      id: "inv_x",
      status: "PAID",
      subtotalExGST: 0,
      gstAmount: 0,
      totalIncGST: 0,
      amountDue: 0,
    };
    expect(invoiceLabel({ ...row, invoiceNumber: "RA-2026-0001" })).toBe(
      "RA-2026-0001",
    );
    expect(invoiceLabel({ ...row, invoiceNumber: null })).toBe("inv_x");
  });
});

describe("an invoice that asks for nothing", () => {
  const settled = async (...rows: ReturnType<typeof invoice>[]) =>
    settlementOf(await loadClaimInvoices(fakeDb({ invoices: rows }), "r_1"), "paid_state").settled;
  const reduction = { totalIncGST: -11000, amountDue: -11000 };

  it("is settled once it is sent: no payment can be recorded on it", async () => {
    expect(await settled(invoice(), invoice({ ...reduction, status: "SENT" }))).toBe(true);
    expect(await settled(invoice(), invoice({ totalIncGST: 0, amountDue: 0, status: "OVERDUE" }))).toBe(true);
  });

  it("still blocks as a draft, and never excuses one with money owing", async () => {
    expect(await settled(invoice(), invoice({ ...reduction, status: "DRAFT" }))).toBe(false);
    expect(await settled(invoice({ status: "SENT", amountDue: 1 }), invoice({ ...reduction, status: "SENT" }))).toBe(false);
  });
});
