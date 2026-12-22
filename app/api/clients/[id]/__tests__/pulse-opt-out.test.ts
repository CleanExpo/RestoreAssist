import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  findFirst: vi.fn(),
  update: vi.fn(),
  session: vi.fn(),
  heldBy: vi.fn(),
  recordPulseOptOut: vi.fn(),
  recordPulseAddressLock: vi.fn(),
}));

vi.mock("@/lib/clients/client-write-lock", () => ({ lockClientWrites: vi.fn() }));
vi.mock("next-auth", () => ({ getServerSession: h.session }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    client: { findFirst: h.findFirst, update: h.update },
    $transaction: async (
      fn: (tx: {
        client: { findFirst: typeof h.findFirst; update: typeof h.update };
        $queryRaw: typeof h.heldBy;
      }) => Promise<unknown>,
    ) => fn({ client: { findFirst: h.findFirst, update: h.update }, $queryRaw: h.heldBy }),
  },
}));
vi.mock("@/lib/pulse/opt-out", () => ({
  recordPulseOptOut: h.recordPulseOptOut,
  recordPulseAddressLock: h.recordPulseAddressLock,
}));
vi.mock("@/lib/integrations/zoho/queue", () => ({
  scheduleZohoCustomerPush: vi.fn(),
}));
vi.mock("@/lib/observability", () => ({ reportError: vi.fn() }));

import { PUT } from "../route";

const put = (body: Record<string, unknown>) =>
  PUT(
    new NextRequest("https://app.example.test/api/clients/client_a", {
      method: "PUT",
      body: JSON.stringify({
        name: "Pat",
        email: "pat@example.test",
        status: "ACTIVE",
        ...body,
      }),
    }),
    { params: Promise.resolve({ id: "client_a" }) },
  );

beforeEach(() => {
  vi.clearAllMocks();
  h.session.mockResolvedValue({ user: { id: "owner_1" } });
  h.findFirst.mockResolvedValue({
    id: "client_a",
    email: "pat@example.test",
    pulseOptOut: false,
  });
  h.update.mockResolvedValue({ id: "client_a", _count: { reports: 0 } });
  h.heldBy.mockResolvedValue([]);
  h.recordPulseOptOut.mockResolvedValue({
    records: 1,
    organizationId: "org_1",
  });
  h.recordPulseAddressLock.mockResolvedValue({
    organizationId: "org_1",
    addressTag: "tag",
  });
});

const written = () => h.update.mock.calls[0][0].data;

describe("contractor control of the client's opt-out", () => {
  it("records a withdrawal the contractor was told about", async () => {
    const res = await put({ pulseOptOut: true });

    expect(res.status).toBe(200);
    expect(written().pulseOptOut).toBe(true);
    expect(h.recordPulseOptOut).toHaveBeenCalledWith({
      clientId: "client_a",
      ownerUserId: "owner_1",
      email: "pat@example.test",
      optOutNamedClient: true,
      db: expect.objectContaining({ client: expect.any(Object) }),
    });
  });

  it("cannot clear a withdrawal", async () => {
    h.findFirst.mockResolvedValue({
      id: "client_a",
      email: "pat@example.test",
      pulseOptOut: true,
    });

    const res = await put({ pulseOptOut: false });

    expect(res.status).toBe(200);
    expect(written()).not.toHaveProperty("pulseOptOut");
    expect(h.recordPulseOptOut).not.toHaveBeenCalled();
  });

  it("locks the old address when an opted-out client's email is replaced", async () => {
    h.findFirst.mockImplementation(async ({ where }: { where: { id?: string | { not: string } } }) => {
      if (where.id && typeof where.id === "object") return null;
      return {
        id: "client_a",
        email: "old@example.test",
        pulseOptOut: true,
      };
    });

    const res = await put({ email: "new@example.test" });

    expect(res.status).toBe(200);
    expect(h.recordPulseAddressLock).toHaveBeenCalledWith({
      ownerUserId: "owner_1",
      email: "old@example.test",
      sourceClientId: "client_a",
      requireOrganisation: true,
      db: expect.objectContaining({ client: expect.any(Object) }),
    });
    expect(written().email).toBe("new@example.test");
    expect(written()).not.toHaveProperty("pulseOptOut");
  });

  it("does not report success when the address lock cannot be written", async () => {
    h.recordPulseOptOut.mockRejectedValue(
      new Error("Pulse address lock could not be written"),
    );

    const res = await put({ pulseOptOut: true });

    expect(res.status).not.toBe(200);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(h.update).not.toHaveBeenCalled();
  });

  it("does not report success when replacing an opted-out email cannot lock the old address", async () => {
    h.findFirst.mockImplementation(async ({ where }: { where: { id?: string | { not: string } } }) => {
      if (where.id && typeof where.id === "object") return null;
      return {
        id: "client_a",
        email: "old@example.test",
        pulseOptOut: true,
      };
    });
    h.recordPulseAddressLock.mockRejectedValue(
      new Error("Pulse address lock could not be written"),
    );

    const res = await put({ email: "new@example.test" });

    expect(res.status).not.toBe(200);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(h.update).not.toHaveBeenCalled();
  });

  it("records no withdrawal when another screen took the new email first", async () => {
    let conflictChecks = 0;
    h.findFirst.mockImplementation(async ({ where }: { where: { id?: string | { not: string } } }) => {
      if (where.id && typeof where.id === "object") {
        conflictChecks += 1;
        return conflictChecks > 1 ? { id: "client_b" } : null;
      }
      return { id: "client_a", email: "old@example.test", pulseOptOut: false };
    });

    const res = await put({ email: "new@example.test", pulseOptOut: true });

    expect(res.status).toBe(409);
    expect(h.recordPulseOptOut).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it.each([
    { email: "third@example.test" },
    { email: "first@example.test", pulseOptOut: true },
  ])("records nothing when another edit replaced the email first: %j", async (body) => {
    let reads = 0;
    h.findFirst.mockImplementation(async ({ where }: { where: { id?: string | { not: string } } }) => {
      if (where.id && typeof where.id === "object") return null;
      reads += 1;
      return { id: "client_a", email: reads > 1 ? "second@example.test" : "first@example.test", pulseOptOut: false };
    });

    expect((await put(body)).status).toBe(409);
    expect(h.recordPulseOptOut).not.toHaveBeenCalled();
    expect(h.recordPulseAddressLock).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it("refuses an email another client holds in an encoded form", async () => {
    h.findFirst.mockImplementation(async ({ where }: { where: { id?: string | { not: string } } }) =>
      where.id && typeof where.id === "object" ? null : { id: "client_a", email: "pat@example.test", pulseOptOut: false },
    );
    h.heldBy.mockResolvedValue([{ id: "client_b", email: "o&#x27;brien@example.test", phone: null }]);

    expect((await put({ email: "o'brien@example.test" })).status).toBe(409);
    expect(h.update).not.toHaveBeenCalled();
  });

  it("keeps an apostrophe in an email as typed", async () => {
    h.findFirst.mockImplementation(async ({ where }: { where: { id?: string | { not: string } } }) =>
      where.id && typeof where.id === "object" ? null : { id: "client_a", email: "pat@example.test", pulseOptOut: false },
    );

    await put({ email: "o'brien@example.test" });

    expect(written().email).toBe("o'brien@example.test");
  });

  it.each(["pat\uD800@example.test", "a".repeat(320) + "@example.test"])("refuses an email it would have to alter", async (email) => {
    expect((await put({ email })).status).toBe(400);
    expect(h.update).not.toHaveBeenCalled();
  });

  it("does not write back an email that was not changed", async () => {
    await put({});

    expect(written()).not.toHaveProperty("email");
  });

  it("saves nothing when an import changes the email during the save", async () => {
    h.findFirst.mockImplementation(async ({ where }: { where: { id?: string | { not: string } } }) =>
      typeof where.id === "string" ? { id: "client_a", email: "pat@example.test", pulseOptOut: false } : null);
    h.update.mockRejectedValueOnce(Object.assign(new Error("gone"), { code: "P2025" }));
    const res = await put({ email: "new@example.test" });
    expect(res.status).toBe(409);
    expect(h.update.mock.calls[0][0].where.email).toBe("pat@example.test");
  });

  it("refuses a form opened before the email was changed elsewhere", async () => {
    const res = await put({ loadedEmail: "before-the-change@example.test" });
    expect(res.status).toBe(409);
    expect(h.update).not.toHaveBeenCalled();
  });

  it("leaves it alone when the field is omitted", async () => {
    await put({});

    expect(written()).not.toHaveProperty("pulseOptOut");
  });

  it("does not treat a truthy string as a withdrawal", async () => {
    await put({ pulseOptOut: "true" });

    expect(written()).not.toHaveProperty("pulseOptOut");
  });
});
