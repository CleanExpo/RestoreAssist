import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const getServerSession = vi.hoisted(() => vi.fn());
const inspectionFindFirst = vi.hoisted(() => vi.fn());
const pilotObservationCreate = vi.hoisted(() => vi.fn());
const pilotObservationFindMany = vi.hoisted(() => vi.fn());
const verifyAdminFromDb = vi.hoisted(() => vi.fn());
const verifyPlatformSupportOperator = vi.hoisted(() => vi.fn());

vi.mock("@/lib/auth/own-records", () =>
  import("@/lib/auth/__tests__/helpers/own-records-current-member"),
);
vi.mock("next-auth", () => ({ getServerSession }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/admin-auth", () => ({
  verifyAdminFromDb,
  verifyPlatformSupportOperator,
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    inspection: { findFirst: inspectionFindFirst },
    pilotObservation: {
      create: pilotObservationCreate,
      findMany: pilotObservationFindMany,
    },
  },
}));

import { GET, POST } from "../route";

const body = {
  claimId: "CLAIM-004",
  observationType: "adjuster_session",
  value: 32,
  group: "nir",
  inspectionId: "inspection-1",
};

function request(origin: string | null = "http://localhost") {
  const headers: Record<string, string> = { "content-type": "application/json", host: "localhost" };
  if (origin) headers.origin = origin;
  return new NextRequest("http://localhost/api/pilot/observations", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  getServerSession.mockResolvedValue({ user: { id: "user-1" } });
  inspectionFindFirst.mockResolvedValue({ id: "inspection-1" });
  pilotObservationCreate.mockResolvedValue({
    id: "observation-1",
    ...body,
    recordedByUserId: "user-1",
    createdAt: new Date("2026-08-25T00:00:00.000Z"),
  });
  pilotObservationFindMany.mockResolvedValue([]);
  verifyAdminFromDb.mockResolvedValue({
    response: null,
    user: { id: "admin-A", role: "ADMIN", organizationId: "org-A" },
  });
  verifyPlatformSupportOperator.mockReturnValue({ response: null });
});

describe("POST /api/pilot/observations", () => {
  it("rejects missing Origin before auth or observation work", async () => {
    const response = await POST(request(null));
    expect(response.status).toBe(403);
    expect(getServerSession).not.toHaveBeenCalled();
    expect(inspectionFindFirst).not.toHaveBeenCalled();
    expect(pilotObservationCreate).not.toHaveBeenCalled();
  });

  it("rejects hostile Origin before auth or observation work", async () => {
    const response = await POST(request("http://evil.test"));
    expect(response.status).toBe(403);
    expect(getServerSession).not.toHaveBeenCalled();
    expect(inspectionFindFirst).not.toHaveBeenCalled();
    expect(pilotObservationCreate).not.toHaveBeenCalled();
  });

  it("accepts valid Origin and preserves auth, inspection ownership, and create checks", async () => {
    const response = await POST(request("http://localhost"));
    const json = await response.json();

    expect(response.status).toBe(201);
    expect(json.observation.id).toBe("observation-1");
    expect(getServerSession).toHaveBeenCalled();
    expect(inspectionFindFirst).toHaveBeenCalledWith({
      where: { id: "inspection-1", userId: "user-1" },
      select: { id: true },
    });
    expect(pilotObservationCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        claimId: "CLAIM-004",
        observationType: "adjuster_session",
        recordedByUserId: "user-1",
      }),
    }));
  });
});

describe("GET /api/pilot/observations", () => {
  function getRequest() {
    return new NextRequest("http://localhost/api/pilot/observations", {
      method: "GET",
      headers: { host: "localhost" },
    });
  }

  it("refuses a tenant admin who is not platform-support staff", async () => {
    // The handler's filter starts empty, so this returns every observation on
    // the platform — free-text notes plus a context Json carrying adjuster and
    // company names. Tenant ADMIN is every self-registered owner (RA-7592).
    verifyPlatformSupportOperator.mockReturnValue({
      response: new Response(JSON.stringify({ error: "Forbidden" }), {
        status: 403,
      }),
    });

    const response = await GET(getRequest());

    expect(response.status).toBe(403);
    expect(pilotObservationFindMany).not.toHaveBeenCalled();
  });

  it("reads figures only for staff, never notes, context, job or recorder (RA-9330)", async () => {
    const response = await GET(getRequest());

    expect(response.status).toBe(200);
    expect(pilotObservationFindMany).toHaveBeenCalledTimes(1);
    const { select } = pilotObservationFindMany.mock.calls[0][0];
    expect(Object.keys(select).sort()).toEqual([
      "claimId",
      "createdAt",
      "group",
      "id",
      "observationType",
      "value",
    ]);
  });
});
