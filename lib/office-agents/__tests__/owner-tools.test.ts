import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Owner agent tools. The tenancy test is the one that matters: every query
 * every owner tool makes must carry the caller's reach, and nothing the model
 * says can change it.
 */

const calls = vi.hoisted(() => [] as { model: string; op: string; args: unknown }[]);

const prismaMock = vi.hoisted(() => {
  const rec =
    (model: string, op: string, value: unknown) =>
    async (args: unknown) => {
      calls.push({ model, op, args });
      return typeof value === "function" ? (value as (a: unknown) => unknown)(args) : value;
    };
  return {
    inspection: {
      groupBy: rec("inspection", "groupBy", [
        { status: "SUBMITTED", _count: { _all: 3 } },
        { status: "SCOPED", _count: { _all: 2 } },
      ]),
      count: rec("inspection", "count", 1),
      findMany: rec("inspection", "findMany", [
        { inspectionNumber: "NIR-2026-12-0001", status: "SCOPED", updatedAt: new Date("2026-12-07T00:00:00Z") },
      ]),
    },
    estimate: {
      count: rec("estimate", "count", 1),
      findMany: rec("estimate", "findMany", [
        { status: "SENT", totalIncGST: 4400, updatedAt: new Date("2026-12-10T00:00:00Z"), report: { title: "Kitchen leak" } },
      ]),
    },
    invoice: {
      groupBy: rec("invoice", "groupBy", [{ currency: "AUD", _count: { _all: 2 }, _sum: { amountDue: 125050 } }]),
      findMany: rec("invoice", "findMany", (args: { select?: { id?: boolean } }) =>
        args.select?.id
          ? [{ id: "inv1" }, { id: "inv2" }, { id: "inv3" }]
          : [{ invoiceNumber: "RA-2026-0007", customerName: "J Smith", amountDue: 55000, currency: "AUD", dueDate: new Date("2026-12-01T00:00:00Z") }],
      ),
    },
    paymentReminder: {
      count: rec("paymentReminder", "count", 2),
      findMany: rec("paymentReminder", "findMany", [
        { reminderType: "OVERDUE_1", scheduledFor: new Date("2026-12-15T00:00:00Z"), invoice: { invoiceNumber: "RA-2026-0007", customerName: "J Smith" } },
      ]),
    },
    report: {
      count: rec("report", "count", 1),
      findMany: rec("report", "findMany", (args: { select?: { authorityForms?: unknown; id?: boolean } }) =>
        args.select?.authorityForms
          ? [{ title: "Bathroom flood", authorityForms: [] }]
          : args.select?.id
            ? [
                { id: "rep1", title: "Lounge flood", updatedAt: new Date("2026-12-12T00:00:00Z") },
                { id: "rep2", title: "Laundry leak", updatedAt: new Date("2026-12-08T00:00:00Z") },
              ]
            : [{ title: "Bedroom ceiling", status: "DRAFT", updatedAt: new Date("2026-12-10T00:00:00Z") }],
      ),
    },
    auditLog: {
      findMany: rec("auditLog", "findMany", [{ entityId: "rep1" }]),
    },
    xeroSyncStatus: {
      findMany: rec("xeroSyncStatus", "findMany", [
        { entityId: "inv1", state: "synced" },
        { entityId: "inv2", state: "dead_letter" },
      ]),
    },
    invoicePayment: {
      count: rec("invoicePayment", "count", 4),
      groupBy: rec("invoicePayment", "groupBy", [{ currency: "AUD", _count: { _all: 2 }, _sum: { amount: 330000 } }]),
    },
  };
});

vi.mock("@/lib/prisma", () => ({ prisma: prismaMock }));
// The caller's own time zone, which holds no business figures.
vi.mock("@/lib/invoices/billing-day", () => ({ billingTimeZone: async () => "Australia/Brisbane" }));

const reachMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth/assert-tenancy", () => ({ resolveTotalsReach: reachMock }));

// Admin tool dependencies, not used by owner tools but imported by dispatch.
vi.mock("@/lib/setup/checks", () => ({
  businessProfileCheck: vi.fn(),
  brandingCheck: vi.fn(),
  pricingCheck: vi.fn(),
}));
vi.mock("@/lib/services/integrations/ai-connections", () => ({ listConfiguredAiConnections: vi.fn() }));
vi.mock("@/lib/services/integrations/select-oauth", () => ({ selectOAuthIntegration: vi.fn() }));
vi.mock("@/lib/organization-credits", () => ({ getOrganizationOwner: vi.fn() }));
vi.mock("@/lib/billing/subscription-gate", () => ({ hasActiveSubscription: vi.fn() }));

import { dispatchOfficeTool, gatherOfficeFacts, OWNER_TOOL_NAMES, OfficeToolRefusal } from "../dispatch";
import type { OfficeToolContext } from "../types";

const NOW = new Date("2026-12-17T00:00:00Z");
const CALLER_REACH = { AND: [{ OR: [{ userId: "owner-A" }] }] };

function ctxFor(userId = "owner-A"): OfficeToolContext {
  return { userId, organizationId: "org-A", session: { user: { id: userId, role: "ADMIN" } }, now: NOW };
}

/** Every `where` an owner-tool query carried, as JSON. */
function wheres(): string[] {
  return calls.map((c) => JSON.stringify((c.args as { where?: unknown }).where ?? null));
}

beforeEach(() => {
  calls.length = 0;
  reachMock.mockReset();
  reachMock.mockImplementation(async (session: { user: { id: string } }) => ({
    ok: true,
    data: { AND: [{ OR: [{ userId: session.user.id }] }] },
  }));
});

describe("owner tools: tenancy", () => {
  it("scopes every query of every owner tool to the caller's reach", async () => {
    const { results, failed } = await gatherOfficeFacts("owner", ctxFor());
    expect(failed).toEqual([]);
    expect(results).toHaveLength(OWNER_TOOL_NAMES.length);
    expect(calls.length).toBeGreaterThan(0);
    const reach = JSON.stringify(CALLER_REACH);
    for (const where of wheres()) {
      // xeroSyncStatus has no owner column: it is keyed by invoice ids that
      // were themselves read through the reach. Its ids must be those.
      if (where.includes('"entityType":"invoice"')) {
        expect(where).toContain('"in":["inv1","inv2","inv3"]');
        continue;
      }
      // AuditLog sent records are keyed by report ids read through the reach.
      if (where.includes('"entityType":"Report"')) {
        expect(where).toContain('"in":["rep1","rep2"]');
        continue;
      }
      expect(where).toContain(reach);
    }
  });

  it("asks for a single-tenant reach, with the money intent for financial reads", async () => {
    await gatherOfficeFacts("owner", ctxFor());
    const intents = reachMock.mock.calls.map((c) => c[1]).sort();
    expect(intents).toEqual(["read", "read-financial"]);
    // The session passed is the caller's own, built by the route from the DB.
    for (const c of reachMock.mock.calls) expect(c[0].user.id).toBe("owner-A");
  });

  it("refuses an id from the model before any query runs", async () => {
    for (const args of [{ workspaceId: "ws-B" }, { userId: "owner-B" }, { inspectionId: "insp-B" }]) {
      await expect(dispatchOfficeTool("owner", "get_unpaid_invoices", args, ctxFor())).rejects.toBeInstanceOf(
        OfficeToolRefusal,
      );
    }
    expect(calls).toHaveLength(0);
    expect(reachMock).not.toHaveBeenCalled();
  });

  it("refuses a call with no user, or a context whose session is someone else's", async () => {
    await expect(dispatchOfficeTool("owner", "get_week_revenue", {}, null)).rejects.toMatchObject({ status: 401 });
    const forged = { ...ctxFor("owner-A"), session: { user: { id: "owner-B", role: "ADMIN" } } };
    await expect(dispatchOfficeTool("owner", "get_week_revenue", {}, forged)).rejects.toMatchObject({ status: 401 });
    expect(calls).toHaveLength(0);
  });

  it("does not let the admin agent run an owner tool", async () => {
    await expect(dispatchOfficeTool("admin", "get_unpaid_invoices", {}, ctxFor())).rejects.toMatchObject({
      status: 403,
    });
  });

  it("refuses when the reach is refused", async () => {
    reachMock.mockResolvedValue({ ok: false, status: 403, reason: "No tenant" });
    await expect(dispatchOfficeTool("owner", "get_jobs_by_stage", {}, ctxFor())).rejects.toBeInstanceOf(
      OfficeToolRefusal,
    );
    expect(calls).toHaveLength(0);
  });
});

describe("owner tools: what each answers", () => {
  const run = async (name: string) => (await dispatchOfficeTool("owner", name, {}, ctxFor())).facts as Record<string, any>;

  it("counts open jobs by stage", async () => {
    const f = await run("get_jobs_by_stage");
    expect(f.openJobs).toBe(5);
    expect(f.byStage).toEqual({ SUBMITTED: 3, SCOPED: 2 });
  });

  it("lists stalled jobs with days since change", async () => {
    const f = await run("get_stalled_jobs");
    expect(f.count).toBe(1);
    expect(f.jobs[0]).toEqual({ jobNumber: "NIR-2026-12-0001", stage: "SCOPED", daysSinceChange: 10 });
  });

  it("lists quotes awaiting approval", async () => {
    const f = await run("get_quotes_awaiting_approval");
    expect(f.quotes[0]).toMatchObject({ job: "Kitchen leak", stage: "sent, not opened", daysWaiting: 7 });
  });

  it("reports unpaid and overdue invoices in dollars, by currency", async () => {
    const f = await run("get_unpaid_invoices");
    expect(f.unpaid).toEqual([{ currency: "AUD", count: 2, amountDue: 1250.5 }]);
    expect(f.oldestOverdue[0]).toMatchObject({ invoiceNumber: "RA-2026-0007", amountDue: 550, daysOverdue: 16 });
    expect(JSON.stringify(f)).not.toMatch(/@|customerEmail|customerPhone/);
  });

  it("lists payment reminders that are due and not sent", async () => {
    const f = await run("get_invoice_follow_ups_due");
    expect(f.due).toBe(2);
    expect(f.reminders[0]).toMatchObject({ invoiceNumber: "RA-2026-0007", daysLate: 2 });
  });

  it("lists reports needing follow-up", async () => {
    const r = await dispatchOfficeTool("owner", "get_report_follow_ups", {}, ctxFor());
    expect((r.facts as any).reports[0]).toMatchObject({ report: "Bedroom ceiling", stage: "DRAFT", daysSinceChange: 7 });
  });

  it("lists finished reports with no sent record, using Close Job's evidence", async () => {
    const r = await dispatchOfficeTool("owner", "get_reports_not_sent", {}, ctxFor());
    expect(r.facts).toMatchObject({ finishedReportsChecked: 2, sent: 1, notSent: 1 });
    expect((r.facts as any).reports).toEqual([{ report: "Laundry leak", daysSinceFinished: 9 }]);
    const audit = calls.find((c) => c.model === "auditLog")!;
    expect(JSON.stringify(audit.args)).toContain('"action":{"in":["REPORT_SENT","REPORT_DELIVERED"]}');
    const finished = calls.find((c) => c.model === "report" && JSON.stringify(c.args).includes('"COMPLETED"'))!;
    expect(JSON.stringify((finished.args as any).where)).toContain(JSON.stringify(CALLER_REACH));
    expect(r.gaps?.join(" ")).toMatch(/insurer link/);
  });

  it("never reads sent records for reports outside the caller's reach", async () => {
    await dispatchOfficeTool("owner", "get_reports_not_sent", {}, ctxFor());
    const audit = calls.find((c) => c.model === "auditLog")!;
    const where = (audit.args as { where: { entityId?: { in?: string[] } } }).where;
    expect(where.entityId?.in).toEqual(["rep1", "rep2"]);
  });

  it("lists started jobs with no signed authority form", async () => {
    const f = await run("get_authority_forms_missing");
    expect(f.jobs[0]).toEqual({ job: "Bathroom flood", formState: "no authority form created" });
    const where = wheres().find((w) => w.includes("authorityForms"))!;
    expect(where).toContain('"none":{"status":"COMPLETED"}');
  });

  it("summarises Xero sync and unreconciled payments", async () => {
    const f = await run("get_xero_reconciliation");
    expect(f).toMatchObject({
      invoicesChecked: 3,
      syncedToXero: 1,
      failedToSync: 1,
      neverSent: 1,
      paymentsNotReconciled: 4,
    });
  });

  it("totals money received in the last seven days", async () => {
    const f = await run("get_week_revenue");
    expect(f.received).toEqual([{ currency: "AUD", payments: 2, amount: 3300 }]);
  });

  it("bounds every list", async () => {
    await gatherOfficeFacts("owner", ctxFor());
    for (const c of calls.filter((c) => c.op === "findMany")) {
      expect((c.args as { take?: number }).take).toBeGreaterThan(0);
    }
  });
});
