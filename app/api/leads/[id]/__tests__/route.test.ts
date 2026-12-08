/**
 * RA-8011 Slice B: GET, PATCH and DELETE /api/leads/[id].
 *
 * The service is a spy; see app/api/leads/__tests__/route.test.ts for why.
 * What is proven here is the route's own work: the If-Match precondition, its
 * refusal order, what the service is handed, and how each failure is worded.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { expectRefused } from "@/tests/helpers/expect-refused";

const session = vi.hoisted(() => vi.fn());
const apiSession = vi.hoisted(() => vi.fn());
const service = vi.hoisted(() => ({
  getLead: vi.fn(),
  updateLead: vi.fn(),
  deleteLead: vi.fn(),
}));

vi.mock("next-auth", () => ({ getServerSession: session }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/auth/get-api-session", () => ({ getApiSession: apiSession }));
vi.mock("@/lib/leads/lead-service", () => service);

import { DELETE, GET, PATCH } from "../route";
import * as routeModule from "../route";

const UPDATED = new Date("2026-12-08T00:00:00.000Z");
const ETAG = '"2026-12-08T00:00:00.000Z"';
const LEAD = {
  id: "lead-1",
  clientId: "client-1",
  stage: "NEW",
  source: "WEB",
  summary: "Roof leak",
  notes: null,
  lostReason: null,
  inspectionId: null,
  stageChangedAt: UPDATED,
  createdAt: UPDATED,
  updatedAt: UPDATED,
};
const ctx = { params: Promise.resolve({ id: "lead-1" }) };

function patch(body: unknown, ifMatch: string | null = ETAG) {
  return new NextRequest("http://localhost/api/leads/lead-1", {
    method: "PATCH",
    headers: ifMatch === null ? {} : { "if-match": ifMatch },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}
const plain = (method: string) =>
  new NextRequest("http://localhost/api/leads/lead-1", { method });

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  session.mockResolvedValue({ user: { id: "user-1" } });
  apiSession.mockResolvedValue({ user: { id: "user-1" } });
  service.getLead.mockResolvedValue({ ok: true, data: LEAD });
  service.updateLead.mockResolvedValue({ ok: true, data: LEAD });
  service.deleteLead.mockResolvedValue({ ok: true, data: null });
});

describe("route surface", () => {
  it("exports GET, PATCH and DELETE and nothing else that handles a method", () => {
    const methods = Object.keys(routeModule).filter((k) =>
      ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"].includes(k),
    );
    expect(methods.sort()).toEqual(["DELETE", "GET", "PATCH"]);
  });
});

describe("GET /api/leads/[id]", () => {
  it("returns the lead with its ETag", async () => {
    const res = await GET(plain("GET"), ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get("ETag")).toBe(ETAG);
    expect((await res.json()).lead.id).toBe("lead-1");
    expect(service.getLead).toHaveBeenCalledWith({ user: { id: "user-1" } }, "lead-1");
  });

  it("answers 401 without a session and 404 for a lead out of reach", async () => {
    apiSession.mockResolvedValue(null);
    await expectRefused(await GET(plain("GET"), ctx), 401, /UNAUTHORIZED/);
    apiSession.mockResolvedValue({ user: { id: "user-1" } });
    service.getLead.mockResolvedValue({
      ok: false,
      code: "NOT_FOUND",
      status: 404,
      stage: "lead-not-found",
      message: "Lead not found",
    });
    await expectRefused(await GET(plain("GET"), ctx), 404, /Lead not found/);
  });
});

describe("PATCH /api/leads/[id]", () => {
  it("refuses a missing If-Match with 428 and writes nothing", async () => {
    const res = await PATCH(patch({ summary: "x" }, null), ctx);
    await expectRefused(res, 428, /PRECONDITION_REQUIRED/);
    expect(service.updateLead).not.toHaveBeenCalled();
  });

  it("refuses a weak If-Match with 428", async () => {
    const res = await PATCH(patch({ summary: "x" }, `W/${ETAG}`), ctx);
    await expectRefused(res, 428, /PRECONDITION_REQUIRED/);
    expect(service.updateLead).not.toHaveBeenCalled();
  });

  it("refuses an If-Match that is not a lead ETag with 400", async () => {
    const res = await PATCH(patch({ summary: "x" }, '"abc"'), ctx);
    await expectRefused(res, 400, /not a lead ETag/);
    expect(service.updateLead).not.toHaveBeenCalled();
  });

  it("answers 401 without a session before looking at headers", async () => {
    session.mockResolvedValue(null);
    await expectRefused(await PATCH(patch({ summary: "x" }, null), ctx), 401, /UNAUTHORIZED/);
  });

  it("hands the service the parsed change and the instant from the quoted If-Match", async () => {
    const res = await PATCH(patch({ summary: "Edited" }), ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get("ETag")).toBe(ETAG);
    expect(service.updateLead).toHaveBeenCalledWith(
      { user: { id: "user-1" } },
      "lead-1",
      { summary: "Edited" },
      UPDATED,
    );
  });

  it("accepts the bare ISO form of If-Match", async () => {
    await PATCH(patch({ summary: "Edited" }, "2026-12-08T00:00:00.000Z"), ctx);
    expect(service.updateLead.mock.calls[0][3]).toEqual(UPDATED);
  });

  it("refuses a body the parser refuses with 400 and never reaches the service", async () => {
    const res = await PATCH(patch({ clientId: "other" }), ctx);
    const body = (await expectRefused(res, 400, /VALIDATION/)) as {
      error: { fields: Record<string, string> };
    };
    expect(Object.keys(body.error.fields)).toEqual(["clientId"]);
    expect(service.updateLead).not.toHaveBeenCalled();
  });

  it("refuses invalid JSON with 400", async () => {
    await expectRefused(await PATCH(patch("{nope"), ctx), 400, /Invalid JSON/);
  });

  it.each([
    ["cas-stale", "CONFLICT", 409, /changed since you opened it/],
    ["won-link-taken", "INSPECTION_ALREADY_WON", 409, /INSPECTION_ALREADY_WON/],
    ["won-final", "LEAD_WON_FINAL", 409, /LEAD_WON_FINAL/],
    ["lead-read-only", "LEAD_READ_ONLY", 403, /LEAD_READ_ONLY/],
    ["lead-not-found", "NOT_FOUND", 404, /Lead not found/],
    ["inspection-out-of-reach", "NOT_FOUND", 404, /Job not found/],
  ] as const)("words the %s refusal as %s %i", async (stage, code, status, reason) => {
    const messages: Record<string, string> = {
      "cas-stale": "This lead changed since you opened it. Reload and try again.",
      "lead-not-found": "Lead not found",
      "inspection-out-of-reach": "Job not found",
    };
    service.updateLead.mockResolvedValue({
      ok: false,
      code,
      status,
      stage,
      message: messages[stage] ?? "refused",
    });
    await expectRefused(await PATCH(patch({ summary: "x" }), ctx), status, reason);
  });

  it("logs each refusal under its own stage", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    service.updateLead.mockResolvedValue({
      ok: false,
      code: "CONFLICT",
      status: 409,
      stage: "cas-stale",
      message: "stale",
    });
    await PATCH(patch({ summary: "x" }), ctx);
    const refusal = warn.mock.calls.find(([tag]) => tag === "[api-refusal]");
    expect(JSON.parse(String(refusal?.[1]))).toMatchObject({ code: "CONFLICT", stage: "cas-stale" });
  });
});

describe("DELETE /api/leads/[id]", () => {
  it("answers 204 with no body", async () => {
    const res = await DELETE(plain("DELETE"), ctx);
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
    expect(service.deleteLead).toHaveBeenCalledWith({ user: { id: "user-1" } }, "lead-1");
  });

  it("answers 401 without a session and the service's refusal otherwise", async () => {
    session.mockResolvedValue(null);
    await expectRefused(await DELETE(plain("DELETE"), ctx), 401, /UNAUTHORIZED/);
    session.mockResolvedValue({ user: { id: "user-1" } });
    service.deleteLead.mockResolvedValue({
      ok: false,
      code: "LEAD_READ_ONLY",
      status: 403,
      stage: "lead-read-only",
      message: "read only",
    });
    await expectRefused(await DELETE(plain("DELETE"), ctx), 403, /LEAD_READ_ONLY/);
  });
});
