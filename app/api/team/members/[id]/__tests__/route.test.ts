import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { TechnicianSeatLimitReached } from "@/lib/billing/technician-seats";

// RA-6800: team member role-change (PATCH) and removal (DELETE) must re-assert
// the caller's organization in the write `where`, not only in a prior check.

const getServerSession = vi.fn();
const userFindUnique = vi.fn();
const userUpdate = vi.fn();
const apptFindMany = vi.fn().mockResolvedValue([]);
const apptUpdateMany = vi.fn().mockResolvedValue({ count: 0 });
const notificationCreate = vi.fn().mockResolvedValue({});

// J-09: seat enforcement is exercised against Postgres in
// technician-seat-enforcement.integration.test.ts; here it is a seam.
const assertTechnicianSeatAvailable = vi.fn().mockResolvedValue(undefined);
vi.mock("@/lib/billing/technician-seats", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/billing/technician-seats")>();
  return {
    ...actual,
    assertTechnicianSeatAvailable: (...a: unknown[]) => assertTechnicianSeatAvailable(...a),
  };
});

vi.mock("next-auth", () => ({
  getServerSession: (...a: unknown[]) => getServerSession(...a),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/csrf", () => ({ validateCsrf: () => null }));
vi.mock("@/lib/api-errors", () => ({
  apiError: (_r: unknown, o: { message: string; status: number }) =>
    Response.json({ error: o.message }, { status: o.status }),
  fromException: () => Response.json({ error: "server" }, { status: 500 }),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: {
      findUnique: (...a: unknown[]) => userFindUnique(...a),
      update: (...a: unknown[]) => userUpdate(...a),
    },
    jobAppointment: {
      findMany: (...a: unknown[]) => apptFindMany(...a),
      updateMany: (...a: unknown[]) => apptUpdateMany(...a),
    },
    $transaction: async (fn: (tx: unknown) => unknown) =>
      fn({
        user: { update: (...a: unknown[]) => userUpdate(...a) },
        jobAppointment: {
          findMany: (...a: unknown[]) => apptFindMany(...a),
          updateMany: (...a: unknown[]) => apptUpdateMany(...a),
        },
        notification: { create: (...a: unknown[]) => notificationCreate(...a) },
      }),
  },
}));

import { PATCH, DELETE } from "../route";

beforeEach(() => {
  vi.clearAllMocks();
  getServerSession.mockResolvedValue({ user: { id: "admin1" } });
  // currentUser (admin1) is ADMIN in org1; member1 is a USER in org1.
  userFindUnique.mockImplementation(({ where }: { where: { id: string } }) =>
    where.id === "admin1"
      ? Promise.resolve({ role: "ADMIN", organizationId: "org1" })
      : Promise.resolve({
          id: "member1",
          email: "m@x.com",
          name: "M",
          role: "USER",
          organizationId: "org1",
        }),
  );
  userUpdate.mockResolvedValue({
    id: "member1",
    email: "m@x.com",
    name: "M",
    role: "MANAGER",
    organizationId: "org1",
    createdAt: new Date(),
  });
});

const params = (id: string) => ({ params: Promise.resolve({ id }) });

describe("team/members/[id] — org-scoped writes", () => {
  it("PATCH scopes the role update to the caller's organization", async () => {
    const res = await PATCH(
      new NextRequest("http://localhost/api/team/members/member1", {
        method: "PATCH",
        body: JSON.stringify({ role: "MANAGER" }),
      }),
      params("member1"),
    );
    expect(res.status).toBe(200);
    expect(userUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "member1", organizationId: "org1" },
      }),
    );
    // Technician to manager frees a seat; nothing to check.
    expect(assertTechnicianSeatAvailable).not.toHaveBeenCalled();
  });

  it("DELETE scopes the soft-remove to the caller's organization", async () => {
    const res = await DELETE(
      new NextRequest("http://localhost/api/team/members/member1", {
        method: "DELETE",
      }),
      params("member1"),
    );
    expect(res.status).toBe(200);
    expect(userUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "member1", organizationId: "org1" },
        data: {
          organizationId: null,
          managedById: null,
          organizationLeftAt: expect.any(Date),
          organizationLeftId: "org1",
        },
      }),
    );
  });

  it("J-09: switching a manager to technician needs a free seat", async () => {
    userFindUnique.mockImplementation(({ where }: { where: { id: string } }) =>
      where.id === "admin1"
        ? Promise.resolve({ role: "ADMIN", organizationId: "org1" })
        : Promise.resolve({ id: "member1", email: "m@x.com", name: "M", role: "MANAGER", organizationId: "org1" }),
    );
    assertTechnicianSeatAvailable.mockRejectedValueOnce(new TechnicianSeatLimitReached());

    const res = await PATCH(
      new NextRequest("http://localhost/api/team/members/member1", {
        method: "PATCH",
        body: JSON.stringify({ role: "USER" }),
      }),
      params("member1"),
    );

    expect(res.status).toBe(402);
    expect(assertTechnicianSeatAvailable).toHaveBeenCalledWith(expect.anything(), "org1");
    expect(userUpdate).not.toHaveBeenCalled();
  });

  // Gap sweep 17/12/2026, item 7: removing a technician left their booked
  // visits assigned to them, so nobody turned up.
  it("DELETE unassigns the member's upcoming visits and reports them for reassignment", async () => {
    const startsAt = new Date(Date.now() + 86_400_000);
    apptFindMany.mockResolvedValueOnce([
      { id: "appt1", title: "Day 3 readings", startsAt, inspectionId: "insp1" },
    ]);
    apptUpdateMany.mockResolvedValueOnce({ count: 1 });
    const res = await DELETE(
      new NextRequest("http://localhost/api/team/members/member1", { method: "DELETE" }),
      params("member1"),
    );
    expect(res.status).toBe(200);
    const findArgs = apptFindMany.mock.calls[0][0];
    expect(findArgs.where).toEqual({
      assignedUserId: "member1",
      startsAt: { gte: expect.any(Date) },
      status: { in: ["SCHEDULED", "ACKNOWLEDGED"] },
      inspection: { user: { organizationId: "org1" } },
    });
    expect(apptUpdateMany).toHaveBeenCalledWith({
      where: { id: { in: ["appt1"] }, assignedUserId: "member1" },
      data: { assignedUserId: null, acknowledgedAt: null },
    });
    const body = await res.json();
    expect(body.visitsNeedingReassignment).toEqual([
      { id: "appt1", title: "Day 3 readings", startsAt: startsAt.toISOString(), inspectionId: "insp1" },
    ]);
    expect(body.message).toMatch(/1 booked visit now needs a technician/);
    // The list outlives the toast: the remover gets a notification linking to the schedule.
    expect(notificationCreate).toHaveBeenCalledTimes(1);
    const note = notificationCreate.mock.calls[0][0].data;
    expect(note.userId).toBe("admin1");
    expect(note.type).toBe("WARNING");
    expect(note.title).toBe("1 booked visit needs a technician");
    expect(note.message).toContain("Day 3 readings");
    expect(note.link).toBe("/dashboard/inspections/schedule");
  });

  it("DELETE with no upcoming visits sends no notification", async () => {
    const res = await DELETE(
      new NextRequest("http://localhost/api/team/members/member1", { method: "DELETE" }),
      params("member1"),
    );
    expect(res.status).toBe(200);
    expect(notificationCreate).not.toHaveBeenCalled();
  });

  it("DELETE refused for another organisation's member touches no visits", async () => {
    userFindUnique.mockImplementation(({ where }: { where: { id: string } }) =>
      where.id === "admin1"
        ? Promise.resolve({ role: "ADMIN", organizationId: "org1" })
        : Promise.resolve({ id: "member1", email: "m@x.com", name: "M", role: "USER", organizationId: "org2" }),
    );
    const res = await DELETE(
      new NextRequest("http://localhost/api/team/members/member1", { method: "DELETE" }),
      params("member1"),
    );
    expect(res.status).toBe(403);
    expect(apptFindMany).not.toHaveBeenCalled();
    expect(apptUpdateMany).not.toHaveBeenCalled();
    expect(notificationCreate).not.toHaveBeenCalled();
  });
});
