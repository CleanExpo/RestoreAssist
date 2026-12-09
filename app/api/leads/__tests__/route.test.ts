/**
 * RA-8011 Slice B: GET and POST /api/leads.
 *
 * The routes are thin: session, headers, parse, one service call, one answer.
 * The service is replaced here by a spy, and what is asserted is what the
 * route does around it: which header refusals come before any work, what is
 * handed to the service, and how each failure is worded. The service itself,
 * its reach rules and its database writes are proven in
 * lib/leads/__tests__/lead-service.test.ts against real Postgres.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { expectRefused } from "@/tests/helpers/expect-refused";

const session = vi.hoisted(() => vi.fn());
const apiSession = vi.hoisted(() => vi.fn());
const service = vi.hoisted(() => ({
  createLead: vi.fn(),
  listLeads: vi.fn(),
  checkLeadClientWritable: vi.fn(),
  noteLeadReplay: vi.fn(),
}));
// When set, the wrapper answers from its cache as lib/idempotency does: body
// only, the replay header, and the handler never runs.
const replay = vi.hoisted(() => ({ body: null as string | null }));
const idempotent = vi.hoisted(() => vi.fn());

vi.mock("next-auth", () => ({ getServerSession: session }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/auth/get-api-session", () => ({ getApiSession: apiSession }));
vi.mock("@/lib/leads/lead-service", () => service);
vi.mock("@/lib/idempotency", () => ({
  getIdempotencyKey: (req: NextRequest) => ({
    ok: true,
    key: req.headers.get("idempotency-key")?.trim() ?? null,
  }),
  withIdempotency: async (
    request: NextRequest,
    scope: string,
    handler: (body: string) => Promise<Response>,
    options: unknown,
  ) => {
    idempotent(scope, options);
    const text = await request.text();
    if (replay.body !== null) {
      return new Response(replay.body, {
        status: 201,
        headers: { "Content-Type": "application/json", "Idempotent-Replayed": "true" },
      });
    }
    return handler(text);
  },
}));

import { GET, POST } from "../route";
import * as routeModule from "../route";

const CREATED = {
  id: "lead-1",
  clientId: "client-1",
  stage: "NEW",
  source: "WEB",
  createdAt: new Date("2026-12-08T00:00:00.000Z"),
  updatedAt: new Date("2026-12-08T00:00:00.000Z"),
};
const BODY = { clientId: "client-1", source: "WEB", summary: "Roof leak" };

function post(body: unknown, headers: Record<string, string> = { "idempotency-key": "key-00001" }) {
  return new NextRequest("http://localhost/api/leads", {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  session.mockResolvedValue({ user: { id: "user-1" } });
  apiSession.mockResolvedValue({ user: { id: "user-1" } });
  replay.body = null;
  service.checkLeadClientWritable.mockResolvedValue({ ok: true, data: { platform: false } });
  service.createLead.mockResolvedValue({ ok: true, data: CREATED });
  service.listLeads.mockResolvedValue({
    ok: true,
    data: { leads: [], pagination: { page: 1, limit: 20, total: 0, pages: 0 } },
  });
});

describe("route surface", () => {
  it("exports GET and POST and nothing else that handles a method", () => {
    const methods = Object.keys(routeModule).filter((k) =>
      ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"].includes(k),
    );
    expect(methods.sort()).toEqual(["GET", "POST"]);
  });
});

describe("POST /api/leads", () => {
  it("refuses a missing Idempotency-Key with 428 before the wrapper runs, and creates nothing", async () => {
    const res = await POST(post(BODY, {}));
    await expectRefused(res, 428, /PRECONDITION_REQUIRED/);
    expect(idempotent).not.toHaveBeenCalled();
    expect(service.createLead).not.toHaveBeenCalled();
  });

  it("refuses a blank Idempotency-Key the same way", async () => {
    const res = await POST(post(BODY, { "idempotency-key": "   " }));
    await expectRefused(res, 428, /PRECONDITION_REQUIRED/);
    expect(service.createLead).not.toHaveBeenCalled();
  });

  it("answers 401 without a session, before any header check", async () => {
    session.mockResolvedValue(null);
    const res = await POST(post(BODY, {}));
    await expectRefused(res, 401, /UNAUTHORIZED/);
    expect(idempotent).not.toHaveBeenCalled();
  });

  it("creates with 201, the exact created shape, an ETag, and the in-transaction marker", async () => {
    const res = await POST(post(BODY));
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(Object.keys(json)).toEqual(["lead"]);
    expect(Object.keys(json.lead).sort()).toEqual(
      ["clientId", "createdAt", "id", "source", "stage", "updatedAt"],
    );
    expect(res.headers.get("ETag")).toBe('"2026-12-08T00:00:00.000Z"');
    expect(res.headers.get("X-RestoreAssist-Idempotency-Completed-In-Transaction")).toBe("true");
    expect(idempotent).toHaveBeenCalledWith("user-1", { successCompletedInHandler: "when-marked" });
  });

  it("hands the service the parsed body, the session, and the raw body for the idempotency fingerprint", async () => {
    const raw = JSON.stringify(BODY);
    await POST(post(raw));
    expect(service.createLead).toHaveBeenCalledWith(
      { user: { id: "user-1" } },
      { clientId: "client-1", source: "WEB", summary: "Roof leak", notes: null },
      { scope: "user-1", key: "key-00001", path: "/api/leads", rawBody: raw },
    );
  });

  it("refuses a body the parser refuses with 400 and the field, and creates nothing", async () => {
    const res = await POST(post({ ...BODY, stage: "WON" }));
    const body = (await expectRefused(res, 400, /VALIDATION/)) as {
      error: { fields: Record<string, string> };
    };
    expect(Object.keys(body.error.fields)).toEqual(["stage"]);
    expect(service.createLead).not.toHaveBeenCalled();
  });

  it("refuses invalid JSON with 400", async () => {
    const res = await POST(post("{not json"));
    await expectRefused(res, 400, /Invalid JSON/);
    expect(service.createLead).not.toHaveBeenCalled();
  });

  it("answers a client outside write reach with 404 and the field error", async () => {
    service.createLead.mockResolvedValue({
      ok: false,
      code: "NOT_FOUND",
      status: 404,
      stage: "client-out-of-reach",
      message: "Client not found",
      fields: { clientId: "Choose a client." },
    });
    const res = await POST(post(BODY));
    const body = (await expectRefused(res, 404, /NOT_FOUND/)) as {
      error: { fields: Record<string, string> };
    };
    expect(body.error.fields).toEqual({ clientId: "Choose a client." });
  });

  it("checks the client against current write reach before a replay is answered", async () => {
    replay.body = JSON.stringify({ lead: { ...CREATED, updatedAt: CREATED.updatedAt.toISOString() } });
    service.checkLeadClientWritable.mockResolvedValue({
      ok: false,
      code: "NOT_FOUND",
      status: 404,
      stage: "client-out-of-reach",
      message: "Client not found",
      fields: { clientId: "Choose a client." },
    });
    const res = await POST(post(BODY));
    await expectRefused(res, 404, /NOT_FOUND/);
    expect(service.checkLeadClientWritable).toHaveBeenCalledWith(
      { user: { id: "user-1" } },
      "client-1",
    );
    expect(idempotent).not.toHaveBeenCalled();
  });

  it("gives a replayed 201 the ETag the first reply carried", async () => {
    replay.body = JSON.stringify({ lead: { ...CREATED, updatedAt: CREATED.updatedAt.toISOString() } });
    const res = await POST(post(BODY));
    expect(res.status).toBe(201);
    expect(res.headers.get("Idempotent-Replayed")).toBe("true");
    expect(res.headers.get("ETag")).toBe('"2026-12-08T00:00:00.000Z"');
    expect(service.createLead).not.toHaveBeenCalled();
  });

  it("reports a replay to the service's operator line with the cached lead id", async () => {
    replay.body = JSON.stringify({ lead: { ...CREATED, updatedAt: CREATED.updatedAt.toISOString() } });
    service.checkLeadClientWritable.mockResolvedValue({ ok: true, data: { platform: true } });
    const res = await POST(post(BODY));
    expect(res.status).toBe(201);
    expect(service.noteLeadReplay).toHaveBeenCalledTimes(1);
    expect(service.noteLeadReplay).toHaveBeenCalledWith({ platform: true }, "user-1", "lead-1");
  });

  it("does not report a fresh create as a replay", async () => {
    service.checkLeadClientWritable.mockResolvedValue({ ok: true, data: { platform: true } });
    const res = await POST(post(BODY));
    expect(res.status).toBe(201);
    expect(service.noteLeadReplay).not.toHaveBeenCalled();
  });

  it("marks a lost idempotency reservation uncertain so the wrapper does not cache it", async () => {
    service.createLead.mockResolvedValue({
      ok: false,
      code: "CONFLICT",
      status: 409,
      stage: "idempotency-reservation-lost",
      message: "Lead creation could not be verified; check its status before retrying",
      uncertain: true,
    });
    const res = await POST(post(BODY));
    await expectRefused(res, 409, /could not be verified/);
    expect(res.headers.get("X-RestoreAssist-Idempotency-Uncertain")).toBe("true");
  });

  it("answers an unexpected failure as a plain 500 without the cause", async () => {
    service.createLead.mockResolvedValue({
      ok: false,
      code: "INTERNAL",
      status: 500,
      stage: "create",
      message: "Internal server error",
      err: new Error("lead store failure (P2000)"),
    });
    const res = await POST(post(BODY));
    const body = (await expectRefused(res, 500, /INTERNAL/)) as { error: { message: string } };
    expect(body.error.message).toBe("Internal server error");
  });
});

describe("GET /api/leads", () => {
  const get = (query = "") => new NextRequest(`http://localhost/api/leads${query}`);

  it("answers 401 without a session", async () => {
    apiSession.mockResolvedValue(null);
    await expectRefused(await GET(get()), 401, /UNAUTHORIZED/);
    expect(service.listLeads).not.toHaveBeenCalled();
  });

  it("defaults to page 1, limit 20", async () => {
    const res = await GET(get());
    expect(res.status).toBe(200);
    expect(service.listLeads).toHaveBeenCalledWith({ user: { id: "user-1" } }, { page: 1, limit: 20 });
  });

  it("clamps page and limit before they reach the service", async () => {
    await GET(get("?page=-4&limit=9999"));
    expect(service.listLeads).toHaveBeenLastCalledWith(expect.anything(), { page: 1, limit: 100 });
    await GET(get("?page=3&limit=0"));
    expect(service.listLeads).toHaveBeenLastCalledWith(expect.anything(), { page: 3, limit: 20 });
  });

  it("passes a valid stage and client filter through", async () => {
    await GET(get("?stage=WON&clientId=client-1"));
    expect(service.listLeads).toHaveBeenCalledWith(
      expect.anything(),
      { page: 1, limit: 20, stage: "WON", clientId: "client-1" },
    );
  });

  it("passes scope=own through to the service (RA-8011 Slice C, D3)", async () => {
    await GET(get("?stage=NEW&scope=own"));
    expect(service.listLeads).toHaveBeenLastCalledWith(expect.anything(), {
      page: 1,
      limit: 20,
      stage: "NEW",
      scope: "own",
    });
  });

  it("refuses any other scope with 400 VALIDATION and the field", async () => {
    const res = await GET(get("?scope=all"));
    const body = (await expectRefused(res, 400, /Scope can only be own/)) as {
      error: { fields: Record<string, string> };
    };
    expect(Object.keys(body.error.fields)).toEqual(["scope"]);
    expect(service.listLeads).not.toHaveBeenCalled();
  });

  it("refuses an unknown stage with 400 VALIDATION and the field", async () => {
    const res = await GET(get("?stage=ARCHIVED"));
    const body = (await expectRefused(res, 400, /VALIDATION/)) as {
      error: { fields: Record<string, string> };
    };
    expect(Object.keys(body.error.fields)).toEqual(["stage"]);
    expect(service.listLeads).not.toHaveBeenCalled();
  });

  it("returns the service's page unchanged", async () => {
    service.listLeads.mockResolvedValue({
      ok: true,
      data: {
        leads: [{ id: "lead-1" }],
        pagination: { page: 1, limit: 20, total: 1, pages: 1 },
      },
    });
    const json = await (await GET(get())).json();
    expect(json).toEqual({
      leads: [{ id: "lead-1" }],
      pagination: { page: 1, limit: 20, total: 1, pages: 1 },
    });
  });

  it("maps a service refusal to its status", async () => {
    service.listLeads.mockResolvedValue({
      ok: false,
      code: "UNAUTHORIZED",
      status: 401,
      stage: "reach",
      message: "Unauthorized",
    });
    await expectRefused(await GET(get()), 401, /UNAUTHORIZED/);
  });
});
