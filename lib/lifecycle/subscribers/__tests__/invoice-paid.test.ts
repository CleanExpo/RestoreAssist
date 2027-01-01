/**
 * Punch-list P1 #21 — invoice-paid subscriber.
 *
 * Observes Stripe's "Invoice.status = PAID" write and notifies the tradie.
 * Does NOT advance Inspection.status — SP-A §5.3 editability invariant:
 * every output lands in a confirmation surface; the user always confirms
 * before commit. The user (not the webhook) presses "Close Job".
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { onInvoicePaid } from "../invoice-paid";

// Who works where now, and who may see prices. The recipient rule itself is the
// real one in lib/invoices/invoice-business.ts.
const staff = vi.hoisted(() => ({
  worksFor: {} as Record<string, string>,
  blind: new Set<string>(),
  madeFor: {} as Record<string, string | null>,
}));
vi.mock("@/lib/auth/redact-money", () => ({
  canSeeMoney: async (s: { user: { id: string } }) => !staff.blind.has(s.user.id),
}));
vi.mock("@/lib/organization-credits", () => ({
  getResourceTenantOwner: async (creatorId: string) =>
    creatorId in staff.madeFor ? staff.madeFor[creatorId] : creatorId,
}));
vi.mock("@/lib/entitlements/require-addon", () => ({ getReadyWorkspaceOwnedBy: vi.fn() }));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    invoice: {
      findUnique: vi.fn(),
    },
    auditLog: {
      findFirst: vi.fn(),
      create: vi.fn(),
    },
    notification: {
      create: vi.fn(),
    },
    user: {
      findUnique: vi.fn(),
    },
  },
}));

import { prisma } from "@/lib/prisma";

const mockInvoiceFindUnique = vi.mocked(prisma.invoice.findUnique);
const mockAuditFindFirst = vi.mocked(prisma.auditLog.findFirst);
const mockAuditCreate = vi.mocked(prisma.auditLog.create);
const mockNotificationCreate = vi.mocked(prisma.notification.create);

beforeEach(() => {
  vi.clearAllMocks();
  mockAuditFindFirst.mockResolvedValue(null);
  mockAuditCreate.mockResolvedValue({} as never);
  mockNotificationCreate.mockResolvedValue({} as never);
  staff.worksFor = {};
  staff.madeFor = {};
  staff.blind.clear();
  vi.mocked(prisma.user.findUnique).mockImplementation((({ where }: { where: { id: string } }) =>
    Promise.resolve(
      staff.worksFor[where.id] ? { organization: { ownerId: staff.worksFor[where.id] } } : null,
    )) as never);
});

describe("onInvoicePaid", () => {
  it("writes a notification and audit row when the invoice links to an inspection", async () => {
    mockInvoiceFindUnique.mockResolvedValue({
      id: "inv-1",
      userId: "user-1",
      invoiceNumber: "RA-2026-0001",
      report: {
        inspection: {
          id: "insp-1",
          userId: "user-1",
        },
      },
    } as never);

    const result = await onInvoicePaid("inv-1");

    expect(result).toEqual({ ok: true, notified: true });
    expect(mockNotificationCreate).toHaveBeenCalledTimes(1);
    const notifArg = mockNotificationCreate.mock.calls[0]![0].data;
    expect(notifArg.userId).toBe("user-1");
    expect(notifArg.link).toBe("/dashboard/inspections/insp-1");
    expect(notifArg.type).toBe("SUCCESS");

    expect(mockAuditCreate).toHaveBeenCalledTimes(1);
    const auditArg = mockAuditCreate.mock.calls[0]![0].data;
    expect(auditArg.action).toBe("INVOICE_PAID_OBSERVED");
    expect(auditArg.entityType).toBe("Invoice");
    expect(auditArg.entityId).toBe("inv-1");
    expect(auditArg.inspectionId).toBe("insp-1");
  });

  it.each([
    ["a technician", true, "boss-1"],
    ["a manager", false, "creator-1"],
  ])(
    "RA-8066: paid invoice under the business owner, job created by %s",
    async (_who, blind, told) => {
      mockInvoiceFindUnique.mockResolvedValue({
        id: "inv-1",
        userId: "boss-1",
        invoiceNumber: "RA-2026-0001",
        report: { inspection: { id: "insp-1", userId: "creator-1" } },
      } as never);
      staff.worksFor["creator-1"] = "boss-1";
      if (blind) staff.blind.add("creator-1");

      await onInvoicePaid("inv-1");

      expect(mockNotificationCreate.mock.calls[0]![0].data.userId).toBe(told);
    },
  );

  describe("someone who has moved to another business", () => {
    const paid = (over: Record<string, unknown> = {}) =>
      mockInvoiceFindUnique.mockResolvedValue({
        id: "inv-1",
        userId: "maker-1",
        createdAt: new Date(),
        invoiceNumber: "RA-2026-0001",
        workspace: { ownerId: "boss-1" },
        report: { inspection: { id: "insp-1", userId: "maker-1" } },
        ...over,
      } as never);
    const told = () => mockNotificationCreate.mock.calls.map((c) => c[0].data.userId);

    it("still tells the maker while they work there (positive control)", async () => {
      paid();
      staff.worksFor["maker-1"] = "boss-1";
      await onInvoicePaid("inv-1");
      expect(told()).toEqual(["maker-1"]);
    });

    it.each([
      ["linked to a workspace", {}],
      ["with no workspace", { workspace: null }],
    ])("is not told: the owner is, for an invoice %s", async (_n, over) => {
      paid(over);
      staff.worksFor["maker-1"] = "boss-2";
      staff.madeFor["maker-1"] = "boss-1";
      await onInvoicePaid("inv-1");
      expect(told()).toEqual(["boss-1"]);
    });

    it("made the job: the invoice's maker, who still works there, is told", async () => {
      paid({ report: { inspection: { id: "insp-1", userId: "mover-1" } } });
      staff.worksFor["mover-1"] = "boss-2";
      staff.worksFor["maker-1"] = "boss-1";
      await onInvoicePaid("inv-1");
      expect(told()).toEqual(["maker-1"]);
    });

    it("tells nobody when the business cannot be proven, and reports it", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      paid({ workspace: null });
      staff.worksFor["maker-1"] = "boss-2";
      staff.madeFor["maker-1"] = null;
      const result = await onInvoicePaid("inv-1");
      expect(result).toEqual({ ok: true, notified: false, reason: "no_recipient" });
      expect(told()).toEqual([]);
      expect(mockAuditCreate).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalled();
      error.mockRestore();
    });
  });

  it("is idempotent — second call with prior audit row writes nothing", async () => {
    mockInvoiceFindUnique.mockResolvedValue({
      id: "inv-1",
      userId: "user-1",
      invoiceNumber: "RA-2026-0001",
      report: {
        inspection: {
          id: "insp-1",
          userId: "user-1",
        },
      },
    } as never);
    mockAuditFindFirst.mockResolvedValue({ id: "audit-existing" } as never);

    const result = await onInvoicePaid("inv-1");

    expect(result).toEqual({ ok: true, notified: false, reason: "already_observed" });
    expect(mockNotificationCreate).not.toHaveBeenCalled();
    expect(mockAuditCreate).not.toHaveBeenCalled();
  });

  it("logs and exits cleanly when invoice has no linked inspection (orphan)", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockInvoiceFindUnique.mockResolvedValue({
      id: "inv-orphan",
      userId: "user-1",
      invoiceNumber: "RA-2026-0002",
      report: null,
    } as never);

    const result = await onInvoicePaid("inv-orphan");

    expect(result).toEqual({ ok: true, notified: false, reason: "no_inspection_linked" });
    expect(mockNotificationCreate).not.toHaveBeenCalled();
    expect(mockAuditCreate).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("returns gracefully when the invoice row is missing", async () => {
    mockInvoiceFindUnique.mockResolvedValue(null);
    const result = await onInvoicePaid("inv-ghost");
    expect(result).toEqual({ ok: false, reason: "invoice_not_found" });
    expect(mockNotificationCreate).not.toHaveBeenCalled();
    expect(mockAuditCreate).not.toHaveBeenCalled();
  });
});
