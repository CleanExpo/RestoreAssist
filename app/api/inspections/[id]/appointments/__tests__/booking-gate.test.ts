/**
 * Founder ruling 17/12/2026: "If there was no authority form signed and no
 * deposit paid, we didn't book the job in." The business's own booking rules
 * gate POST /api/inspections/:id/appointments; a permitted role may book
 * anyway with a reason, which is recorded.
 *
 * Uses the real gate (lib/authority-forms/booking-gate) over a mocked database.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: vi.fn(),
}));
const session = vi.fn();
vi.mock("next-auth", () => ({ getServerSession: (...a: unknown[]) => session(...a) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
const resolveWrite = vi.fn();
vi.mock("@/lib/auth/assert-tenancy", () => ({
  resolveInspectionWrite: (...a: unknown[]) => resolveWrite(...a),
  assertInspectionReadable: vi.fn(),
}));
vi.mock("@/lib/scheduling/appointment-notice", () => ({ notifyTechnicianOfBooking: vi.fn() }));

const userFindUnique = vi.fn();
const inspectionFindUnique = vi.fn();
const workspaceFindUnique = vi.fn();
const sigFindFirst = vi.fn();
const invoiceFindMany = vi.fn();
const appointmentCreate = vi.fn();
const auditCreate = vi.fn();
const commsCreate = vi.fn();
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: (...a: unknown[]) => userFindUnique(...a), findFirst: vi.fn() },
    organization: { findUnique: vi.fn().mockResolvedValue({ timezone: "Australia/Brisbane", country: "AU" }) },
    inspection: { findUnique: (...a: unknown[]) => inspectionFindUnique(...a) },
    workspace: { findUnique: (...a: unknown[]) => workspaceFindUnique(...a) },
    authorityFormSignature: { findFirst: (...a: unknown[]) => sigFindFirst(...a) },
    invoice: { findMany: (...a: unknown[]) => invoiceFindMany(...a) },
    estimate: { findFirst: vi.fn().mockResolvedValue(null) },
    jobAppointment: { create: (...a: unknown[]) => appointmentCreate(...a) },
    auditLog: { create: (...a: unknown[]) => auditCreate(...a) },
    jobCommsEvent: { create: (...a: unknown[]) => commsCreate(...a) },
    report: { findUnique: vi.fn().mockResolvedValue({ workspaceId: "ws-1" }) },
  },
}));

import { POST } from "../route";

const RULES = {
  autoSendAuthorityForm: true,
  authorityFormIncludeRates: false,
  bookingRequiresSignedAuthority: true,
  bookingRequiresDeposit: false,
  bookingDepositMode: null,
  bookingDepositCents: null,
  bookingDepositPercent: null,
  bookingOverrideRole: "OWNER_OR_MANAGER",
  firstReportRelease: "NONE",
};

function post(body: Record<string, unknown>) {
  return POST(
    new NextRequest("http://localhost/api/inspections/insp-1/appointments", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: "insp-1" }) },
  );
}
const booking = { startsAt: "2026-12-20T00:00:00Z", endsAt: "2026-12-20T02:00:00Z" };

let role = "MANAGER";
beforeEach(() => {
  vi.clearAllMocks();
  role = "MANAGER";
  session.mockResolvedValue({ user: { id: "u-1" } });
  resolveWrite.mockResolvedValue({ ok: true, data: { id: "insp-1" } });
  userFindUnique.mockImplementation(async () => ({ role, organizationId: "org-1" }));
  inspectionFindUnique.mockResolvedValue({
    reportId: "rep-1",
    workspaceId: "ws-1",
    report: { workspaceId: "ws-1", user: { organizationId: "org-1" } },
  });
  workspaceFindUnique.mockResolvedValue(RULES);
  sigFindFirst.mockResolvedValue(null);
  invoiceFindMany.mockResolvedValue([]);
  appointmentCreate.mockImplementation(async ({ data }: { data: object }) => ({ id: "a-1", ...data }));
  auditCreate.mockResolvedValue({});
  commsCreate.mockResolvedValue({});
});

describe("booking gate on POST appointments", () => {
  it("refuses to book while the authority form is unsigned, and books nothing", async () => {
    const res = await post(booking);
    expect(res.status).toBe(409);
    const j = await res.json();
    expect(j.code).toBe("BOOKING_RULES_UNMET");
    expect(j.error).toMatch(/hasn't signed/);
    expect(j.canOverride).toBe(true);
    expect(appointmentCreate).not.toHaveBeenCalled();
  });

  it("books once the client has signed", async () => {
    sigFindFirst.mockResolvedValue({ id: "sig-1" });
    const res = await post(booking);
    expect(res.status).toBe(201);
    expect(appointmentCreate).toHaveBeenCalledTimes(1);
  });

  it("the signature is checked on THIS job's report, not any other", async () => {
    await post(booking);
    expect(sigFindFirst.mock.calls[0][0].where.instance.reportId).toBe("rep-1");
    expect(workspaceFindUnique.mock.calls[0][0].where.id).toBe("ws-1");
  });

  it("a business with the rule switched off books as before", async () => {
    workspaceFindUnique.mockResolvedValue({ ...RULES, bookingRequiresSignedAuthority: false });
    expect((await post(booking)).status).toBe(201);
    expect(sigFindFirst).not.toHaveBeenCalled();
  });

  it("deposit below the minimum stays blocked even when signed", async () => {
    sigFindFirst.mockResolvedValue({ id: "sig-1" });
    workspaceFindUnique.mockResolvedValue({
      ...RULES,
      bookingRequiresDeposit: true,
      bookingDepositMode: "FIXED",
      bookingDepositCents: 27500,
    });
    invoiceFindMany.mockResolvedValue([{ amountPaid: 20000, amountDue: 80000, status: "PARTIALLY_PAID" }]);
    const res = await post(booking);
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/\$275\.00/);
    expect(appointmentCreate).not.toHaveBeenCalled();
  });

  it("a manager books anyway with a reason: recorded on the audit log and the chain", async () => {
    const res = await post({ ...booking, overrideReason: "Emergency make-safe tonight" });
    expect(res.status).toBe(201);
    expect(auditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        inspectionId: "insp-1",
        action: "BOOKING_RULES_OVERRIDE",
        userId: "u-1",
        changes: expect.stringContaining("Emergency make-safe tonight"),
      }),
    });
    expect(commsCreate.mock.calls[0][0].data).toEqual(
      expect.objectContaining({ kind: "BOOKING_OVERRIDE", reportId: "rep-1" }),
    );
  });

  it("owner-only business: a manager's override is refused and nothing is booked", async () => {
    workspaceFindUnique.mockResolvedValue({ ...RULES, bookingOverrideRole: "OWNER" });
    const res = await post({ ...booking, overrideReason: "Emergency make-safe tonight" });
    expect(res.status).toBe(403);
    expect(appointmentCreate).not.toHaveBeenCalled();
    expect(auditCreate).not.toHaveBeenCalled();
  });

  it("owner-only business: the owner may override", async () => {
    role = "ADMIN";
    workspaceFindUnique.mockResolvedValue({ ...RULES, bookingOverrideRole: "OWNER" });
    expect((await post({ ...booking, overrideReason: "Emergency make-safe tonight" })).status).toBe(201);
  });

  it("an inspection with no linked report is never gated", async () => {
    inspectionFindUnique.mockResolvedValue({ reportId: null, workspaceId: "ws-1", report: null });
    expect((await post(booking)).status).toBe(201);
  });
});
