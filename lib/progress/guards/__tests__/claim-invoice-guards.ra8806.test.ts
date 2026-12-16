/**
 * RA-8806: the three money steps of a claim must agree on which invoices
 * belong to the claim and which states count.
 *
 * Before the fix: issue_invoice wanted the exact state SENT (an invoice
 * leaves SENT as soon as the customer opens it), and record_payment and
 * close_claim read only the newest invoice of the report.
 */

import { describe, it, expect } from "vitest";
import { issueInvoiceGuard, recordPaymentGuard } from "../invoice";
import { closeClaimGuard } from "../dispute";
import type { GuardContext } from "../types";
import { fakeDb, invoice } from "./claim-invoice-fake-db";

function ctx(key: GuardContext["key"]): GuardContext {
  return {
    claimProgressId: "cp_1",
    reportId: "r_1",
    inspectionId: "i_1",
    fromState: "CLOSEOUT",
    toState: "INVOICE_ISSUED",
    key,
  };
}

const ISSUED = ["SENT", "VIEWED", "PARTIALLY_PAID", "OVERDUE", "PAID"];
const NOT_ISSUED = ["DRAFT", "CANCELLED", "WRITTEN_OFF", "REFUNDED"];

describe("RA-8806 issue_invoice", () => {
  it.each(ISSUED)("passes for an invoice that is %s", async (status) => {
    const inv = invoice({ status, amountDue: 110000 });
    const res = await issueInvoiceGuard(
      fakeDb({ invoices: [inv] }),
      ctx("issue_invoice"),
    );
    expect(res.passed).toBe(true);
    expect(res.snapshot.invoiceId).toBe(inv.id);
  });

  it.each(NOT_ISSUED)("fails for an invoice that is %s", async (status) => {
    const res = await issueInvoiceGuard(
      fakeDb({ invoices: [invoice({ status })] }),
      ctx("issue_invoice"),
    );
    expect(res.passed).toBe(false);
    expect(res.reason).toBeTruthy();
  });

  it("fails when the report has no invoice", async () => {
    const res = await issueInvoiceGuard(fakeDb(), ctx("issue_invoice"));
    expect(res.passed).toBe(false);
  });

  it("does not count an invoice of another report", async () => {
    const res = await issueInvoiceGuard(
      fakeDb({ invoices: [invoice({ status: "SENT", reportId: "r_other" })] }),
      ctx("issue_invoice"),
    );
    expect(res.passed).toBe(false);
  });

  it("uses the newest issued invoice when a newer draft exists", async () => {
    const original = invoice({ status: "VIEWED", amountDue: 110000 });
    const draft = invoice({ status: "DRAFT", amountDue: 5000 });
    const res = await issueInvoiceGuard(
      fakeDb({ invoices: [original, draft] }),
      ctx("issue_invoice"),
    );
    expect(res.passed).toBe(true);
    expect(res.snapshot.invoiceId).toBe(original.id);
  });

  it("still fails when the total is not above zero", async () => {
    const res = await issueInvoiceGuard(
      fakeDb({
        invoices: [
          invoice({
            status: "VIEWED",
            subtotalExGST: 0,
            gstAmount: 0,
            totalIncGST: 0,
          }),
        ],
      }),
      ctx("issue_invoice"),
    );
    expect(res.passed).toBe(false);
    expect(res.reason).toContain("> 0");
  });

  it("still fails when subtotal plus GST is not the total", async () => {
    const res = await issueInvoiceGuard(
      fakeDb({
        invoices: [invoice({ status: "VIEWED", gstAmount: 5000 })],
      }),
      ctx("issue_invoice"),
    );
    expect(res.passed).toBe(false);
    expect(res.reason).toContain("inconsistent");
  });
});

describe("RA-8806 record_payment", () => {
  it("passes with one PAID invoice that has a payment row", async () => {
    const inv = invoice();
    const res = await recordPaymentGuard(
      fakeDb({ invoices: [inv], paidRowsFor: [inv.id] }),
      ctx("record_payment"),
    );
    expect(res.passed).toBe(true);
    expect(res.snapshot.invoiceId).toBe(inv.id);
  });

  it("fails on a PAID original plus a DRAFT variation, and names the draft and the action", async () => {
    const original = invoice();
    const draft = invoice({
      status: "DRAFT",
      amountDue: 5000,
      invoiceNumber: "RA-2026-0042-V",
    });
    const res = await recordPaymentGuard(
      fakeDb({ invoices: [original, draft], paidRowsFor: [original.id] }),
      ctx("record_payment"),
    );
    expect(res.passed).toBe(false);
    expect(res.reason).toContain("RA-2026-0042-V");
    expect(res.reason).toContain("send it or delete it");
  });

  it("fails when an OLDER invoice is unpaid even though the newest is PAID", async () => {
    const older = invoice({
      status: "SENT",
      amountDue: 110000,
      invoiceNumber: "RA-2026-0007",
    });
    const newest = invoice();
    const res = await recordPaymentGuard(
      fakeDb({ invoices: [older, newest], paidRowsFor: [newest.id] }),
      ctx("record_payment"),
    );
    expect(res.passed).toBe(false);
    expect(res.reason).toContain("RA-2026-0007");
    expect(res.reason).toContain("not settled");
  });

  it("ignores a CANCELLED invoice", async () => {
    const paid = invoice();
    const cancelled = invoice({ status: "CANCELLED", amountDue: 110000 });
    const res = await recordPaymentGuard(
      fakeDb({ invoices: [paid, cancelled], paidRowsFor: [paid.id] }),
      ctx("record_payment"),
    );
    expect(res.passed).toBe(true);
  });

  it("fails when the only invoice is CANCELLED", async () => {
    const res = await recordPaymentGuard(
      fakeDb({ invoices: [invoice({ status: "CANCELLED" })] }),
      ctx("record_payment"),
    );
    expect(res.passed).toBe(false);
  });

  it("keeps the payment-row rule for every invoice: a second PAID invoice with no row fails and is named", async () => {
    const first = invoice();
    const second = invoice({ invoiceNumber: "RA-2026-0099-V" });
    const res = await recordPaymentGuard(
      fakeDb({ invoices: [first, second], paidRowsFor: [first.id] }),
      ctx("record_payment"),
    );
    expect(res.passed).toBe(false);
    expect(res.reason).toContain("InvoicePayment");
    expect(res.reason).toContain("RA-2026-0099-V");
  });

  it("still accepts an issued invoice with nothing due that is not yet marked PAID", async () => {
    const inv = invoice({ status: "PARTIALLY_PAID", amountDue: 0 });
    const res = await recordPaymentGuard(
      fakeDb({ invoices: [inv], paidRowsFor: [inv.id] }),
      ctx("record_payment"),
    );
    expect(res.passed).toBe(true);
  });

  it("does not count a payment row of another report's invoice", async () => {
    const mine = invoice();
    const other = invoice({ reportId: "r_other" });
    const res = await recordPaymentGuard(
      fakeDb({ invoices: [mine, other], paidRowsFor: [other.id] }),
      ctx("record_payment"),
    );
    expect(res.passed).toBe(false);
    expect(res.reason).toContain("InvoicePayment");
  });

  it("fails closed when the report has more invoices than the read cap", async () => {
    const many = Array.from({ length: 51 }, () => invoice());
    const res = await recordPaymentGuard(
      fakeDb({ invoices: many, paidRowsFor: many.map((inv) => inv.id) }),
      ctx("record_payment"),
    );
    expect(res.passed).toBe(false);
    expect(res.reason).toContain("More than 50");
  });
});

describe("RA-8806 close_claim", () => {
  it("passes with one PAID invoice", async () => {
    const res = await closeClaimGuard(
      fakeDb({ invoices: [invoice()] }),
      ctx("close_claim"),
    );
    expect(res.passed).toBe(true);
  });

  it("fails on a PAID original plus a DRAFT variation, and names the draft and the action", async () => {
    const draft = invoice({
      status: "DRAFT",
      amountDue: 5000,
      invoiceNumber: "RA-2026-0042-V",
    });
    const res = await closeClaimGuard(
      fakeDb({ invoices: [invoice(), draft] }),
      ctx("close_claim"),
    );
    expect(res.passed).toBe(false);
    expect(res.reason).toContain("RA-2026-0042-V");
    expect(res.reason).toContain("send it or delete it");
  });

  it("fails when an OLDER invoice is unpaid even though the newest is PAID", async () => {
    const older = invoice({
      status: "VIEWED",
      amountDue: 110000,
      invoiceNumber: "RA-2026-0007",
    });
    const res = await closeClaimGuard(
      fakeDb({ invoices: [older, invoice()] }),
      ctx("close_claim"),
    );
    expect(res.passed).toBe(false);
    expect(res.reason).toContain("RA-2026-0007");
  });

  it("ignores a CANCELLED invoice", async () => {
    const res = await closeClaimGuard(
      fakeDb({
        invoices: [invoice(), invoice({ status: "CANCELLED", amountDue: 1 })],
      }),
      ctx("close_claim"),
    );
    expect(res.passed).toBe(true);
  });

  it("keeps its strict rule: nothing due is not enough, the state must be PAID", async () => {
    const res = await closeClaimGuard(
      fakeDb({ invoices: [invoice({ status: "PARTIALLY_PAID", amountDue: 0 })] }),
      ctx("close_claim"),
    );
    expect(res.passed).toBe(false);
  });

  it("fails when the report has no invoice", async () => {
    const res = await closeClaimGuard(fakeDb(), ctx("close_claim"));
    expect(res.passed).toBe(false);
  });

  it("still fails on a pending variation or an open WHS incident", async () => {
    const withVariation = await closeClaimGuard(
      fakeDb({ invoices: [invoice()], pendingVariations: 1 }),
      ctx("close_claim"),
    );
    const withWhs = await closeClaimGuard(
      fakeDb({ invoices: [invoice()], openWhs: 1 }),
      ctx("close_claim"),
    );
    expect(withVariation.passed).toBe(false);
    expect(withWhs.passed).toBe(false);
  });
});

describe("close_claim — no linked inspection and drying", () => {
  const goal = (over = {}) => ({
    id: "g_1",
    goalAchieved: true,
    signedOffBy: "u_senior",
    signedOffAt: new Date(),
    ...over,
  });
  const reading = (over = {}) => ({
    isBaseline: false,
    isMonitoringPoint: false,
    invalidatedAt: null as Date | null,
    ...over,
  });
  const liveSet = [
    reading({ isBaseline: true }),
    reading({ isMonitoringPoint: true }),
  ];
  const close = (opts: Parameters<typeof fakeDb>[0]) =>
    closeClaimGuard(
      fakeDb({ invoices: [invoice()], ...opts }),
      ctx("close_claim"),
    );

  it("resolves the inspection through the report when the claim has none, and runs the checks", async () => {
    const res = await closeClaimGuard(
      fakeDb({ invoices: [invoice()], reportInspectionId: "ins_r", pendingVariations: 1 }),
      { ...ctx("close_claim"), inspectionId: null },
    );
    expect(res.passed).toBe(false);
    expect(res.reason).toContain("scope variation");
  });

  it("closes on settlement when no inspection exists at all (nothing inspection-keyed to check)", async () => {
    const res = await closeClaimGuard(fakeDb({ invoices: [invoice()] }), {
      ...ctx("close_claim"),
      inspectionId: null,
    });
    expect(res.passed).toBe(true);
    expect(res.snapshot.note).toBe("no_inspection_linked");
  });

  it("blocks an unreconciled paid variation until it is reconciled or cancelled", async () => {
    const variation = invoice();
    const invoices = [variation, invoice()];
    const payments = { invoices, paidRowsFor: [variation.id], unreconciledFor: [variation.id] };
    expect((await close(payments)).reason).toMatch(/reconcil/i);
    expect((await close({ ...payments, unreconciledFor: [] })).passed).toBe(true);
    variation.status = "CANCELLED";
    expect((await close(payments)).passed).toBe(true);
  });

  it("judges unflagged readings at the same point without counting them as monitoring evidence", async () => {
    const goalRecords = [goal({ materialTargets: { timber: 10 } })];
    const point = { location: "Kitchen", surfaceType: "Timber" };
    const pass = reading({ ...point, moistureLevel: 9 });
    const readings = [liveSet[0], pass];
    expect((await close({ goalRecords, readings })).reason).toMatch(/monitoring/);
    readings.push({ ...pass, isMonitoringPoint: true }, reading({ ...point, moistureLevel: 15 }));
    expect((await close({ goalRecords, readings })).reason).toMatch(/above its drying target/);
    readings.push(pass);
    expect((await close({ goalRecords, readings })).passed).toBe(true);
  });

  it.each(["RH", "CELSIUS"])("ignores %s at a wet monitoring point", async (unit) => {
    const readings = [...liveSet, reading({ moistureLevel: 15 }), reading({ unit, moistureLevel: 5 })];
    expect((await close({ goalRecords: [goal()], readings })).reason).toMatch(/above its drying target/);
    const environmental = reading({ unit, isMonitoringPoint: true });
    expect((await close({ goalRecords: [goal()], readings: [liveSet[0], environmental] })).passed).toBe(false);
  });

  it("uses creation time second and keeps the lower baseline on an exact tie", async () => {
    const time = new Date(1);
    const baseline = { recordedAt: time, createdAt: time, isBaseline: true };
    const low = reading({ ...baseline, moistureLevel: 5 });
    const high = reading({ ...baseline, moistureLevel: 20 });
    const point = reading({ isMonitoringPoint: true, moistureLevel: 10 });
    const check = (...rows: typeof liveSet) => close({ goalRecords: [goal()], readings: [...rows, point] });
    expect((await check(low, high)).reason).toMatch(/above its drying target/);
    expect((await check(high, low)).reason).toMatch(/above its drying target/);
    expect((await check(reading({ ...high, createdAt: new Date(2) }), low)).passed).toBe(true);
  });

  it("uses creation time second and keeps the wetter reading on an exact tie", async () => {
    const recordedAt = new Date(1);
    const wet = reading({ recordedAt, createdAt: recordedAt, isMonitoringPoint: true, moistureLevel: 15 });
    const dry = reading({ recordedAt, createdAt: recordedAt, moistureLevel: 5 });
    const check = (...rows: typeof liveSet) => close({ goalRecords: [goal()], readings: [liveSet[0], ...rows] });
    expect((await check(wet, dry)).passed).toBe(false);
    expect((await check(dry, wet)).passed).toBe(false);
    expect((await check(reading({ ...dry, createdAt: new Date(2) }), wet)).passed).toBe(true);
  });

  it("accepts a corrected point only with a live moisture replacement on this job", async () => {
    const original = reading({
      isMonitoringPoint: true, location: "Kitchen", invalidatedAt: new Date(), replacementReadingId: "fixed",
    });
    const fixed = reading({ id: "fixed", location: "Bedroom", isMonitoringPoint: true });
    const readings = [...liveSet, original];
    const goalRecords = [goal()];
    expect((await close({ goalRecords, readings: [...readings, fixed] })).passed).toBe(true);
    expect((await close({ goalRecords, readings })).passed).toBe(false);
    for (const invalid of [{ unit: "RH" }, { invalidatedAt: new Date() }, { isBaseline: true }]) {
      const replacement = reading({ ...fixed, ...invalid });
      expect((await close({ goalRecords, readings: [...readings, replacement] })).passed).toBe(false);
    }
    expect((await close({ goalRecords, readings: [...readings, reading({ ...fixed, moistureLevel: 15 })] })).passed).toBe(false);
  });

  it("follows successive corrections to a live reading and rejects a loop", async () => {
    const first = reading({ id: "first", location: "Laundry", isMonitoringPoint: true, invalidatedAt: new Date(), replacementReadingId: "second" });
    const second = reading({ ...first, id: "second", location: "Kitchen", replacementReadingId: "last" });
    const last = reading({ id: "last", location: "Bedroom", isMonitoringPoint: true });
    const goalRecords = [goal()];
    expect((await close({ goalRecords, readings: [...liveSet, first, second, last] })).passed).toBe(true);
    const loop = reading({ ...second, replacementReadingId: "first" });
    expect((await close({ goalRecords, readings: [...liveSet, first, loop] })).passed).toBe(false);
  });

  it("uses the Drying page fallback without a stored target or matching reference", async () => {
    const readings = [...liveSet, reading({ surfaceType: "Timber", moistureLevel: 99 })];
    expect((await close({ goalRecords: [goal()], readings })).reason).toMatch(/above its drying target/);
  });

  it("passes when the job has no drying requirement", async () => {
    const res = await close({});
    expect(res.passed).toBe(true);
    expect(res.snapshot.dryingStarted).toBe(false);
  });

  it.each(["new wet reading", "invalidated passing reading", "only reading invalidated"])(
    "rechecks each point - %s", async (change) => {
      const point = { isMonitoringPoint: true, location: "Kitchen", surfaceType: "Timber" };
      const readings = [...liveSet];
      if (change === "invalidated passing reading") {
        readings.push(reading({ ...point, moistureLevel: 14 }));
      }
      readings.push(reading({
        ...point, moistureLevel: 9,
        invalidatedAt: change === "new wet reading" ? null : new Date(),
      }));
      if (change === "new wet reading") readings.push(reading({ ...point, moistureLevel: 15 }));
      const goalRecords = [goal({ materialTargets: { timber: 10 } })];
      expect((await close({ goalRecords, readings })).passed).toBe(false);
      readings.push(reading({ ...point, moistureLevel: 10 }));
      expect((await close({ goalRecords, readings })).passed).toBe(true);
    },
  );

  it("passes with achieved, signed drying on live readings", async () => {
    const res = await close({ goalRecords: [goal()], readings: liveSet });
    expect(res.passed).toBe(true);
    expect(res.snapshot.dryingStarted).toBe(true);
  });

  it("a reading flagged as both baseline and monitoring is not monitoring evidence", async () => {
    const res = await close({
      goalRecords: [goal()],
      readings: [reading({ isBaseline: true, isMonitoringPoint: true })],
    });
    expect(res.passed).toBe(false);
    expect(res.reason).toContain("no valid monitoring reading");
  });

  it("allows stray readings when drying was never started", async () => {
    const res = await close({ readings: liveSet });
    expect(res.passed).toBe(true);
    expect(res.snapshot.dryingStarted).toBe(false);
  });

  it("explains drying blockers in plain English, not field names", async () => {
    const res = await close({
      goalRecords: [goal({ goalAchieved: false })],
      readings: liveSet,
    });
    expect(res.reason).toContain("the drying goal hasn't been met");
    expect(res.reason).not.toMatch(/DryingGoalRecord|goalAchieved/);
  });

  it("blocks when the drying goal is not achieved", async () => {
    const res = await close({
      goalRecords: [goal({ goalAchieved: false })],
      readings: liveSet,
    });
    expect(res.passed).toBe(false);
    expect(res.reason).toContain("Drying isn't finished");
  });

  it("allows closing without sign-off when the goal is met and readings are valid", async () => {
    const res = await close({
      goalRecords: [goal({ signedOffBy: null, signedOffAt: null })],
      readings: liveSet,
    });
    expect(res.passed).toBe(true);
  });

  it("blocks when the baseline or monitoring reading was invalidated", async () => {
    const invalidated = new Date();
    const noBaseline = await close({
      goalRecords: [goal()],
      readings: [
        reading({ isBaseline: true, invalidatedAt: invalidated }),
        reading({ isMonitoringPoint: true }),
      ],
    });
    const noMonitoring = await close({
      goalRecords: [goal()],
      readings: [
        reading({ isBaseline: true }),
        reading({ isMonitoringPoint: true, invalidatedAt: invalidated }),
      ],
    });
    expect(noBaseline.passed).toBe(false);
    expect(noBaseline.reason).toContain("no valid baseline reading");
    expect(noMonitoring.passed).toBe(false);
    expect(noMonitoring.reason).toContain("no valid monitoring reading");
  });

  it("treats a job whose only readings are invalidated, with no goal record, as no drying requirement", async () => {
    const res = await close({
      readings: [reading({ isBaseline: true, invalidatedAt: new Date() })],
    });
    expect(res.passed).toBe(true);
  });
});

describe("RA-8806 issue_invoice past the read cap", () => {
  it("refuses when the report holds more invoices than were read, even with an issued one among them", async () => {
    const many = Array.from({ length: 51 }, () =>
      invoice({ status: "SENT", amountDue: 110000 }),
    );
    const res = await issueInvoiceGuard(
      fakeDb({ invoices: many }),
      ctx("issue_invoice"),
    );
    expect(res.passed).toBe(false);
    expect(res.reason).toContain("More than 50");
  });

  it("gives the read cap as the reason when the issued invoice is older than the rows read", async () => {
    const issued = invoice({ status: "SENT", amountDue: 110000 });
    const drafts = Array.from({ length: 50 }, () =>
      invoice({ status: "DRAFT" }),
    );
    const res = await issueInvoiceGuard(
      fakeDb({ invoices: [issued, ...drafts] }),
      ctx("issue_invoice"),
    );
    expect(res.passed).toBe(false);
    expect(res.reason).toContain("More than 50");
  });
});

describe("RA-8806 a refusal only asks for what can be done", () => {
  it("treats a report whose only invoice is CANCELLED as having no invoice", async () => {
    const res = await issueInvoiceGuard(
      fakeDb({ invoices: [invoice({ status: "CANCELLED" })] }),
      ctx("issue_invoice"),
    );
    expect(res.passed).toBe(false);
    expect(res.reason).toBe("No Invoice for this report");
    expect(res.snapshot).toEqual({});
  });

  it("names the draft that can be sent, not a newer CANCELLED invoice", async () => {
    const draft = invoice({ status: "DRAFT", invoiceNumber: "RA-2026-0051" });
    const cancelled = invoice({
      status: "CANCELLED",
      invoiceNumber: "RA-2026-0052",
    });
    const res = await issueInvoiceGuard(
      fakeDb({ invoices: [draft, cancelled] }),
      ctx("issue_invoice"),
    );
    expect(res.passed).toBe(false);
    expect(res.reason).toContain("RA-2026-0051");
    expect(res.reason).not.toContain("RA-2026-0052");
    expect(res.snapshot.invoiceId).toBe(draft.id);
  });

  it.each(["WRITTEN_OFF", "REFUNDED"])(
    "does not ask the user to send a %s invoice",
    async (status) => {
      const res = await issueInvoiceGuard(
        fakeDb({ invoices: [invoice({ status })] }),
        ctx("issue_invoice"),
      );
      expect(res.passed).toBe(false);
      expect(res.reason).not.toContain("must be sent");
      expect(res.reason).toContain("new invoice");
    },
  );

  // The user who created an invoice need not be the person looking at the claim.
  it.each([
    ["issue_invoice", issueInvoiceGuard],
    ["record_payment", recordPaymentGuard],
    ["close_claim", closeClaimGuard],
  ] as const)(
    "%s says who can act on a draft that blocks it",
    async (key, guard) => {
      const res = await guard(
        fakeDb({ invoices: [invoice({ status: "DRAFT" })] }),
        ctx(key),
      );
      expect(res.passed).toBe(false);
      expect(res.reason).toContain("person who created");
    },
  );

  it.each([
    ["record_payment", recordPaymentGuard],
    ["close_claim", closeClaimGuard],
  ] as const)(
    "%s says who can act on an unpaid issued invoice",
    async (key, guard) => {
      const res = await guard(
        fakeDb({ invoices: [invoice({ status: "SENT", amountDue: 110000 })] }),
        ctx(key),
      );
      expect(res.passed).toBe(false);
      expect(res.reason).toContain("not settled");
      expect(res.reason).toContain("person who created");
    },
  );

  it("names a creator step only for a draft or issued invoice", async () => {
    const res = await closeClaimGuard(
      fakeDb({ invoices: [invoice({ status: "REFUNDED" })] }),
      ctx("close_claim"),
    );
    expect(res.passed).toBe(false);
    expect(res.reason).not.toContain("person who created");
  });
});
