import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const getServerSession = vi.hoisted(() => vi.fn());
const inspectionFindFirst = vi.hoisted(() => vi.fn());
const pilotObservationCreate = vi.hoisted(() => vi.fn());
const pilotObservationFindMany = vi.hoisted(() => vi.fn());
const verifyAdminFromDb = vi.hoisted(() => vi.fn());
const verifyPlatformSupportOperator = vi.hoisted(() => vi.fn());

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

  it("keeps a closed survey apart from the ratings", async () => {
    const send = (value: number, group = "nir") =>
      POST(
        new NextRequest("http://localhost/api/pilot/observations", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            host: "localhost",
            origin: "http://localhost",
          },
          body: JSON.stringify({
            claimId: "CLAIM-005",
            observationType: "technician_survey_dismissed",
            value,
            group,
          }),
        }),
      );
    expect((await send(0)).status).toBe(201);
    expect(pilotObservationCreate.mock.calls[0][0].data.observationType).toBe(
      "technician_survey_dismissed",
    );
    expect((await send(5)).status).toBe(400);
    expect((await send(0, "neither")).status).toBe(400);
  });

  it.each([
    ["nothing", null],
    ["a list", []],
    ["half a star", { value: 3.5 }],
    ["no star", { value: 0 }],
    ["a rating for no group", { value: 4, group: "" }],
    ["an inspection that is not text", { value: 4, inspectionId: { contains: "" } }],
  ])("refuses %s", async (_name, sent) => {
    const response = await POST(
      new NextRequest("http://localhost/api/pilot/observations", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: "localhost",
          origin: "http://localhost",
        },
        body: JSON.stringify(
          sent && !Array.isArray(sent)
            ? { claimId: "CLAIM-005", observationType: "technician_survey", ...sent }
            : sent,
        ),
      }),
    );
    expect(response.status).toBe(400);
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

  it("returns the platform-wide list to platform-support staff", async () => {
    const response = await GET(getRequest());

    expect(response.status).toBe(200);
    expect(pilotObservationFindMany).toHaveBeenCalled();
  });

  it("lists every observation, newest first", async () => {
    const rows = Array.from({ length: 1_001 }, (_, i) => ({
      id: String(i).padStart(5, "0"),
      claimId: "CLAIM-004",
      createdAt: new Date(i),
    }));
    pilotObservationFindMany.mockImplementation(
      async ({ cursor, take }: { cursor?: { id: string }; take: number }) => {
        const from = cursor ? rows.findIndex((r) => r.id === cursor.id) + 1 : 0;
        return rows.slice(from, from + take);
      },
    );
    const body = await (await GET(getRequest())).json();
    expect(body.total).toBe(1_001);
    expect(body.observations[0].id).toBe("01000");
  });
});
