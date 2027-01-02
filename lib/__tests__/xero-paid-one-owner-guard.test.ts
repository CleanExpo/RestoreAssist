/**
 * RA-8807 source guard: no file under lib/integrations/xero or
 * app/api/cron/sync-xero-payments sets an invoice to PAID. They call
 * lib/invoices/external-payment.ts, which writes the InvoicePayment row in the
 * same transaction.
 *
 * Why: three Xero paths each set PAID and wrote no row, so the claim step
 * "Record payment" refused a paid invoice for ever.
 *
 * Named limit: this reads source text. It sees PAID written as a literal or as
 * InvoiceStatus.PAID, not a state hidden in a variable imported from elsewhere.
 */

import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const SCANNED = ["lib/integrations/xero", "app/api/cron/sync-xero-payments"];
const PAID = `(?:["'\`]PAID["'\`]|InvoiceStatus\\.PAID\\b)`;
/** PAID as a value: after `:`, `?`, or a single `=`. Comparisons do not match. */
const SETS_PAID = new RegExp(`(?:[:?]|(?<![=!])=)\\s*${PAID}`);

function setsPaid(source: string): boolean {
  return SETS_PAID.test(source);
}

function sourceFiles(dir: string): string[] {
  return readdirSync(path.join(process.cwd(), dir), { withFileTypes: true }).flatMap((entry) => {
    const name = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "__tests__" ? [] : sourceFiles(name);
    return /\.tsx?$/.test(entry.name) ? [name] : [];
  });
}

const read = (name: string) => readFileSync(path.join(process.cwd(), name), "utf8");

describe("RA-8807 one owner settles an invoice paid in Xero", () => {
  const files = SCANNED.flatMap(sourceFiles);

  it.each([
    ["lib/integrations/xero/webhook-processor.ts", /await reconcileXeroInvoice\(/],
    ["app/api/cron/sync-xero-payments/route.ts", /await reconcileXeroInvoice\(/],
    ["lib/integrations/xero/reconcile-invoice.ts", /await applyExternalBalance\(/],
  ])("looks at the real files, and they go through the owner: %s", (name, call) => {
    expect(files).toContain(name);
    expect(read(name)).toMatch(call);
  });

  it.each([
    `await prisma.invoice.update({ where, data: { status: "PAID", amountDue: 0 } });`,
    `await prisma.invoice.update({ where, data: { ...(isPaid ? { status: 'PAID' } : {}) } });`,
    `await prisma.invoice.update({ where, data: { status: InvoiceStatus.PAID } });`,
    `await prisma.invoice.update({ where, data: { status: due === 0 ? "PAID" : "SENT" } });`,
    `data.status = "PAID";`,
  ])("flags a real file with this planted in it: %s", (planted) => {
    const real = read("lib/integrations/xero/webhook-processor.ts");
    expect(setsPaid(real)).toBe(false);
    expect(setsPaid(`${real}\n${planted}`)).toBe(true);
  });

  it("does not flag a comparison", () => {
    expect(setsPaid(`if (invoice.status === "PAID" || x.Status !== "PAID") {}`)).toBe(false);
  });

  it("no Xero file sets an invoice to PAID", () => {
    expect(files.filter((name) => setsPaid(read(name)))).toEqual([]);
  });
});
