import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// Adding a point completes its Idempotency-Key inside addPoint's transaction,
// so the wrapper must be told not to complete it again (Astra review, B1):
// otherwise the first keyed request commits and still answers 409.

const m = vi.hoisted(() => ({
  addPoint: vi.fn(),
  options: [] as unknown[],
  notify: vi.fn(),
}));
vi.mock("next-auth", () => ({ getServerSession: async () => ({ user: { id: "tech_1" } }) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  assertInspectionAssignedWrite: async () => ({ ok: true, data: { inspectionManyWhere: { id: "insp_1" } } }),
}));
vi.mock("@/lib/pulse/notify-client-change", () => ({ notifyClientDryingChange: m.notify }));
vi.mock("@/lib/site-visits/visit-round-writes", () => ({ addPoint: m.addPoint }));
vi.mock("@/lib/idempotency", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/idempotency")>()),
  withIdempotency: async (req: Request, _s: string, run: (b: string) => Promise<Response>, options?: unknown) => {
    m.options.push(options);
    return run(await req.text());
  },
}));

import { POST } from "../route";

const body = JSON.stringify({ room: "Kitchen", material: "plasterboard", moistureLevel: 24 });
const post = (headers: Record<string, string> = {}) =>
  POST(new NextRequest("http://localhost/api/inspections/insp_1/visits/v2/points", { method: "POST", body, headers }), {
    params: Promise.resolve({ id: "insp_1", visitId: "v2" }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  m.options = [];
  m.addPoint.mockResolvedValue({ ok: true, value: { point: { id: "p1" }, readingId: "r1" } });
});

describe("POST points", () => {
  it("with a key: completes in the transaction and tells the wrapper so", async () => {
    const res = await post({ "Idempotency-Key": "key-12345678" });
    expect(res.status).toBe(201);
    expect(m.options[0]).toMatchObject({ successCompletedInHandler: true });
    expect(m.addPoint.mock.calls[0][1].idempotency).toMatchObject({
      key: "key-12345678",
      method: "POST",
      path: "/api/inspections/insp_1/visits/v2/points",
      rawBody: body,
    });
    expect(m.notify).toHaveBeenCalledWith("insp_1");
  });

  it("without a key: the wrapper completes nothing and addPoint gets no key", async () => {
    await post();
    expect(m.options[0]).toMatchObject({ successCompletedInHandler: false });
    expect(m.addPoint.mock.calls[0][1].idempotency).toBeNull();
  });
});
