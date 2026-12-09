/**
 * RA-8011 Slice C: GET /api/leads/orphans, /api/leads/[id]/history and
 * /api/leads/[id]/jobs.
 *
 * The routes are thin: session, one service call, one answer, never cached.
 * The services are replaced by spies here; their reach rules and reads are
 * proven against real Postgres in lib/leads/__tests__ (lead-orphans,
 * lead-history, lead-job-choices). Every refusal is asserted with its reason.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { expectRefused } from "@/tests/helpers/expect-refused";

const apiSession = vi.hoisted(() => vi.fn());
const services = vi.hoisted(() => ({
  findLeadOrphans: vi.fn(),
  listLeadStageHistory: vi.fn(),
  listLeadJobChoices: vi.fn(),
}));

vi.mock("@/lib/auth/get-api-session", () => ({ getApiSession: apiSession }));
vi.mock("@/lib/leads/lead-orphans", () => ({ findLeadOrphans: services.findLeadOrphans }));
vi.mock("@/lib/leads/lead-history", () => ({ listLeadStageHistory: services.listLeadStageHistory }));
vi.mock("@/lib/leads/lead-job-choices", () => ({ listLeadJobChoices: services.listLeadJobChoices }));

import * as orphansRoute from "../orphans/route";
import * as historyRoute from "../[id]/history/route";
import * as jobsRoute from "../[id]/jobs/route";

const USER = { user: { id: "user-1" } };
const REPORT = {
  kinds: {
    CLIENT_ARCHIVED: { items: [], count: 0, truncated: false },
    CLIENT_OWNER_LEFT: { items: [], count: 0, truncated: false },
    WON_JOB_GONE: { items: [], count: 0, truncated: false },
    WON_JOB_DETACHED: { items: [], count: 0, truncated: false },
    JOB_WITHOUT_LEAD: { items: [], count: 0, truncated: false },
  },
};
const HISTORY = [
  {
    fromStage: "NEW",
    toStage: "CONTACTED",
    changedAt: "2026-12-08T01:00:00.000Z",
    changedBy: { id: "admin-a", name: "Ava Admin" },
    viaPlatformOperator: false,
  },
];
const JOBS = [
  { id: "j-a", inspectionNumber: "NIR-A1", propertyAddress: "1 Example St", createdAt: "2026-12-01T00:00:00.000Z" },
];

/** The service refusals the routes map. */
const REFUSALS = {
  notFound: { ok: false, code: "NOT_FOUND", status: 404, stage: "lead-not-found", message: "Lead not found" },
  unauthorised: { ok: false, code: "UNAUTHORIZED", status: 401, stage: "reach", message: "Unauthorized" },
  internal: { ok: false, code: "INTERNAL", status: 500, stage: "orphans-read", message: "Internal server error" },
} as const;

const req = (path: string) => new NextRequest(`http://localhost${path}`);
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  apiSession.mockResolvedValue(USER);
  services.findLeadOrphans.mockResolvedValue({ ok: true, data: REPORT });
  services.listLeadStageHistory.mockResolvedValue({ ok: true, data: { history: HISTORY } });
  services.listLeadJobChoices.mockResolvedValue({ ok: true, data: { jobs: JOBS } });
});

describe("route surface", () => {
  it.each([
    ["orphans", orphansRoute],
    ["history", historyRoute],
    ["jobs", jobsRoute],
  ])("%s exports GET only", (_name, mod) => {
    const methods = Object.keys(mod).filter((k) =>
      ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"].includes(k),
    );
    expect(methods).toEqual(["GET"]);
  });
});

describe("GET /api/leads/orphans", () => {
  const get = () => orphansRoute.GET(req("/api/leads/orphans"));

  it("answers 401 without a session and never calls the service", async () => {
    apiSession.mockResolvedValue(null);
    await expectRefused(await get(), 401, /UNAUTHORIZED/);
    expect(services.findLeadOrphans).not.toHaveBeenCalled();
  });

  it("returns the report under `report`, uncached", async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ report: REPORT });
    expect(services.findLeadOrphans).toHaveBeenCalledWith(USER);
  });

  it("a failed report is a 500 with its error, never an empty report", async () => {
    services.findLeadOrphans.mockResolvedValue(REFUSALS.internal);
    const body = (await expectRefused(await get(), 500, /INTERNAL/)) as Record<string, unknown>;
    expect(body).not.toHaveProperty("report");
  });

  it("a thrown service is a 500, not a crash", async () => {
    services.findLeadOrphans.mockRejectedValue(new Error("boom"));
    await expectRefused(await get(), 500, /INTERNAL/);
  });
});

describe("GET /api/leads/[id]/history", () => {
  const get = (id = "lead-1") => historyRoute.GET(req(`/api/leads/${id}/history`), ctx(id));

  it("answers 401 without a session and never calls the service", async () => {
    apiSession.mockResolvedValue(null);
    await expectRefused(await get(), 401, /UNAUTHORIZED/);
    expect(services.listLeadStageHistory).not.toHaveBeenCalled();
  });

  it("returns the history for the id in the path, uncached", async () => {
    const res = await get("lead-7");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ history: HISTORY });
    expect(services.listLeadStageHistory).toHaveBeenCalledWith(USER, "lead-7");
  });

  it("maps a lead out of reach to 404 Lead not found", async () => {
    services.listLeadStageHistory.mockResolvedValue(REFUSALS.notFound);
    await expectRefused(await get(), 404, /Lead not found/);
  });

  it("a thrown service is a 500, not a crash", async () => {
    services.listLeadStageHistory.mockRejectedValue(new Error("boom"));
    await expectRefused(await get(), 500, /INTERNAL/);
  });
});

describe("GET /api/leads/[id]/jobs", () => {
  const get = (id = "lead-1") => jobsRoute.GET(req(`/api/leads/${id}/jobs`), ctx(id));

  it("answers 401 without a session and never calls the service", async () => {
    apiSession.mockResolvedValue(null);
    await expectRefused(await get(), 401, /UNAUTHORIZED/);
    expect(services.listLeadJobChoices).not.toHaveBeenCalled();
  });

  it("returns the jobs for the id in the path, uncached", async () => {
    const res = await get("lead-7");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ jobs: JOBS });
    expect(services.listLeadJobChoices).toHaveBeenCalledWith(USER, "lead-7");
  });

  it("maps a lead out of reach to 404 Lead not found", async () => {
    services.listLeadJobChoices.mockResolvedValue(REFUSALS.notFound);
    await expectRefused(await get(), 404, /Lead not found/);
  });

  it("maps a service 401 to 401", async () => {
    services.listLeadJobChoices.mockResolvedValue(REFUSALS.unauthorised);
    await expectRefused(await get(), 401, /UNAUTHORIZED/);
  });
});
