/**
 * RA-8806 source guard: in lib/progress/guards, only claim-invoices.ts may
 * read invoices or invoice payments, or name an invoice state.
 *
 * Why: three guards each typed their own rule for "which invoice belongs to
 * this claim". One asked for the exact state SENT; two read only the newest
 * invoice. A fourth copy would bring the dead ends back.
 */

import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { INVOICE_STATUSES } from "@/lib/invoice-status";

const GUARDS_DIR = path.join(process.cwd(), "lib", "progress", "guards");
const OWNER = "claim-invoices.ts";

const INVOICE_READ =
  /\b(invoice|invoicePayment)\s*\??\.\s*(find\w*|count|aggregate|groupBy)\b/;

function stateLiteral(status: string): RegExp {
  return new RegExp(`["'\`]${status}["'\`]`);
}

/** Every way a file breaks the rule. Empty means the file is clean. */
export function violations(source: string): string[] {
  const found: string[] = [];
  const read = source.match(INVOICE_READ);
  if (read) found.push(`reads ${read[0]}`);
  for (const status of INVOICE_STATUSES) {
    if (stateLiteral(status).test(source)) {
      found.push(`names the invoice state ${status}`);
    }
  }
  return found;
}

function guardFiles(): string[] {
  return readdirSync(GUARDS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => entry.name)
    .sort();
}

describe("RA-8806 one reader of a claim's invoices", () => {
  it("the detector flags a planted read and a planted state name", () => {
    expect(
      violations("await prisma.invoice.findFirst({ where: { reportId } })"),
    ).toEqual(["reads invoice.findFirst"]);
    expect(
      violations("await prisma.invoicePayment.count({ where: {} })"),
    ).toEqual(["reads invoicePayment.count"]);
    expect(violations('if (invoice.status !== "PAID") {}')).toEqual([
      "names the invoice state PAID",
    ]);
    expect(violations("where: { status: 'SENT' }")).toEqual([
      "names the invoice state SENT",
    ]);
    expect(violations('status: "PENDING", severity: "HIGH"')).toEqual([]);
  });

  it("looks at the real guard files", () => {
    const files = guardFiles();
    expect(files).toContain(OWNER);
    expect(files).toContain("invoice.ts");
    expect(files).toContain("dispute.ts");
    expect(files.length).toBeGreaterThanOrEqual(8);
  });

  it("the owner itself is seen by the detector (so the scan is not blind)", () => {
    const owner = readFileSync(path.join(GUARDS_DIR, OWNER), "utf8");
    expect(violations(owner).length).toBeGreaterThan(0);
  });

  it("no guard file except the owner reads invoices or names an invoice state", () => {
    const offenders: Record<string, string[]> = {};
    for (const name of guardFiles()) {
      if (name === OWNER) continue;
      const found = violations(
        readFileSync(path.join(GUARDS_DIR, name), "utf8"),
      );
      if (found.length > 0) offenders[name] = found;
    }
    expect(offenders).toEqual({});
  });

  it("the money guards go through the owner", () => {
    // Closing counts only invoices under the job's own invoice accounts.
    for (const [name, call] of [
      ["invoice.ts", "loadClaimInvoices(db, ctx.reportId)"],
      ["dispute.ts", "loadClaimInvoices(db, ctx.reportId, ctx.invoiceOwnerIds)"],
    ]) {
      const source = readFileSync(path.join(GUARDS_DIR, name), "utf8");
      expect(source).toMatch(/from "\.\/claim-invoices"/);
      expect(source).toContain(call);
    }
  });
});
