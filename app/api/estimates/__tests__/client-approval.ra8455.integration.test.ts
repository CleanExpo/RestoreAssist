/**
 * RA-8455: a client's answer counts only for exactly what they were asked.
 * Real routes, real database. Runs only with DATABASE_URL.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/pulse/notify-client-change", () => ({
  notifyClientStepChange: async () => undefined,
}));
vi.mock("@/lib/lifecycle/subscribers/next-action", () => ({
  onNextAction: async () => undefined,
}));
const portalClient = vi.hoisted(() => ({ id: "" }));
vi.mock("@/lib/portal/require-client-auth", () => ({
  requireClientAuth: async () => ({
    ok: true,
    claims: { clientId: portalClient.id },
  }),
}));

import { prisma } from "@/lib/prisma";
import { __resetRateLimitStore } from "@/lib/rate-limiter";
import { DELETE as deleteEstimateRoute } from "@/app/api/estimates/[id]/route";
import { DELETE as deleteScopeRoute, PATCH as editScopeRoute } from "@/app/api/scopes/[id]/route";
import { DELETE as bulkDeleteClients } from "@/app/api/clients/bulk-delete/route";
import { POST as portalAnswer } from "@/app/api/portal/reports/[id]/approvals/route";
import { GET as portalReport } from "@/app/api/portal/reports/[id]/route";
import { GET as portalList } from "@/app/api/portal/reports/route";
import { askClient, openClientRequests } from "@/lib/estimate/client-approval";
import { waitsBehind } from "@/lib/__tests__/helpers/waits-behind";
import {
  PRICE,
  answer,
  estimateBody,
  move,
  people,
  removeBusinesses,
  request,
  requestApproval,
  respond,
  saveEstimate,
  saveScope,
  scopeBody,
  seedJob,
  setUpBusinesses,
  signIn,
  type Job,
} from "./pricing-fixture";

type Kind = "COST_ESTIMATE" | "SCOPE_OF_WORK";

async function quoted(tag: string) {
  const job = await seedJob("owner", tag);
  const scope = await saveScope("owner", scopeBody(job));
  expect(scope.status, JSON.stringify(scope.json)).toBe(200);
  const saved = await saveEstimate("owner", estimateBody(job, scope.json.id));
  expect(saved.status, JSON.stringify(saved.json)).toBe(200);
  portalClient.id = job.client;
  return { job, scopeId: scope.json.id as string, estimateId: saved.json.id as string };
}

async function ask(job: Job, approvalType: Kind = "COST_ESTIMATE") {
  const res = await requestApproval("owner", job, { approvalType });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json.approval.id as string;
}

const clientSays = async (
  job: Job,
  approvalId: string,
  status = "APPROVED",
  approvalType: Kind = "COST_ESTIMATE",
) =>
  answer(
    await portalAnswer(
      request("POST", `/api/portal/reports/${job.report}/approvals`, {
        approvalType,
        approvalId,
        status,
      }),
      { params: Promise.resolve({ id: job.report }) },
    ),
  );

const row = (job: Job, approvalType: Kind = "COST_ESTIMATE") =>
  prisma.reportApproval.findUnique({
    where: { reportId_approvalType: { reportId: job.report, approvalType } },
  });

/** What the audit log kept of a request that was taken away. */
const retired = async (approvalId: string) => {
  const events = await prisma.securityEvent.findMany({
    where: { userId: people.owner.id, details: { contains: `"resourceId":"${approvalId}"` } },
  });
  return events.map((e) => JSON.parse(e.details!)).find((d) => d.action === "report.approval.retire")
    ?.metadata;
};

const editScope = async (scopeId: string, change: object) => {
  signIn("owner");
  return editScopeRoute(request("PATCH", `/api/scopes/${scopeId}`, change), {
    params: Promise.resolve({ id: scopeId }),
  });
};

const approve = async (estimateId: string) => {
  let last = { status: 0, json: null as any };
  for (const status of ["INTERNAL_REVIEW", "SENT", "CLIENT_REVIEW", "APPROVED"]) {
    last = await move("owner", estimateId, status);
    if (status !== "APPROVED") expect(last.status, JSON.stringify(last.json)).toBe(200);
  }
  return last;
};

const waiting = async (job: Job) => {
  const list = await answer(await portalList(request("GET", "/api/portal/reports")));
  return {
    list: list.json.reports.find((r: { id: string }) => r.id === job.report).pendingApprovals,
    reminders: (await openClientRequests(prisma, [job.report])).length,
    detail: (await whatTheClientSees(job)).open,
  };
};

const whatTheClientSees = async (job: Job) => {
  const res = await answer(
    await portalReport(request("GET", `/api/portal/reports/${job.report}`), {
      params: Promise.resolve({ id: job.report }),
    }),
  );
  expect(res.status, JSON.stringify(res.json)).toBe(200);
  return res.json.report.approvals[0];
};

describe.skipIf(!process.env.DATABASE_URL)("RA-8455 what a client's answer counts for", () => {
  // Each test is its own visit; the saves of all of them pass the ten-a-minute limit.
  beforeEach(() => __resetRateLimitStore());
  beforeAll(setUpBusinesses, 60_000);
  afterAll(removeBusinesses, 60_000);

  it("the client's yes to the price they saw approves the estimate", async () => {
    const { job, estimateId } = await quoted("yes");
    const id = await ask(job);
    expect(await whatTheClientSees(job)).toMatchObject({
      id,
      open: true,
      price: { totalCents: Math.round(PRICE.total * 100) },
    });
    expect((await clientSays(job, id)).status).toBe(201);
    // The same answer again, with the first reply lost.
    expect((await clientSays(job, id)).status).toBe(201);
    expect((await clientSays(job, id, "REJECTED")).status).toBe(409);
    for (const status of ["INTERNAL_REVIEW", "SENT", "CLIENT_REVIEW", "APPROVED"]) {
      const moved = await move("owner", estimateId, status);
      expect(moved.status, JSON.stringify(moved.json)).toBe(200);
    }
  });

  it("nothing can be answered before it is asked", async () => {
    const { job } = await quoted("unasked");
    expect((await clientSays(job, "made-up")).status).toBe(409);
    expect(await row(job)).toBeNull();
  });

  it("the office can't ask for a price other than the saved one", async () => {
    const { job } = await quoted("other-price");
    const res = await requestApproval("owner", job, {
      approvalType: "COST_ESTIMATE",
      amount: 1,
    });
    expect(res.status).toBe(409);
    expect(await row(job)).toBeNull();
  });

  it("a new price takes the question away, and an old page can't answer it", async () => {
    const { job, scopeId } = await quoted("reprice");
    const id = await ask(job);
    const saved = await saveEstimate("owner", estimateBody(job, scopeId, 2));
    expect(saved.json.clientAnswerRetired).toBe(true);
    expect((await clientSays(job, id)).status).toBe(409);
    expect(await row(job)).toBeNull();
  });

  it("asking again at the same price is a new question", async () => {
    const { job } = await quoted("same-price");
    const first = await ask(job);
    expect((await clientSays(job, first, "REJECTED")).status).toBe(201);
    const second = await ask(job);
    expect(second).not.toBe(first);
    expect((await clientSays(job, first)).status).toBe(409);
    expect((await respond("owner", job, first, "APPROVED")).status).toBe(404);
    expect((await row(job))?.status).toBe("PENDING");
    // What the first answer said is kept for the record.
    expect(await retired(first)).toMatchObject({ status: "REJECTED" });
  });

  it("saving the page with nothing changed keeps the client's yes", async () => {
    const { job, scopeId } = await quoted("unchanged");
    const id = await ask(job);
    await clientSays(job, id);
    const saved = await saveEstimate("owner", estimateBody(job, scopeId));
    expect(saved.status).toBe(200);
    expect(saved.json.clientAnswerRetired).toBeFalsy();
    expect(await row(job)).toMatchObject({ id, status: "APPROVED" });
  });

  it("the same total made of different lines needs a new yes", async () => {
    const { job, scopeId } = await quoted("same-total");
    await clientSays(job, await ask(job));
    const body = estimateBody(job, scopeId);
    body.lineItems[0].description = "Something else";
    expect((await saveEstimate("owner", body)).status).toBe(200);
    expect(await row(job)).toBeNull();
  });

  it.each([
    ["the disclaimer", { disclaimer: "No warranty" }],
    ["the compliance statement", { complianceStatement: "Rewritten" }],
    ["the duration", { estimatedDuration: 45 }],
  ])("changing %s needs a new yes", async (what, change) => {
    const { job, scopeId } = await quoted(`terms-${what.slice(4, 8)}`);
    await clientSays(job, await ask(job));
    const saved = await saveEstimate("owner", { ...estimateBody(job, scopeId), ...change });
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    expect(saved.json.clientAnswerRetired).toBe(true);
    expect(await row(job)).toBeNull();
  });

  it("a yes to a price goes when the scope it prices changes or is deleted", async () => {
    for (const how of ["edit", "save", "delete"] as const) {
      const { job, scopeId } = await quoted(`scope-${how}`);
      const id = await ask(job);
      await clientSays(job, id);
      if (how === "edit") {
        expect((await editScope(scopeId, { assumptions: "Ceiling out too" })).status).toBe(200);
      } else if (how === "save") {
        const saved = await saveScope("owner", {
          ...scopeBody(job),
          siteVariables: { affectedAreaM2: 90 },
        });
        expect(saved.status).toBe(200);
      } else {
        signIn("owner");
        const gone = await deleteScopeRoute(
          new NextRequest(`http://localhost/api/scopes/${scopeId}`, { method: "DELETE" }),
          { params: Promise.resolve({ id: scopeId }) },
        );
        expect(gone.status).toBe(200);
      }
      expect(await row(job), how).toBeNull();
      expect(await retired(id), how).toMatchObject({ status: "APPROVED" });
    }
  });

  it("the client's note survives the scope it was about", async () => {
    const { job, scopeId } = await quoted("scope-note");
    const id = await ask(job, "SCOPE_OF_WORK");
    await prisma.reportApproval.update({
      where: { id },
      data: { status: "CHANGES_REQUESTED", clientComments: "Keep the cabinets" },
    });
    expect((await editScope(scopeId, { complianceNotes: "Changed" })).status).toBe(200);
    expect(await retired(id)).toMatchObject({ clientComments: "Keep the cabinets" });
  });

  it("the list, the reminders and the report agree on what can be answered", async () => {
    const { job, scopeId } = await quoted("waiting");
    await ask(job);
    expect(await waiting(job)).toEqual({ list: 1, reminders: 1, detail: true });
    // A request left over from before a change took it away.
    await prisma.estimate.updateMany({ where: { reportId: job.report }, data: { totalIncGST: 5 } });
    expect(await waiting(job)).toEqual({ list: 0, reminders: 0, detail: false });

    // And one about a scope that was never saved.
    await prisma.reportApproval.deleteMany({ where: { reportId: job.report } });
    await prisma.estimate.updateMany({ where: { reportId: job.report }, data: { scopeId: null } });
    await prisma.scope.delete({ where: { id: scopeId } });
    const { id } = await prisma.reportApproval.create({
      data: { reportId: job.report, approvalType: "SCOPE_OF_WORK", status: "PENDING" },
    });
    expect(await waiting(job)).toEqual({ list: 0, reminders: 0, detail: false });
    expect((await clientSays(job, id, "APPROVED", "SCOPE_OF_WORK")).status).toBe(409);
  });

  it.each([0, -110])("a quote of %s can't be put to the client or approved", async (total) => {
    const { job } = await quoted(`total${total}`);
    const id = await ask(job);
    await prisma.estimate.updateMany({ where: { reportId: job.report }, data: { totalIncGST: total } });
    await prisma.reportApproval.update({ where: { id }, data: { amount: total } });
    expect((await clientSays(job, id)).status).toBe(409);
    expect((await requestApproval("owner", job, { approvalType: "COST_ESTIMATE" })).status).toBe(409);
  });

  it("a yes from before this rule counts only if the quote wasn't saved since", async () => {
    const old = async (tag: string, answeredAt: Date) => {
      const { job, estimateId } = await quoted(tag);
      await prisma.reportApproval.create({
        data: {
          reportId: job.report,
          approvalType: "COST_ESTIMATE",
          status: "APPROVED",
          amount: PRICE.total,
          requestedAt: new Date("2026-12-01T00:00:00Z"),
          respondedAt: answeredAt,
        },
      });
      return approve(estimateId);
    };
    const refused = await old("old-yes", new Date("2026-12-01T01:00:00Z"));
    expect(refused.status).toBe(409);
    expect(refused.json.error.message).toMatch(/approve it again/);
    expect((await old("old-yes-still", new Date(Date.now() + 60_000))).status).toBe(200);
  });

  it("if the record can't be kept, the answer isn't taken away", async () => {
    const { job } = await quoted("no-audit");
    const id = await ask(job);
    await clientSays(job, id, "REJECTED");
    await expect(
      prisma.$transaction((tx) => askClient(tx, job.report, "COST_ESTIMATE", PRICE.total, "\u0000")),
    ).rejects.toThrow();
    expect(await row(job)).toMatchObject({ id, status: "REJECTED" });
  });

  it("a report being linked while its client is bulk deleted keeps the client", async () => {
    const { job } = await quoted("linking");
    const client = await prisma.client.create({
      data: { userId: people.owner.id, name: "Linked late", email: `late-${job.report}@example.com` },
    });
    const bulkDelete = () => {
      signIn("owner");
      return bulkDeleteClients(
        new NextRequest("http://localhost/api/clients/bulk-delete", {
          method: "DELETE",
          body: JSON.stringify({ ids: [client.id] }),
        }),
      );
    };
    let deleting: ReturnType<typeof bulkDelete> | undefined;
    await prisma.$transaction(
      async (tx) => {
        await tx.report.update({ where: { id: job.report }, data: { clientId: client.id } });
        deleting = bulkDelete();
        expect(await waitsBehind(tx, deleting)).toBe("waiting");
      },
      { timeout: 20_000 },
    );
    expect((await deleting!).status).toBe(409);
    expect((await prisma.report.findUniqueOrThrow({ where: { id: job.report } })).clientId).toBe(client.id);
    // Unlinked again, two deletes at once report it once between them.
    await prisma.report.update({ where: { id: job.report }, data: { clientId: job.client } });
    const counts = await Promise.all(
      [bulkDelete(), bulkDelete()].map(async (r) => (await (await r).json()).deletedCount ?? 0),
    );
    expect(counts[0] + counts[1]).toBe(1);
  });

  it("a yes doesn't outlive the quote it was given to", async () => {
    const withdrawn = await quoted("withdrawn");
    await clientSays(withdrawn.job, await ask(withdrawn.job));
    for (const status of ["INTERNAL_REVIEW", "SENT", "WITHDRAWN"]) {
      const moved = await move("owner", withdrawn.estimateId, status);
      expect(moved.status, JSON.stringify(moved.json)).toBe(200);
    }
    expect(await row(withdrawn.job)).toBeNull();

    const deleted = await quoted("deleted");
    await clientSays(deleted.job, await ask(deleted.job));
    signIn("owner");
    const res = await deleteEstimateRoute(
      new NextRequest(`http://localhost/api/estimates/${deleted.estimateId}`, {
        method: "DELETE",
      }),
      { params: Promise.resolve({ id: deleted.estimateId }) },
    );
    expect(res.status).toBe(200);
    expect(await row(deleted.job)).toBeNull();
  });

  it("changing the scope takes back the question about it, and an approved one can't change", async () => {
    const { job, scopeId } = await quoted("scope");
    const edit = (complianceNotes: string) => editScope(scopeId, { complianceNotes });
    const first = await ask(job, "SCOPE_OF_WORK");
    expect((await edit("Containment first")).status).toBe(200);
    expect((await clientSays(job, first, "APPROVED", "SCOPE_OF_WORK")).status).toBe(409);
    const second = await ask(job, "SCOPE_OF_WORK");
    expect((await clientSays(job, second, "APPROVED", "SCOPE_OF_WORK")).status).toBe(201);
    expect((await edit("Something else")).status).toBe(409);
    expect((await row(job, "SCOPE_OF_WORK"))?.status).toBe("APPROVED");
  });

  it("one client can't answer for another, and a client with reports can't be bulk deleted", async () => {
    const mine = await quoted("mine");
    const id = await ask(mine.job);
    portalClient.id = (await seedJob("owner", "stranger")).client;
    expect((await clientSays(mine.job, id)).status).toBe(404);
    expect((await row(mine.job))?.status).toBe("PENDING");
    signIn("owner");
    const res = await bulkDeleteClients(
      new NextRequest("http://localhost/api/clients/bulk-delete", {
        method: "DELETE",
        body: JSON.stringify({ ids: [mine.job.client] }),
      }),
    );
    expect(res.status).toBe(409);
    expect(await prisma.client.count({ where: { id: mine.job.client } })).toBe(1);
  });
});
