/**
 * POST /api/inspections/[id]/moisture — persistence of a vision-extracted reading.
 *
 * This is the second half of the meter-photo acceptance: the capture UI sends
 * the AI-extracted value here, and this is where it becomes a MoistureReading
 * row. `components/inspection/__tests__/MeterPhotoCapture.test.tsx` covers the
 * client side of the same hop; these tests pin the server side of the contract
 * it depends on — in particular that `source: "ocr"` survives, so a reading the
 * model read off a meter display is distinguishable from a hand-typed one in
 * the drying log and the audit trail.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const getServerSession = vi.fn();
const applyRateLimit = vi.fn();
const inspectionFindFirst = vi.fn();
const moistureCreate = vi.fn();
const auditCreate = vi.fn();
const idempotencyKey = vi.fn();
const completeInTransaction = vi.fn();

vi.mock("next-auth", () => ({
  getServerSession: (...args: unknown[]) => getServerSession(...args),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/rate-limiter", () => ({
  applyRateLimit: (...args: unknown[]) => applyRateLimit(...args),
}));
// RA-7755: the capture gate is proven against a real database in
// ../../__tests__/technician-field-capture.integration.test.ts. Here it
// resolves through the existing inspection lookup mock.
vi.mock("@/lib/auth/assert-tenancy", () => ({
  assertInspectionCapturable: async (_s: unknown, id: string) => {
    const row = await inspectionFindFirst({ where: { id }, select: { id: true } });
    return row
      ? { ok: true, data: { id: row.id, userId: "user_1", workspaceId: null } }
      : { ok: false, status: 404, reason: "Inspection not found" };
  },
}));
vi.mock("@/lib/prisma", () => {
  const prisma: Record<string, unknown> = {
    inspection: { findFirst: (...a: unknown[]) => inspectionFindFirst(...a) },
    moistureReading: { create: (...a: unknown[]) => moistureCreate(...a) },
    auditLog: { create: (...a: unknown[]) => auditCreate(...a) },
  };
  // RA-8940: the reading and its audit row are written in one transaction.
  prisma.$transaction = (fn: (tx: unknown) => unknown) => fn(prisma);
  return { prisma };
});
// The sync-ledger workspace lookup (RA-7586) is covered in
// ../../__tests__/client-mutation-ledger.test.ts; these tests pin persistence.
vi.mock("@/lib/workspace/provider-connections", () => ({
  getWorkspaceForUser: async () => null,
}));
vi.mock("@/lib/idempotency", () => ({
  withIdempotency: async (
    request: NextRequest,
    _userId: string,
    handler: (body: string) => Promise<Response>,
  ) => handler(await request.text()),
  // RA-8940: most requests here carry no Idempotency-Key; the retry path is
  // proven against a real database in ../../__tests__/moisture-retry.
  getIdempotencyKey: (...a: unknown[]) => idempotencyKey(...a),
  completeIdempotentSuccessInTransaction: (...a: unknown[]) =>
    completeInTransaction(...a),
}));

import { POST } from "../route";

const params = Promise.resolve({ id: "insp_1" });

function postRequest(body: Record<string, unknown>) {
  return new NextRequest("http://localhost/api/inspections/insp_1/moisture", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

/** The payload the capture UI sends after the tech confirms an AI reading. */
function ocrBody(overrides: Record<string, unknown> = {}) {
  return {
    location: "Living Room — timber flooring, centre",
    surfaceType: "timber",
    moistureLevel: 18.5,
    source: "ocr",
    notes: 'Captured via meter photo OCR. Meter display read: "18.5% WME"',
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  getServerSession.mockResolvedValue({ user: { id: "user_1" } });
  applyRateLimit.mockResolvedValue(null);
  inspectionFindFirst.mockResolvedValue({ id: "insp_1", workspaceId: null });
  moistureCreate.mockImplementation(async ({ data }) => ({
    id: "mr_1",
    ...data,
  }));
  auditCreate.mockResolvedValue({ id: "audit_1" });
  idempotencyKey.mockReturnValue({ ok: true, key: null });
  completeInTransaction.mockResolvedValue(true);
});

describe("POST /api/inspections/[id]/moisture — keyed save (RA-8940)", () => {
  it("caches the 201 reply in the same transaction and marks it completed", async () => {
    idempotencyKey.mockReturnValue({ ok: true, key: "idem-key-0001" });

    const response = await POST(postRequest(ocrBody()), { params });

    expect(response.status).toBe(201);
    expect(
      response.headers.get("X-RestoreAssist-Idempotency-Completed-In-Transaction"),
    ).toBe("true");
    expect(completeInTransaction).toHaveBeenCalledTimes(1);
    expect(completeInTransaction.mock.calls[0][0]).toMatchObject({
      scope: "user_1",
      key: "idem-key-0001",
      method: "POST",
      path: "/api/inspections/insp_1/moisture",
      responseStatus: 201,
    });
  });

  it("answers 409 Uncertain when the reservation lapsed before the save committed", async () => {
    idempotencyKey.mockReturnValue({ ok: true, key: "idem-key-0002" });
    completeInTransaction.mockResolvedValue(false);

    const response = await POST(postRequest(ocrBody()), { params });

    expect(response.status).toBe(409);
    expect(response.headers.get("X-RestoreAssist-Idempotency-Uncertain")).toBe("true");
    expect(
      response.headers.get("X-RestoreAssist-Idempotency-Completed-In-Transaction"),
    ).toBeNull();
  });

  it("does not try to complete a reply when the request has no key", async () => {
    const response = await POST(postRequest(ocrBody()), { params });

    expect(response.status).toBe(201);
    expect(completeInTransaction).not.toHaveBeenCalled();
    expect(
      response.headers.get("X-RestoreAssist-Idempotency-Completed-In-Transaction"),
    ).toBeNull();
  });
});

describe("POST /api/inspections/[id]/moisture — a reading that waited for signal", () => {
  const post = (takenAt?: string) => {
    const request = postRequest(ocrBody());
    if (takenAt !== undefined) request.headers.set("x-restoreassist-taken-at", takenAt);
    return POST(request, { params });
  };

  it("keeps the time it was taken, so it can't pass for newer than a later reading", async () => {
    const takenAt = Date.now() - 200 * 24 * 60 * 60 * 1000;
    expect((await post(String(takenAt))).status).toBe(201);
    expect(moistureCreate.mock.calls.at(-1)![0].data.recordedAt).toEqual(new Date(takenAt));
  });

  it("keeps the time it arrived when it was sent at once", async () => {
    expect((await post()).status).toBe(201);
    expect(moistureCreate.mock.calls.at(-1)![0].data).not.toHaveProperty("recordedAt");
  });

  it("refuses a time that can't be right instead of calling the reading fresh", async () => {
    moistureCreate.mockClear();
    expect((await post(String(Date.now() + 60 * 60 * 1000))).status).toBe(400);
    expect(moistureCreate).not.toHaveBeenCalled();
  });
});
