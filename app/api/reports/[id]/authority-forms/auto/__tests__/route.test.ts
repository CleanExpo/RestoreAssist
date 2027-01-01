/**
 * The job's automatic authority form, readiness and comms chain are read and
 * changed only by people who can open the job. Another business gets a 404
 * and nothing is read, sent or changed.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const session = vi.fn();
vi.mock("next-auth", () => ({ getServerSession: (...a: unknown[]) => session(...a) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
const tenancy = vi.fn();
vi.mock("@/lib/auth/assert-tenancy", () => ({
  assertReportTenancy: (...a: unknown[]) => tenancy(...a),
}));
const reportFindUnique = vi.fn();
const reportUpdate = vi.fn();
const autoFindUnique = vi.fn();
const commsFindMany = vi.fn();
vi.mock("@/lib/prisma", () => ({
  prisma: {
    report: {
      findUnique: (...a: unknown[]) => reportFindUnique(...a),
      update: (...a: unknown[]) => reportUpdate(...a),
    },
    authorityAutoSend: { findUnique: (...a: unknown[]) => autoFindUnique(...a), deleteMany: vi.fn() },
    jobCommsEvent: { findMany: (...a: unknown[]) => commsFindMany(...a) },
    organization: { findUnique: vi.fn() },
    workspace: { findUnique: vi.fn().mockResolvedValue(null) },
  },
}));
const resend = vi.fn();
const ensure = vi.fn();
vi.mock("@/lib/authority-forms/auto-send", () => ({
  resendAutoForm: (...a: unknown[]) => resend(...a),
  ensureAutoAuthorityForm: (...a: unknown[]) => ensure(...a),
}));

import { GET, PATCH, POST } from "../route";

const params = { params: Promise.resolve({ id: "rep-other" }) };
const req = (method: string, body?: object) =>
  new NextRequest("http://localhost/api/reports/rep-other/authority-forms/auto", {
    method,
    ...(body ? { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } } : {}),
  });

beforeEach(() => {
  vi.clearAllMocks();
  session.mockResolvedValue({ user: { id: "u-other-business" } });
  tenancy.mockResolvedValue({ ok: false, status: 404, reason: "Not found" });
});

describe("another business's job", () => {
  it("GET: 404, nothing read", async () => {
    expect((await GET(req("GET"), params)).status).toBe(404);
    expect(reportFindUnique).not.toHaveBeenCalled();
    expect(commsFindMany).not.toHaveBeenCalled();
  });
  it("POST (resend): 404, nothing sent", async () => {
    expect((await POST(req("POST"), params)).status).toBe(404);
    expect(resend).not.toHaveBeenCalled();
    expect(ensure).not.toHaveBeenCalled();
  });
  it("PATCH (skip): 404, nothing changed", async () => {
    expect((await PATCH(req("PATCH", { skipAutoAuthorityForm: true }), params)).status).toBe(404);
    expect(reportUpdate).not.toHaveBeenCalled();
  });
  it("the tenancy check is asked about the job in the URL", async () => {
    await GET(req("GET"), params);
    expect(tenancy.mock.calls[0][1]).toBe("rep-other");
  });
});

describe("own job", () => {
  beforeEach(() => tenancy.mockResolvedValue({ ok: true, data: { id: "rep-own", userId: "u-1" } }));
  it("POST resends an already-sent form", async () => {
    autoFindUnique.mockResolvedValue({ instanceId: "inst-1" });
    resend.mockResolvedValue({ ok: true, message: "Sent." });
    expect((await POST(req("POST"), params)).status).toBe(200);
    expect(resend).toHaveBeenCalledWith("rep-own", { actorUserId: "u-other-business" });
  });
  it("POST sends for the first time when nothing was sent, even with the switch off", async () => {
    autoFindUnique.mockResolvedValue(null);
    ensure.mockResolvedValue({ status: "SENT", instanceId: "inst-1" });
    expect((await POST(req("POST"), params)).status).toBe(200);
    expect(ensure).toHaveBeenCalledWith("rep-own", { force: true });
  });
});
