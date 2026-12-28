/**
 * RA-8809: who may NOT price a technician's job, and when a cost approval no
 * longer counts. Real routes, real database. Runs only with DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getServerSession } from "next-auth";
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
// Runs one step just before the next report lock is taken, so a change that
// lands between a route's access check and its write is made on purpose.
const beforeLock = vi.hoisted(() => ({
  run: null as null | (() => Promise<void>),
}));
vi.mock("@/lib/estimate/report-pricing-lock", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/estimate/report-pricing-lock")>();
  return {
    lockReportForPricing: async (
      ...args: Parameters<typeof actual.lockReportForPricing>
    ) => {
      const step = beforeLock.run;
      beforeLock.run = null;
      await step?.();
      return actual.lockReportForPricing(...args);
    },
  };
});

import { prisma } from "@/lib/prisma";
import { resolveReportFinancialReach } from "@/lib/auth/assert-tenancy";
import { GET as listScopesRoute } from "@/app/api/scopes/route";
import { GET as scopeByIdRoute } from "@/app/api/scopes/[id]/route";
import { GET as listEstimatesRoute } from "@/app/api/estimates/route";
import { DELETE as deleteEstimateRoute } from "@/app/api/estimates/[id]/route";
import { POST as generateInvoice } from "@/app/api/inspections/[id]/generate-invoice/route";
import { GET as openJob } from "@/app/api/inspections/[id]/route";
import { GET as readActivity } from "@/app/api/inspections/[id]/activity/route";
import { GET as readAudit } from "@/app/api/inspections/[id]/audit/route";
import { GET as readProgress } from "@/app/api/progress/[reportId]/route";
import { GET as readReport } from "@/app/api/reports/[id]/route";
import { GET as listReports } from "@/app/api/reports/route";
import { POST as portalAnswer } from "@/app/api/portal/reports/[id]/approvals/route";
import {
  PRICE,
  S,
  ago,
  answer,
  business,
  estimateBody,
  listApprovals,
  move,
  people,
  readEstimate,
  readEstimateById,
  readScope,
  removeBusinesses,
  request,
  requestApproval,
  respond,
  saveEstimate,
  saveScope,
  scopeBody,
  seedJob,
  sessionOf,
  setUpBusinesses,
  signIn,
  type Job,
  type Person,
} from "./pricing-fixture";

const HAS_DB = !!process.env.DATABASE_URL;

interface Priced {
  job: Job;
  scopeId: string;
  estimateId: string;
}

async function ok<T extends { status: number; json: unknown }>(
  call: Promise<T>,
  status = 200,
) {
  const res = await call;
  expect(res.status, JSON.stringify(res.json)).toBe(status);
  return res;
}

/** A technician's job the owner has priced and put to the client. */
async function priced(tag: string, creator: Person = "technician") {
  const job = await seedJob(creator, tag);
  const scope = await ok(saveScope("owner", scopeBody(job)));
  const saved = await ok(
    saveEstimate("owner", estimateBody(job, scope.json.id)),
  );
  for (const status of ["INTERNAL_REVIEW", "SENT", "CLIENT_REVIEW"]) {
    await ok(move("owner", saved.json.id, status));
  }
  return { job, scopeId: scope.json.id, estimateId: saved.json.id } as Priced;
}

/** The client's yes, as the owner records it. */
async function clientSaidYes(p: Priced) {
  const asked = await ok(requestApproval("owner", p.job), 201);
  const id: string = asked.json.approval.id;
  await ok(respond("owner", p.job, id, "APPROVED"));
  return id;
}

/** Everything a refused request must leave as it found it. */
async function footprint(job: Job) {
  const [scopes, estimates, approvals, invoices] = await Promise.all([
    prisma.scope.findMany({
      where: { reportId: job.report },
      select: { id: true, updatedBy: true, updatedAt: true },
    }),
    prisma.estimate.findMany({
      where: { reportId: job.report },
      select: {
        id: true,
        status: true,
        version: true,
        totalIncGST: true,
        updatedBy: true,
      },
    }),
    prisma.reportApproval.findMany({
      where: { reportId: job.report },
      select: { id: true, status: true, amount: true, respondedAt: true },
    }),
    prisma.invoice.count({ where: { reportId: job.report } }),
  ]);
  return { scopes, estimates, approvals, invoices };
}

/** The eight pricing calls, as one list of statuses. */
async function everyCall(who: Person, p: Priced, approvalId: string) {
  return {
    saveScope: (await saveScope(who, scopeBody(p.job))).status,
    readScope: (await readScope(who, p.job)).status,
    saveEstimate: (await saveEstimate(who, estimateBody(p.job, p.scopeId, 2)))
      .status,
    readEstimate: (await readEstimate(who, p.job)).status,
    readById: (await readEstimateById(who, p.estimateId)).status,
    move: (await move(who, p.estimateId, "APPROVED")).status,
    askClient: (await requestApproval(who, p.job)).status,
    record: (await respond(who, p.job, approvalId, "APPROVED")).status,
  };
}

const eight = (priceRoutes: number, approvalRoutes = priceRoutes) => ({
  saveScope: priceRoutes,
  readScope: priceRoutes,
  saveEstimate: priceRoutes,
  readEstimate: priceRoutes,
  readById: priceRoutes,
  move: priceRoutes,
  askClient: approvalRoutes,
  record: approvalRoutes,
});

/** Moves a manager to the other business, then back. */
async function whileMoved(who: Person, step: () => Promise<void>) {
  await prisma.user.update({
    where: { id: people[who].id },
    data: {
      organizationId: business.other,
      organizationLeftAt: new Date(),
      organizationLeftId: business.main,
    },
  });
  try {
    await step();
  } finally {
    await prisma.user.update({
      where: { id: people[who].id },
      data: {
        organizationId: business.main,
        organizationLeftAt: null,
        organizationLeftId: null,
      },
    });
  }
}

describe.skipIf(!HAS_DB)(
  "RA-8809 who may not price, and what stops counting",
  () => {
    beforeAll(setUpBusinesses);
    afterAll(removeBusinesses);

    describe("refusals", () => {
      let p: Priced;
      let approvalId: string;
      beforeAll(async () => {
        p = await priced("refused");
        approvalId = (await ok(requestApproval("owner", p.job), 201)).json
          .approval.id;
      });

      it.each([
        ["the technician who made the job", "technician", eight(403)],
        ["a technician colleague", "colleague", eight(403, 404)],
        ["another business's owner", "outsider", eight(404)],
        [
          "a manager in the owner's other organisation",
          "otherBranchManager",
          eight(404),
        ],
        [
          "another business's technician",
          "outsiderTechnician",
          eight(403, 404),
        ],
      ] as const)(
        "%s is refused and nothing is written",
        async (_, who, expected) => {
          const before = await footprint(p.job);

          await expect(everyCall(who, p, approvalId)).resolves.toEqual(
            expected,
          );

          await expect(footprint(p.job)).resolves.toEqual(before);
        },
      );

      it("a job made before its technician joined stays out of reach", async () => {
        const job = await seedJob("technician", "before-joining", {
          createdAt: ago(20),
        });

        expect((await saveScope("owner", scopeBody(job))).status).toBe(404);
        expect((await saveEstimate("owner", estimateBody(job))).status).toBe(
          404,
        );
        expect((await requestApproval("owner", job)).status).toBe(404);
      });

      it("a job shared into another business's workspace stays out of their reach", async () => {
        const workspace = await prisma.workspace.create({
          data: {
            name: `${S} shared`,
            slug: `${S}-shared`,
            ownerId: people.owner.id,
            members: {
              create: { userId: people.outsider.id, status: "ACTIVE" },
            },
          },
        });
        const job = await seedJob("technician", "shared-outside", {
          workspaceId: workspace.id,
        });
        // Positive control: sharing does put the report within their reach.
        const reach = await resolveReportFinancialReach(sessionOf("outsider"));
        if (!reach.ok) throw new Error(reach.reason);
        await expect(
          prisma.report.count({
            where: { AND: [{ id: job.report }, reach.data] },
          }),
        ).resolves.toBe(1);

        expect((await saveScope("outsider", scopeBody(job))).status).toBe(404);
        expect((await saveEstimate("outsider", estimateBody(job))).status).toBe(
          404,
        );
        expect((await requestApproval("outsider", job)).status).toBe(404);
        await expect(
          prisma.scope.count({ where: { reportId: job.report } }),
        ).resolves.toBe(0);
      });

      it("a scope from another report cannot be attached to an estimate", async () => {
        const job = await seedJob("technician", "borrowed-scope");

        const res = await saveEstimate("owner", estimateBody(job, p.scopeId));

        expect(res.status, JSON.stringify(res.json)).toBe(404);
        await expect(
          prisma.estimate.count({ where: { reportId: job.report } }),
        ).resolves.toBe(0);
      });

      it("a manager who has moved no longer reaches their old business's own records", async () => {
        const job = await seedJob("mover", "movers-own");
        const scope = await ok(saveScope("mover", scopeBody(job)));
        const saved = await ok(
          saveEstimate("mover", estimateBody(job, scope.json.id)),
        );
        const id: string = saved.json.id;

        await whileMoved("mover", async () => {
          expect((await readEstimate("mover", job)).status).toBe(404);
          expect((await readEstimateById("mover", id)).status).toBe(404);
          expect((await saveEstimate("mover", estimateBody(job))).status).toBe(
            404,
          );
          signIn("mover");
          const estimates = await answer(
            await listEstimatesRoute(request("GET", "/api/estimates")),
          );
          expect(JSON.stringify(estimates.json)).not.toContain(id);
          const scopes = await answer(
            await listScopesRoute(request("GET", "/api/scopes")),
          );
          expect(JSON.stringify(scopes.json)).not.toContain(scope.json.id);
          const oneScope = await scopeByIdRoute(
            request("GET", `/api/scopes/${scope.json.id}`),
            { params: Promise.resolve({ id: scope.json.id }) },
          );
          expect(oneScope.status).toBe(404);
          const removed = await deleteEstimateRoute(
            new NextRequest(`http://localhost/api/estimates/${id}`, {
              method: "DELETE",
            }),
            { params: Promise.resolve({ id }) },
          );
          expect(removed.status).toBe(404);
          const invoiced = await generateInvoice(
            request(
              "POST",
              `/api/inspections/${job.inspection}/generate-invoice`,
            ),
            { params: Promise.resolve({ id: job.inspection }) },
          );
          expect(invoiced.status).toBe(404);
        });
        await expect(prisma.estimate.count({ where: { id } })).resolves.toBe(1);
      });

      it("a manager who has lost reach gets no stored reply", async () => {
        const job = await seedJob("technician", "replayed");
        const scope = await ok(
          saveScope("mover", scopeBody(job), `${S}-r-scope`),
        );
        const body = estimateBody(job, scope.json.id);
        await ok(saveEstimate("mover", body, `${S}-r-estimate`));
        await ok(
          requestApproval(
            "mover",
            job,
            { approvalType: "COST_ESTIMATE" },
            `${S}-r-ask`,
          ),
          201,
        );

        await whileMoved("mover", async () => {
          const replies = [
            await saveScope("mover", scopeBody(job), `${S}-r-scope`),
            await saveEstimate("mover", body, `${S}-r-estimate`),
            await requestApproval(
              "mover",
              job,
              { approvalType: "COST_ESTIMATE" },
              `${S}-r-ask`,
            ),
          ];
          expect(replies.map((r) => r.status)).toEqual([404, 404, 404]);
          expect(JSON.stringify(replies)).not.toContain(String(PRICE.total));
        });
      });

      it("a manager demoted between the check and the write writes nothing", async () => {
        const p = await priced("demoted");
        await clientSaidYes(p);
        const demote = (role: "USER" | "MANAGER") => async () => {
          await prisma.user.update({
            where: { id: people.manager.id },
            data: { role },
          });
        };
        const calls = [
          () => saveScope("manager", scopeBody(p.job)),
          () => saveEstimate("manager", estimateBody(p.job, p.scopeId, 2)),
          () => requestApproval("manager", p.job),
          () => move("manager", p.estimateId, "APPROVED"),
        ];
        for (const call of calls) {
          const before = await footprint(p.job);
          beforeLock.run = demote("USER");
          try {
            const res = await call();
            expect(res.status, JSON.stringify(res.json)).toBe(404);
          } finally {
            await demote("MANAGER")();
          }
          await expect(footprint(p.job)).resolves.toEqual(before);
        }
      });
    });

    describe("cost approvals", () => {
      it("an answered approval cannot be answered again", async () => {
        const p = await priced("answered");
        const id = await clientSaidYes(p);

        const again = await respond("manager", p.job, id, "REJECTED");

        expect(again.status, JSON.stringify(again.json)).toBe(409);
        await expect(
          prisma.reportApproval.findUniqueOrThrow({
            where: { id },
            select: { status: true },
          }),
        ).resolves.toEqual({ status: "APPROVED" });
      });

      it("a price changed after the client's yes needs a new yes", async () => {
        const p = await priced("repriced");
        const id = await clientSaidYes(p);
        await ok(saveEstimate("manager", estimateBody(p.job, p.scopeId, 2)));

        const refused = await move("owner", p.estimateId, "APPROVED");
        expect(refused.status, JSON.stringify(refused.json)).toBe(409);

        const again = await ok(requestApproval("owner", p.job), 201);
        expect(again.json.approval).toMatchObject({
          status: "PENDING",
          amount: PRICE.total * 2,
          respondedAt: null,
        });
        // The old question is gone, so its page can't answer the new one.
        const stale = await respond("owner", p.job, id, "APPROVED");
        expect(stale.status, JSON.stringify(stale.json)).toBe(404);
        await ok(respond("owner", p.job, again.json.approval.id, "APPROVED"));
        await ok(move("owner", p.estimateId, "APPROVED"));
      });

      it("a newer refusal replaces an earlier yes", async () => {
        const p = await priced("withdrawn");
        await clientSaidYes(p);
        const again = await ok(requestApproval("owner", p.job), 201);
        await ok(respond("owner", p.job, again.json.approval.id, "REJECTED"));

        const res = await move("owner", p.estimateId, "APPROVED");

        expect(res.status, JSON.stringify(res.json)).toBe(409);
      });

      it("an older yes with no amount does not approve a colleague's estimate", async () => {
        const p = await priced("no-amount");
        // A recorded yes that names no figure.
        await prisma.reportApproval.create({
          data: {
            reportId: p.job.report,
            approvalType: "COST_ESTIMATE",
            status: "APPROVED",
            respondedAt: ago(2),
          },
        });

        const refused = await move("owner", p.estimateId, "APPROVED");
        expect(refused.status, JSON.stringify(refused.json)).toBe(409);

        await clientSaidYes(p);
        await ok(move("owner", p.estimateId, "APPROVED"));
      });

      it("the client cannot be asked about a job with no estimate", async () => {
        const job = await seedJob("technician", "unpriced");

        const res = await requestApproval("owner", job);

        expect(res.status, JSON.stringify(res.json)).toBe(409);
        await expect(
          prisma.reportApproval.count({ where: { reportId: job.report } }),
        ).resolves.toBe(0);
        const own = await seedJob("owner", "owners-unpriced");
        expect((await requestApproval("owner", own)).status).toBe(409);
      });

      it("the client is not asked again once the estimate is approved", async () => {
        const p = await priced("settled");
        await clientSaidYes(p);
        await ok(move("owner", p.estimateId, "APPROVED"));
        const before = await footprint(p.job);

        const res = await requestApproval("manager", p.job);

        expect(res.status, JSON.stringify(res.json)).toBe(409);
        await expect(footprint(p.job)).resolves.toEqual(before);
      });

      it("a first scope save is refused once the client has approved the scope of work", async () => {
        const job = await seedJob("technician", "scope-approved-first-save");
        // Answered before the client could only be asked about a saved scope.
        await prisma.reportApproval.create({
          data: {
            reportId: job.report,
            approvalType: "SCOPE_OF_WORK",
            status: "APPROVED",
            respondedAt: ago(2),
          },
        });
        const before = await footprint(job);

        const res = await saveScope("manager", scopeBody(job));

        expect(res.status, JSON.stringify(res.json)).toBe(409);
        await expect(footprint(job)).resolves.toEqual(before);
        expect(before.scopes).toEqual([]);
      });

      it("a first scope save is refused once an estimate with no scope is approved", async () => {
        const job = await seedJob("technician", "estimate-approved-first-save");
        const saved = await ok(saveEstimate("owner", estimateBody(job)));
        await prisma.estimate.update({
          where: { id: saved.json.id },
          data: { status: "APPROVED" },
        });
        const before = await footprint(job);

        const res = await saveScope("manager", scopeBody(job));

        expect(res.status, JSON.stringify(res.json)).toBe(409);
        await expect(footprint(job)).resolves.toEqual(before);
      });

      it.each(["APPROVED", "LOCKED"] as const)(
        "the client is not asked about a %s estimate that has no cost approval row",
        async (status) => {
          const job = await seedJob("technician", `no-row-${status}`);
          const saved = await ok(saveEstimate("owner", estimateBody(job)));
          await prisma.estimate.update({
            where: { id: saved.json.id },
            data: { status },
          });
          const before = await footprint(job);

          const res = await requestApproval("manager", job);

          expect(res.status, JSON.stringify(res.json)).toBe(409);
          await expect(footprint(job)).resolves.toEqual(before);
          expect(before.approvals).toEqual([]);
        },
      );

      it("the client's own answer keeps the amount that was asked", async () => {
        const p = await priced("portal");
        const asked = await ok(requestApproval("owner", p.job), 201);
        portalClient.id = p.job.client;

        const res = await portalAnswer(
          request("POST", `/api/portal/reports/${p.job.report}/approvals`, {
            approvalType: "COST_ESTIMATE",
            approvalId: asked.json.approval.id,
            status: "APPROVED",
            amount: 1,
          }),
          { params: Promise.resolve({ id: p.job.report }) },
        );

        expect(res.status).toBe(201);
        await expect(
          prisma.reportApproval.findUniqueOrThrow({
            where: { id: asked.json.approval.id },
            select: { status: true, amount: true },
          }),
        ).resolves.toEqual({ status: "APPROVED", amount: PRICE.total });
        await ok(move("manager", p.estimateId, "APPROVED"));
      });

      it("a technician's scope of work approval is unchanged", async () => {
        const job = await seedJob("technician", "scope-of-work");
        await ok(saveScope("owner", scopeBody(job)));

        const asked = await ok(
          requestApproval("technician", job, { approvalType: "SCOPE_OF_WORK" }),
          201,
        );
        await ok(
          respond("technician", job, asked.json.approval.id, "APPROVED"),
        );
      });
    });

    describe("two people at once", () => {
      it("two saves make one estimate", async () => {
        const job = await seedJob("technician", "together");
        vi.mocked(getServerSession)
          .mockReset()
          .mockResolvedValueOnce(sessionOf("owner") as never)
          .mockResolvedValueOnce(sessionOf("manager") as never);
        const { POST } = await import("@/app/api/estimates/route");

        const replies = await Promise.all(
          [1, 2].map(() =>
            POST(request("POST", "/api/estimates", estimateBody(job))),
          ),
        );

        expect(replies.map((r) => r.status)).toEqual([200, 200]);
        await expect(
          prisma.estimate.count({ where: { reportId: job.report } }),
        ).resolves.toBe(1);
      });

      it.each(["estimate", "scope"] as const)(
        "a %s save that loses to the approval writes nothing",
        async (what) => {
          const p = await priced(`save-race-${what}`);
          await clientSaidYes(p);
          let afterApproval: Awaited<ReturnType<typeof footprint>> | undefined;
          beforeLock.run = async () => {
            await ok(move("owner", p.estimateId, "APPROVED"));
            afterApproval = await footprint(p.job);
          };

          const res =
            what === "estimate"
              ? await saveEstimate("manager", estimateBody(p.job, p.scopeId, 2))
              : await saveScope("manager", scopeBody(p.job));

          expect(res.status, JSON.stringify(res.json)).toBe(409);
          await expect(footprint(p.job)).resolves.toEqual(afterApproval);
        },
      );

      it("an approval that loses to a new question to the client is refused", async () => {
        const p = await priced("ask-race");
        await clientSaidYes(p);
        beforeLock.run = async () => {
          await ok(requestApproval("manager", p.job), 201);
        };

        const res = await move("owner", p.estimateId, "APPROVED");

        expect(res.status, JSON.stringify(res.json)).toBe(409);
      });

      it("an approval that loses to a new price writes nothing", async () => {
        const p = await priced("price-race");
        await clientSaidYes(p);
        let afterSave: Awaited<ReturnType<typeof footprint>> | undefined;
        beforeLock.run = async () => {
          await ok(saveEstimate("manager", estimateBody(p.job, p.scopeId, 2)));
          afterSave = await footprint(p.job);
        };

        const res = await move("owner", p.estimateId, "APPROVED");

        expect(res.status, JSON.stringify(res.json)).toBe(409);
        await expect(footprint(p.job)).resolves.toEqual(afterSave);
      });
    });

    it("no technician read answers with the price", async () => {
      const p = await priced("hidden");
      await clientSaidYes(p);
      await ok(move("owner", p.estimateId, "APPROVED"));
      const figures = [
        ...Object.values(PRICE),
        ...Object.values(PRICE).map((v) => Math.round(v * 100)),
      ].map(String);
      // Positive control: the owner's read carries them.
      const shown = await listApprovals("owner", p.job);
      expect(JSON.stringify(shown.json)).toContain(String(PRICE.total));

      signIn("technician");
      const at = (path: string) => request("GET", path);
      const job = { params: Promise.resolve({ id: p.job.inspection }) };
      const report = { params: Promise.resolve({ id: p.job.report }) };
      const reads = {
        job: await openJob(at(`/api/inspections/${p.job.inspection}`), job),
        activity: await readActivity(
          at(`/api/inspections/${p.job.inspection}/activity`),
          job,
        ),
        audit: await readAudit(
          at(`/api/inspections/${p.job.inspection}/audit`),
          job,
        ),
        claim: await readProgress(at(`/api/progress/${p.job.report}`), {
          params: Promise.resolve({ reportId: p.job.report }),
        }),
        report: await readReport(at(`/api/reports/${p.job.report}`), report),
        reports: await listReports(at(`/api/reports`)),
        approvals: (await listApprovals("technician", p.job)).json,
        scopes: await listScopesRoute(at("/api/scopes")),
        estimates: await listEstimatesRoute(at("/api/estimates")),
      };

      for (const [name, read] of Object.entries(reads)) {
        const body =
          read instanceof Response ? await read.text() : JSON.stringify(read);
        if (name === "job" || name === "report") {
          expect(body, name).toContain(S.slice(0, 6));
        }
        for (const figure of figures) {
          expect(body, `${name} carries ${figure}`).not.toContain(figure);
        }
      }
    });
  },
);
