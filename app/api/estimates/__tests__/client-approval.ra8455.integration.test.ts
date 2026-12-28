/**
 * RA-8455: a client's answer counts only for exactly what they were asked.
 * Real routes, real database. Runs only with DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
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
import { DELETE as deleteEstimateRoute } from "@/app/api/estimates/[id]/route";
import { PATCH as editScopeRoute } from "@/app/api/scopes/[id]/route";
import { DELETE as bulkDeleteClients } from "@/app/api/clients/bulk-delete/route";
import { POST as portalAnswer } from "@/app/api/portal/reports/[id]/approvals/route";
import { GET as portalReport } from "@/app/api/portal/reports/[id]/route";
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
    const audit = await prisma.securityEvent.findMany({
      where: { userId: people.owner.id, details: { contains: second } },
    });
    expect(audit.map((a) => a.details).join()).toContain("REJECTED");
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
    const edit = async (complianceNotes: string) => {
      signIn("owner");
      return editScopeRoute(
        request("PATCH", `/api/scopes/${scopeId}`, { complianceNotes }),
        { params: Promise.resolve({ id: scopeId }) },
      );
    };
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
