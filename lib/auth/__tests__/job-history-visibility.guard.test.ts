/**
 * RA-8066 guard gate: a route or page that reads a job's audit rows goes
 * through the one owner of what a technician may read
 * (lib/auth/job-history-visibility.ts), or states why it does not need to.
 * Also pins the allow-list itself.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { auditRowsFor, claimFor } from "../job-history-visibility";

const APP = path.resolve(__dirname, "../../../app");

const READS_AUDIT_ROWS =
  /\b(?:prisma|tx|db)\.auditLog\.(?:find\w*|count|aggregate|groupBy)\b|\bauditLogs\s*:\s*\{/;
const USES_OWNER = /\bauditRowsFor\s*\(/;

/** Files that read audit rows and send none of them to a technician. */
const SENDS_NO_ROW: Record<string, string> = {
  "dashboard/inspections/[id]/page.tsx":
    "a browser component: the match is a type, the rows come from the job route",
  "api/inspections/[id]/comms-readiness/route.ts":
    "reads the timestamps of three named non-invoice events",
  "api/invoices/[id]/route.ts":
    "invoice audit rows on a route whose whole answer is money (assertMoneyViewer)",
};

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (name === "__tests__" || name === "node_modules") return [];
    if (statSync(full).isDirectory()) return sources(full);
    return /\.(ts|tsx)$/.test(name) ? [full] : [];
  });
}

function unowned(files: Record<string, string>): string[] {
  return Object.entries(files)
    .filter(([file, text]) => !SENDS_NO_ROW[file] && READS_AUDIT_ROWS.test(text))
    .filter(([, text]) => !USES_OWNER.test(text))
    .map(([file]) => file)
    .sort();
}

const appFiles = Object.fromEntries(
  sources(APP).map((full) => [
    path.relative(APP, full).split(path.sep).join("/"),
    readFileSync(full, "utf8"),
  ]),
);

describe("job history visibility guard gate", () => {
  it("every reader of job audit rows under app/ uses the owner", () => {
    expect(unowned(appFiles)).toEqual([]);
  });

  it("finds the readers it is meant to guard", () => {
    const owned = Object.entries(appFiles)
      .filter(([, text]) => READS_AUDIT_ROWS.test(text) && USES_OWNER.test(text))
      .map(([file]) => file);
    expect(owned).toEqual(
      expect.arrayContaining([
        "api/inspections/[id]/route.ts",
        "api/inspections/[id]/activity/route.ts",
        "api/inspections/[id]/audit/route.ts",
      ]),
    );
  });

  it("fails on a new reader that skips the owner", () => {
    expect(
      unowned({
        "api/planted/route.ts": "await prisma.auditLog.findMany({ where })",
        "api/planted-include/route.ts": "include: { auditLogs: { take: 5 } }",
      }),
    ).toEqual(["api/planted-include/route.ts", "api/planted/route.ts"]);
  });

  it("leaves a money viewer's query as written", () => {
    const where = { inspectionId: "i" };
    expect(auditRowsFor(where, true)).toBe(where);
  });

  it("allows a technician listed record types and named events only", () => {
    const [asked, allowed] = auditRowsFor({ inspectionId: "i" }, false)
      .AND as Array<{ OR?: Array<Record<string, { in: string[] } | null>> }>;
    expect(asked).toEqual({ inspectionId: "i" });
    const types = allowed!.OR![0]!.entityType!.in;
    const untyped = allowed!.OR![1]!.action!.in;
    expect(types).not.toContain("Invoice");
    expect(types).not.toContain("Estimate");
    expect(untyped).toEqual(["AI_GENERATED_CLOSE_SUMMARY", "JOB_HANDED_OVER"]);
  });

  it("sends a caller without money named claim fields only", () => {
    const data = {
      progress: { id: "c", currentState: "CLOSED", laterColumn: "x" },
      recentTransitions: [
        {
          id: "t",
          toState: "CLOSED",
          guardSnapshot: { invoiceStatus: "PAID" },
          integrationReceipts: { xero: "inv_1" },
          laterColumn: "x",
        },
      ],
    };
    expect(claimFor(data, true)).toBe(data);
    expect(claimFor(data, false)).toEqual({
      progress: { id: "c", currentState: "CLOSED" },
      recentTransitions: [{ id: "t", toState: "CLOSED" }],
    });
  });
});
