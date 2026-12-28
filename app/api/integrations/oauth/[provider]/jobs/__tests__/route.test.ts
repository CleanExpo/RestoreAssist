import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const getServerSession = vi.fn();
const checkIntegrationAccess = vi.fn();
const integrationFindFirst = vi.fn();
const externalJobFindMany = vi.fn();
const externalClientFindFirst = vi.fn();
const clientFindFirst = vi.fn();
const reportCreate = vi.fn();
const reportFindFirst = vi.fn();
const externalJobUpdate = vi.fn();
const externalJobFindUnique = vi.fn();
const reportUpdateMany = vi.fn();

vi.mock("@/lib/auth/own-records", () =>
  import("@/lib/auth/__tests__/helpers/own-records-current-member"),
);
vi.mock("next-auth", () => ({
  getServerSession: (...args: unknown[]) => getServerSession(...args),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/integrations/subscription-guard", () => ({
  checkIntegrationAccess: (...args: unknown[]) =>
    checkIntegrationAccess(...args),
  createSubscriptionRequiredResponse: (result: unknown) => ({
    error: "Subscription required",
    result,
  }),
}));
vi.mock("@/lib/prisma", () => {
  const clients = {
    externalClient: {
      findFirst: (...args: unknown[]) => externalClientFindFirst(...args),
    },
    client: {
      findFirst: (...args: unknown[]) => clientFindFirst(...args),
    },
  };
  return { prisma: {
    ...clients,
    $transaction: (save: (tx: unknown) => unknown) =>
      save({
        ...clients,
        $queryRaw: async (query: { sql: string }) =>
          query.sql.includes("ExternalJob") ? [{ claimId: "report_8" }] : [],
        report: {
          create: (...args: unknown[]) => reportCreate(...args),
          updateMany: (...args: unknown[]) => reportUpdateMany(...args),
          findMany: async () => [{ id: "report_8" }],
        },
        externalJob: { updateMany: (...args: unknown[]) => externalJobUpdate(...args) },
        activationEvent: { count: async () => 1 },
        $executeRaw: async () => 1,
      }),
    integration: {
      findFirst: (...args: unknown[]) => integrationFindFirst(...args),
    },
    externalJob: {
      findMany: (...args: unknown[]) => externalJobFindMany(...args),
      findUnique: (...args: unknown[]) => externalJobFindUnique(...args),
    },
    report: {
      create: (...args: unknown[]) => reportCreate(...args),
      findFirst: (...args: unknown[]) => reportFindFirst(...args),
      updateMany: (...args: unknown[]) => reportUpdateMany(...args),
    },
  } };
});

import { POST } from "../route";

function postRequest(body: unknown) {
  return new NextRequest(
    "http://localhost/api/integrations/oauth/xero/jobs",
    {
      method: "POST",
      body: JSON.stringify({ jobType: "WATER", ...(body as object) }),
    },
  );
}

function routeContext() {
  return { params: Promise.resolve({ provider: "xero" }) };
}

beforeEach(() => {
  getServerSession.mockReset();
  checkIntegrationAccess.mockReset();
  integrationFindFirst.mockReset();
  externalJobFindMany.mockReset();
  externalClientFindFirst.mockReset();
  clientFindFirst.mockReset();
  reportCreate.mockReset();
  reportFindFirst.mockReset();
  externalJobUpdate.mockReset();
  externalJobFindUnique.mockReset();
  reportUpdateMany.mockReset();

  getServerSession.mockResolvedValue({ user: { id: "user_1" } });
  checkIntegrationAccess.mockResolvedValue({ isAllowed: true });
  integrationFindFirst.mockResolvedValue({ id: "integration_1" });
  reportCreate.mockResolvedValue({ id: "report_1" });
  externalJobUpdate.mockResolvedValue({ count: 1 });
});

describe("POST /api/integrations/oauth/[provider]/jobs", () => {
  it("counts one job as failed, and imports the rest, when who imported it can't be read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    externalJobFindMany.mockResolvedValue([
      { id: "job_1", externalId: "one", title: "One", claimId: null },
      { id: "job_2", externalId: "two", title: "Two", claimId: null },
    ]);
    externalJobUpdate.mockResolvedValueOnce({ count: 0 }).mockResolvedValue({ count: 1 });
    externalJobFindUnique.mockRejectedValue(Object.assign(new Error("gone"), { code: "P2003" }));
    const res = await POST(postRequest({ jobIds: ["one", "two"] }), routeContext());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ imported: 1, failed: 1, errors: [{ id: "one" }] });
  });

  it("resolves the linked Client's contactId directly (no `as any` masking a dropped column)", async () => {
    externalJobFindMany.mockResolvedValue([
      {
        id: "job_1",
        externalId: "xero-job-1",
        title: "Water damage — Unit 4",
        status: "IN_PROGRESS",
        clientExternalId: "xero-client-1",
        address: "1 Test St",
        description: "Test job",
      },
    ]);
    externalClientFindFirst.mockResolvedValue({
      id: "extclient_1",
      contactId: "client_1",
    });
    clientFindFirst.mockResolvedValue({ id: "client_1" });

    const response = await POST(postRequest({ jobIds: ["xero-job-1"] }), routeContext());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.imported).toBe(1);
    expect(reportCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ clientId: "client_1" }),
      }),
    );
  });

  it("leaves clientId undefined when the linked external client has no contactId yet", async () => {
    externalJobFindMany.mockResolvedValue([
      {
        id: "job_2",
        externalId: "xero-job-2",
        title: "Fire damage — Unit 9",
        status: "QUOTE",
        clientExternalId: "xero-client-2",
        address: "2 Test St",
        description: "Test job 2",
      },
    ]);
    externalClientFindFirst.mockResolvedValue({
      id: "extclient_2",
      contactId: null,
    });

    const response = await POST(postRequest({ jobIds: ["xero-job-2"] }), routeContext());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.imported).toBe(1);
    expect(reportCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ clientId: undefined }),
      }),
    );
  });

  it("is idempotent on re-import — does not create a second Report for an already-linked job", async () => {
    externalJobFindMany.mockResolvedValue([
      {
        id: "job_3",
        externalId: "xero-job-3",
        title: "Mould remediation",
        status: "COMPLETED",
        clientExternalId: null,
        address: "3 Test St",
        description: "Test job 3",
        claimId: "report_existing", // already imported previously
      },
    ]);
    reportFindFirst.mockResolvedValue({ id: "report_existing", hazardType: "Water" }); // link still valid

    const response = await POST(
      postRequest({ jobIds: ["xero-job-3"] }),
      routeContext(),
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.imported).toBe(1);
    expect(reportCreate).not.toHaveBeenCalled();
    expect(externalJobUpdate).not.toHaveBeenCalled();
  });

  it("re-links an external job whose Report was deleted instead of leaving it orphaned", async () => {
    externalJobFindMany.mockResolvedValue([
      {
        id: "job_4",
        externalId: "xero-job-4",
        title: "Fire damage",
        status: "IN_PROGRESS",
        clientExternalId: null,
        address: "4 Test St",
        description: "Test job 4",
        claimId: "report_deleted",
      },
    ]);
    reportFindFirst.mockResolvedValue(null); // stale link — Report no longer exists

    const response = await POST(
      postRequest({ jobIds: ["xero-job-4"] }),
      routeContext(),
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.imported).toBe(1);
    expect(reportCreate).toHaveBeenCalledTimes(1);
  });

  it("reports a partial import honestly: 200, success, imported 1, failed 1 (RA-7663)", async () => {
    const job = (id: string, externalId: string) => ({
      id,
      externalId,
      title: "Synthetic job",
      status: null,
      clientExternalId: null,
      address: null,
      description: null,
    });
    externalJobFindMany.mockResolvedValue([
      job("job_5", "xero-job-5"),
      job("job_6", "xero-job-6"),
    ]);
    reportCreate
      .mockResolvedValueOnce({ id: "report_5" })
      .mockRejectedValueOnce(new Error("rejected by the database"));

    const response = await POST(
      postRequest({ jobIds: ["xero-job-5", "xero-job-6"] }),
      routeContext(),
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.imported).toBe(1);
    expect(body.failed).toBe(1);
    expect(body.errors).toEqual([
      { id: "xero-job-6", error: expect.any(String) },
    ]);
  });

  it.each(["COMPLETED", "PAID", "INVOICED"])(
    "does not call the report finished when the job came in as %s",
    async (status) => {
      externalJobFindMany.mockResolvedValue([
        {
          id: "job_8",
          externalId: "xero-job-8",
          title: "Unit 8",
          status,
          clientExternalId: null,
          address: "8 Test St",
          description: null,
        },
      ]);
      await POST(postRequest({ jobIds: ["xero-job-8"] }), routeContext());
      expect(reportCreate.mock.calls[0][0].data.status).toBe("PENDING");
    },
  );

  it("fills every field a report needs, with the type of loss that was chosen", async () => {
    externalJobFindMany.mockResolvedValue([
      {
        id: "job_7",
        externalId: "xero-job-7",
        title: "Unit 7",
        status: "IN_PROGRESS",
        clientExternalId: "xero-client-7",
        address: "7 Test St",
        description: null,
      },
    ]);
    externalClientFindFirst.mockResolvedValue({ name: "Mock Strata", contactId: null });
    await POST(postRequest({ jobIds: ["xero-job-7"], jobType: "BIOHAZARD" }), routeContext());
    expect(reportCreate.mock.calls[0][0].data).toMatchObject({
      clientName: "Mock Strata",
      propertyAddress: "7 Test St",
      hazardType: "Biohazard",
      insuranceType: "UNKNOWN",
      status: "PENDING",
    });
  });

  it("lists a selected job that has no synced copy, once", async () => {
    externalJobFindMany.mockResolvedValue([]);
    const response = await POST(
      postRequest({ jobIds: ["gone", "gone"] }),
      routeContext(),
    );
    const body = await response.json();
    expect(response.status).toBe(422);
    expect(body.errors).toEqual([{ id: "gone", error: expect.any(String) }]);
  });

  const plainJob = { id: "job_8", externalId: "xero-job-8", title: "Unit 8", status: null, clientExternalId: null };

  it("counts a job another request imported first, without a second report", async () => {
    externalJobFindMany.mockResolvedValue([plainJob]);
    externalJobUpdate.mockResolvedValue({ count: 0 });
    externalJobFindUnique.mockResolvedValue({ claimId: "report_first" });
    reportFindFirst.mockResolvedValue({ id: "report_first", clientId: null, hazardType: "Water" });
    const response = await POST(postRequest({ jobIds: ["xero-job-8"] }), routeContext());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ imported: 1, failed: 0 });
  });

  it("says so when it is already here as another type of loss", async () => {
    externalJobFindMany.mockResolvedValue([{ ...plainJob, claimId: "report_first" }]);
    reportFindFirst.mockResolvedValue({ id: "report_first", clientId: null, hazardType: "Fire" });
    const response = await POST(postRequest({ jobIds: ["xero-job-8"] }), routeContext());
    expect(await response.json()).toMatchObject({
      imported: 0,
      failed: 1,
      errors: [{ id: "xero-job-8", error: expect.stringMatching(/Already imported as Fire/) }],
    });
    expect(reportCreate).not.toHaveBeenCalled();
  });

  it("does not count it when the other request's report cannot be found", async () => {
    externalJobFindMany.mockResolvedValue([plainJob]);
    externalJobUpdate.mockResolvedValue({ count: 0 });
    externalJobFindUnique.mockResolvedValue({ claimId: null });
    const response = await POST(postRequest({ jobIds: ["xero-job-8"] }), routeContext());
    expect(response.status).toBe(422);
    expect((await response.json()).imported).toBe(0);
  });

  it("gives a report imported before its client that client on the next import", async () => {
    externalJobFindMany.mockResolvedValue([
      { ...plainJob, clientExternalId: "xero-client-8", claimId: "report_8" },
    ]);
    reportFindFirst.mockResolvedValue({ id: "report_8", clientId: null, hazardType: "Water" });
    externalClientFindFirst.mockResolvedValue({ name: "Mock", contactId: "client_8" });
    clientFindFirst.mockResolvedValue({ id: "client_8", name: "Mock Strata Pty Ltd" });
    reportUpdateMany.mockResolvedValue({ count: 1 });
    const response = await POST(postRequest({ jobIds: ["xero-job-8"] }), routeContext());
    expect((await response.json()).imported).toBe(1);
    expect(reportCreate).not.toHaveBeenCalled();
    expect(reportUpdateMany).toHaveBeenCalledWith({
      where: { id: "report_8", clientId: null },
      data: { clientId: "client_8" },
    });
    // Only over the placeholder or the name it came with: one typed here stays.
    expect(reportUpdateMany).toHaveBeenLastCalledWith({
      where: {
        id: "report_8",
        clientName: { in: ["", "To be completed", "Mock"] },
      },
      data: { clientName: "Mock Strata Pty Ltd" },
    });
  });
  it.each([undefined, "UNKNOWN", "MOULD", "Water"])(
    "asks for the type of loss instead of guessing it (%s)",
    async (jobType) => {
      const response = await POST(postRequest({ jobIds: ["xero-job-7"], jobType }), routeContext());
      expect(response.status).toBe(400);
      expect(externalJobFindMany).not.toHaveBeenCalled();
    },
  );

  it.each([["  Unit 8  ", "Unit 8"], ["   ", "Untitled job"]])(
    "titles the report from %j",
    async (title, shown) => {
      externalJobFindMany.mockResolvedValue([{ ...plainJob, title }]);
      await POST(postRequest({ jobIds: ["xero-job-8"] }), routeContext());
      expect(reportCreate.mock.calls[0][0].data.title).toBe(shown);
    },
  );

  it("refuses ids that are not text", async () => {
    const response = await POST(postRequest({ jobIds: [{ contains: "" }] }), routeContext());
    expect(response.status).toBe(400);
    expect(externalJobFindMany).not.toHaveBeenCalled();
  });

  it("persists the selected workspace and scopes report and client links", async () => {
    integrationFindFirst.mockResolvedValue({ id: "integration_1", workspaceId: "workspace-a" });
    externalJobFindMany.mockResolvedValue([{ id: "job_a", externalId: "xero-job-a", title: "Scoped job",
      status: null, clientExternalId: "client-a", address: null, description: null, claimId: "foreign-report" }]);
    reportFindFirst.mockResolvedValue(null);
    externalClientFindFirst.mockResolvedValue({ contactId: "client-a" });
    clientFindFirst.mockResolvedValue({ id: "client-a" });

    const response = await POST(postRequest({ jobIds: ["xero-job-a"] }), routeContext());
    expect(response.status).toBe(200);
    expect(reportFindFirst).toHaveBeenCalledWith({
      where: { id: "foreign-report", userId: "user_1", workspaceId: "workspace-a" }, select: { id: true, clientId: true, hazardType: true },
    });
    expect(clientFindFirst).toHaveBeenCalledWith({
      where: { id: "client-a", userId: "user_1", workspaceId: "workspace-a" }, select: { id: true, name: true },
    });
    expect(reportCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ userId: "user_1", workspaceId: "workspace-a", clientId: "client-a" }),
    }));
  });

  it("refuses a linked client from another workspace before creating a report", async () => {
    integrationFindFirst.mockResolvedValue({ id: "integration_1", workspaceId: "workspace-a" });
    externalJobFindMany.mockResolvedValue([{ id: "job_a", externalId: "xero-job-a", title: "Scoped job",
      status: null, clientExternalId: "client-a", address: null, description: null }]);
    externalClientFindFirst.mockResolvedValue({ contactId: "foreign-client" });
    clientFindFirst.mockResolvedValue(null);

    const response = await POST(postRequest({ jobIds: ["xero-job-a"] }), routeContext());
    expect(response.status).toBe(422);
    expect((await response.json()).imported).toBe(0);
    expect(reportCreate).not.toHaveBeenCalled();
  });
});

// These tests cover route policy/import behaviour; provider identity has dedicated real-service regressions.
vi.mock("@/lib/services/integrations/select-oauth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/services/integrations/select-oauth")>();
  return { ...actual, selectOAuthIntegration: vi.fn(async (input: { prisma: any; userId: string; provider: string; requireReady?: boolean }) => {
    const row = await input.prisma.integration.findFirst({ where: { userId: input.userId, provider: input.provider,
      ...(input.requireReady ? { status: { in: ["CONNECTED", "ERROR", "SYNCING"] } } : {}) } });
    return row ? { ok: true, data: row } : { ok: false, reason: "NOT_FOUND" };
  }) };
});
