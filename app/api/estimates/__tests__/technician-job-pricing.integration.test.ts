/**
 * RA-8809 (founder ruling, 06/12/2026): the business owner and managers may
 * create and approve estimates on jobs their technicians created.
 *
 * The whole path runs through the real routes on a real database. The job starts
 * as the technician leaves it, with no scope, estimate or cost approval, and
 * every one of those is created by the person who is allowed to create it.
 *
 * Prisma, tenancy, the money rule and the status workflow are not mocked. The
 * session, outgoing email, the card payment event and the side effects of a
 * close are replaced. Runs only with DATABASE_URL.
 */
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/ai/model-router", () => ({
  routeAiRequest: async () => ({ text: "Job complete." }),
}));
vi.mock("@/lib/pulse/notify-client-change", () => ({
  notifyClientStepChange: async () => undefined,
}));
vi.mock("@/lib/lifecycle/subscribers/next-action", () => ({
  onNextAction: async () => undefined,
}));
vi.mock("@/lib/queue/exportClosedJobToBYOKStorage", () => ({
  exportClosedJobToBYOKStorage: async () => ({ storageKey: null }),
}));
vi.mock("@/lib/analytics/deriveRestorationIncident", () => ({
  deriveRestorationIncident: async () => undefined,
}));
vi.mock("@/lib/integrations/zoho/queue", () => ({
  scheduleZohoInspectionPush: () => undefined,
}));
vi.mock("@/lib/pulse/review-ask", () => ({
  dispatchReviewAskNotification: async () => undefined,
}));
vi.mock("@/lib/email/send-transactional", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  sendTransactionalEmail: async () => ({ data: { id: "email-1" } }),
}));

import { prisma } from "@/lib/prisma";
import { reconcileInvoicePaymentIntent } from "@/lib/invoices/reconcile-stripe-payment-intent";
import { POST as generateInvoice } from "@/app/api/inspections/[id]/generate-invoice/route";
import { POST as signJob } from "@/app/api/inspections/[id]/sign/route";
import { POST as sendReport } from "@/app/api/reports/[id]/send/route";
import { POST as closeJob } from "@/app/api/inspections/[id]/close/route";
import {
  PRICE,
  S,
  answer,
  captureFieldEvidence,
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
  setUpBusinesses,
  signIn,
  type Job,
  type Person,
} from "./pricing-fixture";

const HAS_DB = !!process.env.DATABASE_URL;

async function post(
  who: Person,
  route: (
    req: ReturnType<typeof request>,
    ctx: { params: Promise<{ id: string }> },
  ) => Promise<Response>,
  path: string,
  id: string,
  body: object = {},
) {
  signIn(who);
  return answer(
    await route(request("POST", path, body), {
      params: Promise.resolve({ id }),
    }),
  );
}

/** Audit rows naming `who` as the actor of `action` on `resourceId`. */
async function audited(who: Person, action: string, resourceId: string) {
  const rows = await prisma.securityEvent.findMany({
    where: { userId: people[who].id, eventType: "MUTATION" },
    select: { details: true },
  });
  return rows.filter((row) => {
    const details = JSON.parse(row.details ?? "{}");
    return details.action === action && details.resourceId === resourceId;
  }).length;
}

describe.skipIf(!HAS_DB)("RA-8809 pricing a technician's job", () => {
  beforeAll(async () => {
    // What the send step reads. The email code runs for real up to the
    // transport, which is replaced above, so no mail leaves. The values are
    // made for this run or are plain placeholders.
    vi.stubEnv("PORTAL_SECRET", randomBytes(32).toString("hex"));
    vi.stubEnv("SENDER_EMAIL", "reports@test.local");
    vi.stubEnv("MAILTRAP_API_KEY", "placeholder-no-mail-is-sent");
    await setUpBusinesses();
  });
  afterAll(async () => {
    await removeBusinesses();
    vi.unstubAllEnvs();
  });

  it.each(["owner", "manager"] as const)(
    "the %s prices it, records the client's approval, invoices it and the job closes",
    async (who) => {
      const job: Job = await seedJob("technician", `walk-${who}`);

      const scope = await saveScope(who, scopeBody(job));
      expect(scope.status, JSON.stringify(scope.json)).toBe(200);
      const reopenedScope = await readScope(who, job);
      expect(reopenedScope.status, JSON.stringify(reopenedScope.json)).toBe(
        200,
      );
      expect(reopenedScope.json).toMatchObject({
        id: scope.json.id,
        labourCostTotal: PRICE.subtotal,
      });

      const saved = await saveEstimate(who, estimateBody(job, scope.json.id));
      expect(saved.status, JSON.stringify(saved.json)).toBe(200);
      const id: string = saved.json.id;
      const reopened = await readEstimate(who, job);
      expect(reopened.status, JSON.stringify(reopened.json)).toBe(200);
      expect(reopened.json).toMatchObject({ id, scopeId: scope.json.id });
      expect(reopened.json.lineItems).toHaveLength(2);
      const byId = await readEstimateById(who, id);
      expect(byId.status, JSON.stringify(byId.json)).toBe(200);

      // The rows stay with the job's account; the person who acted is recorded.
      await expect(
        prisma.estimate.findUniqueOrThrow({
          where: { id },
          select: { userId: true, createdBy: true, updatedBy: true },
        }),
      ).resolves.toEqual({
        userId: people.technician.id,
        createdBy: people[who].id,
        updatedBy: people[who].id,
      });
      await expect(
        prisma.scope.findUniqueOrThrow({
          where: { id: scope.json.id },
          select: { userId: true, createdBy: true },
        }),
      ).resolves.toEqual({
        userId: people.technician.id,
        createdBy: people[who].id,
      });

      for (const status of ["INTERNAL_REVIEW", "SENT", "CLIENT_REVIEW"]) {
        const moved = await move(who, id, status);
        expect(moved.status, `${status} ${JSON.stringify(moved.json)}`).toBe(
          200,
        );
      }

      const asked = await requestApproval(who, job);
      expect(asked.status, JSON.stringify(asked.json)).toBe(201);
      expect(asked.json.approval.amount).toBe(PRICE.total);
      const listed = await listApprovals(who, job);
      expect(listed.json.approvals).toHaveLength(1);
      const recorded = await respond(
        who,
        job,
        asked.json.approval.id,
        "APPROVED",
      );
      expect(recorded.status, JSON.stringify(recorded.json)).toBe(200);

      const approved = await move(who, id, "APPROVED");
      expect(approved.status, JSON.stringify(approved.json)).toBe(200);
      const frozen = await prisma.estimateVersion.findFirstOrThrow({
        where: { estimateId: id },
        select: { createdBy: true },
      });
      expect(frozen.createdBy).toBe(people[who].id);

      expect(await audited(who, "scope.save", scope.json.id)).toBe(1);
      expect(await audited(who, "estimate.save", id)).toBe(1);
      expect(
        await audited(who, "report.approval.request", asked.json.approval.id),
      ).toBe(1);
      expect(
        await audited(who, "report.approval.respond", asked.json.approval.id),
      ).toBe(1);

      await captureFieldEvidence("technician", job);
      const signed = await post(
        "technician",
        signJob,
        `/api/inspections/${job.inspection}/sign`,
        job.inspection,
        { signatoryName: "Field Technician" },
      );
      expect(signed.status, JSON.stringify(signed.json)).toBe(200);
      const sent = await post(
        "owner",
        sendReport,
        `/api/reports/${job.report}/send`,
        job.report,
      );
      expect(sent.status, JSON.stringify(sent.json)).toBe(200);

      const raised = await post(
        who,
        generateInvoice,
        `/api/inspections/${job.inspection}/generate-invoice`,
        job.inspection,
      );
      expect(raised.status, JSON.stringify(raised.json)).toBe(201);
      const invoice = await prisma.invoice.findUniqueOrThrow({
        where: { id: raised.json.invoiceId },
      });
      expect(invoice).toMatchObject({
        userId: people.owner.id,
        estimateId: id,
        totalIncGST: Math.round(PRICE.total * 100),
      });

      // Sending needs the mail provider; mark it sent as the send route would.
      await prisma.invoice.update({
        where: { id: invoice.id },
        data: { status: "SENT" },
      });
      const paid = await reconcileInvoicePaymentIntent(
        { id: `evt_${S}_${who}` } as never,
        {
          id: `pi_${S}_${who}`,
          status: "succeeded",
          amount_received: invoice.totalIncGST,
          currency: "aud",
          latest_charge: `ch_${S}_${who}`,
          metadata: {
            type: "invoice",
            invoiceId: invoice.id,
            userId: invoice.userId,
            invoiceNumber: invoice.invoiceNumber,
          },
        } as never,
      );
      expect(paid.kind).toBe("recorded");

      const closed = await post(
        "owner",
        closeJob,
        `/api/inspections/${job.inspection}/close`,
        job.inspection,
        { closeSummary: "Works complete." },
      );
      expect(closed.status, JSON.stringify(closed.json)).toBe(200);
    },
  );
});
