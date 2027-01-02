/**
 * RA-7711 — POST /api/reports/initial-entry must not take its sample marking
 * from the browser. A body flag (`quickFillSample`) let any caller store a
 * real job as a hidden sample while still spending a credit and the one-shot
 * activation event. The route ignores it: nothing a client sends marks a
 * submission, its client or its report as a sample.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const getServerSession = vi.fn();
vi.mock("next-auth", () => ({
  getServerSession: (...a: unknown[]) => getServerSession(...a),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));

const userFindUnique = vi.fn();
const clientFindFirst = vi.fn();
const clientCreate = vi.fn();
const clientUpdate = vi.fn();
const reportCreate = vi.fn();
const idemComplete = vi.fn(async () => ({ count: 1 }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: (callback: (tx: unknown) => Promise<unknown>) => callback({
      $executeRaw: async () => 0,
      report: { create: (...a: unknown[]) => reportCreate(...a) },
      $queryRaw: async (...a: unknown[]) => [await clientFindFirst(...a)].filter(Boolean),
      client: {
        createManyAndReturn: async (a: { data: unknown[] }) => [await clientCreate({ ...a, data: a.data[0] })],
        update: (...a: unknown[]) => clientUpdate(...a),
      },
      idempotencyRecord: { updateMany: (...a: unknown[]) => idemComplete(...a) },
    }),
    user: { findUnique: (...a: unknown[]) => userFindUnique(...a) },
    workspaceMember: { findMany: async () => [] },
    client: {
      findFirst: (...a: unknown[]) => clientFindFirst(...a),
      create: (...a: unknown[]) => clientCreate(...a),
      update: (...a: unknown[]) => clientUpdate(...a),
    },
    report: { create: (...a: unknown[]) => reportCreate(...a) },
  },
}));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: async () => null }));
vi.mock("@/lib/idempotency", () => ({
  getIdempotencyKey: (request: Request) => ({ ok: true, key: request.headers.get("Idempotency-Key") }),
  completeIdempotentSuccessInTransaction: async (args: { tx: { idempotencyRecord: { updateMany: () => Promise<{ count: number }> } } }) =>
    (await args.tx.idempotencyRecord.updateMany()).count === 1,
  withIdempotency: async (
    request: { text: () => Promise<string> },
    _userId: string,
    cb: (raw: string) => Promise<unknown>,
  ) => cb(await request.text()),
}));
vi.mock("@/lib/api-errors", () => ({
  apiError: (_req: unknown, opts: { message: string; status: number }) =>
    new Response(JSON.stringify({ error: opts.message }), {
      status: opts.status,
    }),
  fromException: (_req: unknown, err: unknown) =>
    new Response(JSON.stringify({ error: String(err) }), { status: 500 }),
}));
vi.mock("@/lib/analytics/first-report-saved", () => ({
  recordFirstReportSaved: async () => undefined,
}));
vi.mock("@/lib/report-limits", () => ({
  canCreateReport: async () => ({ allowed: true }),
  deductCreditsAndTrackUsage: async () => undefined,
}));

import { POST } from "../route";

const QUICK_FILL_BODY = {
  clientName: "ABC Co.",
  clientContactDetails: "John Smith - 0401 987 654 - john.smith@abcco.com.au",
  propertyAddress: "123 Main Street, Suburb, NSW 2000",
  propertyPostcode: "2000",
  technicianFieldReport: "Attended site.",
};

function req(body: unknown) {
  return new NextRequest("http://localhost/api/reports/initial-entry", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json", "Idempotency-Key": "report-initial-synthetic-key" },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  getServerSession.mockResolvedValue({ user: { id: "u1" } });
  userFindUnique.mockResolvedValue({ id: "u1", subscriptionStatus: "TRIAL", trialEndsAt: new Date("2099-01-01") });
  clientFindFirst.mockResolvedValue(null);
  clientCreate.mockResolvedValue({ id: "c-new" });
  reportCreate.mockResolvedValue({ id: "r-new" });
});

describe("POST /api/reports/initial-entry ignores a browser sample flag (RA-7711)", () => {
  it("stores a submission sent with quickFillSample: true as a normal job", async () => {
    const res = await POST(req({ ...QUICK_FILL_BODY, quickFillSample: true }));
    expect(res.status).toBe(200);

    expect(clientCreate).toHaveBeenCalledTimes(1);
    expect(clientCreate.mock.calls[0][0].data).not.toHaveProperty("isSample");
    expect(clientCreate.mock.calls[0][0].data.email).toBe(
      "john.smith@abcco.com.au",
    );
    expect(reportCreate.mock.calls[0][0].data).not.toHaveProperty("isSample");
  });

  it("leaves a normal submission unmarked", async () => {
    await POST(req(QUICK_FILL_BODY));
    expect(clientCreate.mock.calls[0][0].data).not.toHaveProperty("isSample");
    expect(reportCreate.mock.calls[0][0].data).not.toHaveProperty("isSample");
  });
});

describe("POST /api/reports/initial-entry never binds a real job to a sample client (RA-7711)", () => {
  it("creates a real client when the only name match is a sample client", async () => {
    // The account holds a sample client with the same name (the setup demo,
    // or a sample written before this change). The mock honours the
    // query: a lookup that does not exclude samples finds it.
    clientFindFirst.mockImplementation(
      async (query: TemplateStringsArray) =>
        query.join("?").includes('"isSample" = false')
          ? null
          : { id: "c-sample", email: "john.smith@abcco.com.au", isSample: true },
    );

    const res = await POST(req(QUICK_FILL_BODY));
    expect(res.status).toBe(200);

    expect(clientUpdate).not.toHaveBeenCalled();
    expect(clientCreate).toHaveBeenCalledTimes(1);
    expect(reportCreate.mock.calls[0][0].data.clientId).toBe("c-new");
  });
});

describe("POST /api/reports/initial-entry keeps the whole client email (RA-8960)", () => {
  it("gives the report no client when two people's addresses are named", async () => {
    const res = await POST(req({ ...QUICK_FILL_BODY, clientContactDetails: "agent@example.com, owner@example.com" }));
    expect(res.status).toBe(200);
    expect(clientCreate).not.toHaveBeenCalled();
    expect((await res.json()).clientLinkWarning).toMatch(/one clear email address/);
  });

  it.each([
    ["0401 987 654 - o'brien@example.com", "o'brien@example.com"],
    ["0401 987 654 - name+tag@example.com", "name+tag@example.com"],
  ])("stores the whole address from %j on the new client", async (details, expected) => {
    const res = await POST(req({ ...QUICK_FILL_BODY, clientContactDetails: details }));
    expect(res.status).toBe(200);
    expect(clientCreate.mock.calls[0][0].data.email).toBe(expected);
  });

  it.each([
    ["0401 987 654 - name@example.com.au123"],
    ["0401 987 654 - 'alice@example.com"],
  ])("stores no email, not part of it, for %j", async (details) => {
    const res = await POST(req({ ...QUICK_FILL_BODY, clientContactDetails: details }));
    expect(res.status).toBe(200);
    // No address means no client record is made or matched; a shortened
    // address would have created one under someone else's mailbox.
    expect(clientFindFirst).not.toHaveBeenCalled();
    expect(clientCreate).not.toHaveBeenCalled();
  });
});
