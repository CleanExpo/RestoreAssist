/**
 * RA-8066 (founder ruling, 05/12/2026): the business owner and managers may
 * raise invoices on jobs their technicians created. Proven on a real database
 * through the real routes.
 *
 * The invoice of another person's job is billed under the job's business
 * owner. Technicians are refused, and so is every caller outside the job's
 * business, with nothing written.
 *
 * Seeded rows carry the owners the app writes: a technician's job, its report
 * and its client all belong to the technician (POST /api/inspections). The
 * approved estimate is seeded, because this ruling does not decide who may
 * write one.
 *
 * Prisma, tenancy, the money rule, the state machine and the card payment
 * reconciliation are not mocked. The session, the AI model call and the side
 * effects of a close are replaced. Runs only with DATABASE_URL (CI Unit Tests
 * job, npm run test:db).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const getServerSession = vi.fn();
vi.mock("next-auth", () => ({
  getServerSession: (...a: unknown[]) => getServerSession(...a),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
const callAIProvider = vi.fn();
vi.mock("@/lib/ai-provider", () => ({
  getLatestAIIntegration: async () => ({
    id: "pc_test",
    name: "Anthropic Claude",
    apiKey: "sk-ant-synthetic",
    provider: "anthropic",
  }),
  callAIProvider: (...a: unknown[]) => callAIProvider(...a),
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
// Runs a step between the route's access check and its write, so a change of
// role in that gap can be tested against the real database.
const betweenCheckAndWrite = vi.hoisted(() => ({
  run: null as null | (() => Promise<void>),
}));
vi.mock("@/lib/progress/actor-role", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/progress/actor-role")>();
  return {
    ...actual,
    loadActorProgressRole: async (userId: string) => {
      const role = await actual.loadActorProgressRole(userId);
      const step = betweenCheckAndWrite.run;
      betweenCheckAndWrite.run = null;
      await step?.();
      return role;
    },
  };
});

import { prisma } from "@/lib/prisma";
import { buildCloseSummary } from "@/lib/ai/lifecycle/on-close";
import { reconcileInvoicePaymentIntent } from "@/lib/invoices/reconcile-stripe-payment-intent";
import {
  GET as readInvoice,
  POST as generateInvoice,
} from "@/app/api/inspections/[id]/generate-invoice/route";
import { POST as closeJob } from "@/app/api/inspections/[id]/close/route";
import { GET as openJob } from "@/app/api/inspections/[id]/route";
import { GET as readActivity } from "@/app/api/inspections/[id]/activity/route";
import { GET as readAudit } from "@/app/api/inspections/[id]/audit/route";
import { GET as readProgress } from "@/app/api/progress/[reportId]/route";

const HAS_DB = !!process.env.DATABASE_URL;
const S = `ra8066-${Date.now().toString(36)}`;
const ago = (days: number) => new Date(Date.now() - days * 86_400_000);

type Person =
  | "owner"
  | "manager"
  | "technician"
  | "otherBranchManager"
  | "outsider";
const people = {} as Record<Person, { id: string; role: string }>;
const organisations: string[] = [];
const workspaces: string[] = [];

interface Job {
  inspection: string;
  report: string;
  client: string;
  estimate: string;
}
const jobs = {} as Record<
  | "forOwner"
  | "forManager"
  | "managersOwn"
  | "alreadyInvoiced"
  | "refused"
  | "demoted"
  | "ownersOwn"
  | "beforeJoining"
  | "sharedOutside"
  | "together"
  | "managerBilledOwn"
  | "borrowed"
  | "elsewhere"
  | "replayed"
  | "noReport",
  Job
>;

let requests = 0;
const post = (path: string, body: object = {}) =>
  new NextRequest(`http://localhost${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "Idempotency-Key": `${S}-${++requests}`,
    },
    body: JSON.stringify(body),
  });

function signIn(who: Person) {
  getServerSession.mockResolvedValue({
    user: { id: people[who].id, name: who, role: people[who].role },
  });
}

async function answer(res: Response) {
  return { status: res.status, json: await res.json() };
}

async function raise(who: Person, job: Job) {
  signIn(who);
  return answer(
    await generateInvoice(
      post(`/api/inspections/${job.inspection}/generate-invoice`),
      { params: Promise.resolve({ id: job.inspection }) },
    ),
  );
}

async function see(who: Person, job: Job) {
  signIn(who);
  return answer(
    await readInvoice(
      new NextRequest(
        `http://localhost/api/inspections/${job.inspection}/generate-invoice`,
      ),
      { params: Promise.resolve({ id: job.inspection }) },
    ),
  );
}

async function close(who: Person, job: Job) {
  signIn(who);
  return answer(
    await closeJob(
      post(`/api/inspections/${job.inspection}/close`, {
        closeSummary: "Works complete.",
      }),
      { params: Promise.resolve({ id: job.inspection }) },
    ),
  );
}

/** One read of a job's history by `who`, through the real route. */
async function history(
  who: Person,
  job: Job,
  feed: "job" | "activity" | "audit",
  query = "",
) {
  signIn(who);
  const path = `/api/inspections/${job.inspection}${feed === "job" ? "" : `/${feed}`}`;
  const request = new NextRequest(`http://localhost${path}${query}`);
  const params = { params: Promise.resolve({ id: job.inspection }) };
  const route = { job: openJob, activity: readActivity, audit: readAudit }[feed];
  return answer(await route(request, params));
}

async function claimOf(who: Person, job: Job) {
  signIn(who);
  return answer(
    await readProgress(
      new NextRequest(`http://localhost/api/progress/${job.report}`),
      { params: Promise.resolve({ reportId: job.report }) },
    ),
  );
}

/** Audit events a technician must not be sent. */
const WITHHELD = [
  "INVOICE_ISSUED",
  "ESTIMATE_LOCKED_FOR_INVOICE",
  "INVOICE_PAID_OBSERVED",
  "JOB_CLOSED",
];

const actionsIn = (rows: Array<{ action: string }>) =>
  rows.map((row) => row.action).sort();

const invoicesOf = (job: Job) =>
  prisma.invoice.findMany({ where: { reportId: job.report } });

/** How many invoice numbers an account has issued. */
async function numbered(who: Person) {
  const rows = await prisma.invoiceSequence.findMany({
    where: { userId: people[who].id },
  });
  return rows.reduce((total, row) => total + row.lastNumber, 0);
}

/** Everything a refused request must leave as it found it. */
async function footprint(job: Job) {
  const [invoices, estimate, inspection, audit, sequences] = await Promise.all([
    invoicesOf(job),
    prisma.estimate.findUniqueOrThrow({
      where: { id: job.estimate },
      select: { status: true, updatedBy: true },
    }),
    prisma.inspection.findUniqueOrThrow({
      where: { id: job.inspection },
      select: { status: true },
    }),
    prisma.auditLog.count({ where: { inspectionId: job.inspection } }),
    prisma.invoiceSequence.findMany({
      where: { userId: { in: Object.values(people).map((p) => p.id) } },
      orderBy: { userId: "asc" },
      select: { userId: true, lastNumber: true },
    }),
  ]);
  return {
    invoices: invoices.length,
    estimate,
    inspection: inspection.status,
    audit,
    sequences,
  };
}

/** A signed, submitted job with an approved estimate, owned by `creator`. */
async function seedJob(
  creator: Person,
  tag: string,
  placed: { createdAt?: Date; workspaceId?: string } = {},
): Promise<Job> {
  const userId = people[creator].id;
  const client = await prisma.client.create({
    data: { userId, name: `Client ${tag}`, email: `${S}-${tag}@client.local` },
  });
  const report = await prisma.report.create({
    data: {
      userId,
      clientId: client.id,
      title: `${S} ${tag}`,
      clientName: client.name,
      propertyAddress: "1 Invoice St, Brisbane QLD",
      hazardType: "WATER",
      insuranceType: "Building",
      status: "COMPLETED",
    },
  });
  const inspection = await prisma.inspection.create({
    data: {
      userId,
      reportId: report.id,
      clientId: client.id,
      inspectionNumber: `${S}-${tag}`,
      propertyAddress: "1 Invoice St, Brisbane QLD",
      propertyPostcode: "4000",
      claimType: "WATER",
      status: "SUBMITTED",
      signedAt: new Date(),
      ...placed,
    },
  });
  const estimate = await prisma.estimate.create({
    data: {
      reportId: report.id,
      userId,
      createdBy: userId,
      updatedBy: userId,
      status: "APPROVED",
      totalIncGST: 1100,
      lineItems: {
        create: {
          category: "Labour",
          description: "Make safe",
          qty: 1,
          unit: "item",
          rate: 1000,
          subtotal: 1000,
          createdBy: userId,
        },
      },
    },
  });
  await prisma.auditLog.create({
    data: {
      inspectionId: inspection.id,
      userId,
      action: "REPORT_DELIVERED",
      entityType: "Report",
      entityId: report.id,
    },
  });
  return {
    inspection: inspection.id,
    report: report.id,
    client: client.id,
    estimate: estimate.id,
  };
}

describe.skipIf(!HAS_DB)("RA-8066 invoices on a technician's job", () => {
  beforeAll(async () => {
    callAIProvider.mockResolvedValue("Job complete.");
    const account = async (who: Person, role: "ADMIN" | "MANAGER" | "USER") => {
      const user = await prisma.user.create({
        data: {
          email: `${S}-${who}@test.local`,
          role,
          subscriptionStatus: "ACTIVE",
          subscriptionPlan: "Monthly Plan",
          creditsRemaining: 10,
        },
      });
      people[who] = { id: user.id, role };
    };
    await account("owner", "ADMIN");
    await account("manager", "MANAGER");
    await account("technician", "USER");
    await account("otherBranchManager", "MANAGER");
    await account("outsider", "ADMIN");

    const business = async (ownedBy: Person, tag: string) => {
      const org = await prisma.organization.create({
        data: { name: `${S} ${tag}`, ownerId: people[ownedBy].id, country: "AU" },
      });
      organisations.push(org.id);
      return org.id;
    };
    const main = await business("owner", "main");
    const branch = await business("owner", "branch");
    const other = await business("outsider", "other");
    const join = (who: Person, organizationId: string) =>
      prisma.user.update({
        where: { id: people[who].id },
        data: { organizationId },
      });
    await join("owner", main);
    await join("outsider", other);

    // A member belongs to the business from the invite they accepted.
    const invite = async (who: Person, organizationId: string) => {
      await join(who, organizationId);
      await prisma.userInvite.create({
        data: {
          token: `${S}-invite-${who}`,
          email: `${S}-${who}@test.local`,
          role: people[who].role as "MANAGER" | "USER",
          organizationId,
          createdById: people.owner.id,
          expiresAt: ago(-30),
          usedAt: ago(10),
          createdAt: ago(11),
          acceptedUserId: people[who].id,
          acceptanceProvider: "credentials",
        },
      });
    };
    await invite("manager", main);
    await invite("technician", main);
    await invite("otherBranchManager", branch);

    jobs.forOwner = await seedJob("technician", "for-owner");
    jobs.forManager = await seedJob("technician", "for-manager");
    jobs.managersOwn = await seedJob("manager", "managers-own");
    jobs.alreadyInvoiced = await seedJob("technician", "already");
    jobs.refused = await seedJob("technician", "refused");
    jobs.demoted = await seedJob("technician", "demoted");
    jobs.ownersOwn = await seedJob("owner", "owners-own");
    jobs.together = await seedJob("technician", "together");
    jobs.managerBilledOwn = await seedJob("manager", "manager-billed-own");
    jobs.borrowed = await seedJob("technician", "borrowed");
    jobs.elsewhere = await seedJob("owner", "elsewhere");
    jobs.replayed = await seedJob("technician", "replayed");
    jobs.noReport = await seedJob("technician", "no-report");
    // Made before the technician accepted their invite (ten days ago): it is
    // not the business's job, although the technician is in the business now.
    jobs.beforeJoining = await seedJob("technician", "before-joining", {
      createdAt: ago(20),
    });
    // Shared by workspace with the owner of another business.
    const workspace = await prisma.workspace.create({
      data: {
        name: `${S} shared`,
        slug: `${S}-shared`,
        ownerId: people.owner.id,
        members: { create: { userId: people.outsider.id, status: "ACTIVE" } },
      },
    });
    workspaces.push(workspace.id);
    jobs.sharedOutside = await seedJob("technician", "shared-outside", {
      workspaceId: workspace.id,
    });
  });

  afterAll(async () => {
    const userIds = Object.values(people).map((p) => p.id);
    if (userIds.length === 0) return;
    const mine = { userId: { in: userIds } };
    await prisma.invoice.deleteMany({ where: mine });
    await prisma.inspection.deleteMany({ where: mine });
    await prisma.estimate.deleteMany({ where: mine });
    await prisma.report.deleteMany({ where: mine });
    await prisma.workspace.deleteMany({ where: { id: { in: workspaces } } });
    await prisma.userInvite.deleteMany({
      where: { organizationId: { in: organisations } },
    });
    await prisma.organization.deleteMany({
      where: { id: { in: organisations } },
    });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  it("the owner raises the invoice on a technician's job, billed under the owner", async () => {
    const job = jobs.forOwner;

    const res = await raise("owner", job);

    expect(res.status, JSON.stringify(res.json)).toBe(201);
    const row = await prisma.invoice.findUniqueOrThrow({
      where: { id: res.json.invoiceId },
    });
    expect(row).toMatchObject({
      userId: people.owner.id,
      reportId: job.report,
      clientId: job.client,
      estimateId: job.estimate,
      source: `inspection:${job.inspection}`,
      totalIncGST: 110000,
      currency: "AUD",
    });
    await expect(
      prisma.estimate.findUniqueOrThrow({
        where: { id: job.estimate },
        select: { status: true, updatedBy: true },
      }),
    ).resolves.toEqual({ status: "LOCKED", updatedBy: people.owner.id });
    await expect(
      prisma.inspection.findUniqueOrThrow({
        where: { id: job.inspection },
        select: { status: true, userId: true },
      }),
    ).resolves.toEqual({
      status: "IN_BILLING",
      userId: people.technician.id,
    });
    const moved = await prisma.auditLog.findFirst({
      where: { inspectionId: job.inspection, action: "INVOICE_ISSUED" },
    });
    expect(moved?.userId).toBe(people.owner.id);
    await expect(
      prisma.invoiceSequence.count({
        where: { userId: people.technician.id },
      }),
    ).resolves.toBe(0);
  });

  it("the owner and a manager both see that invoice, and a repeat returns it", async () => {
    const job = jobs.forOwner;
    const [invoice] = await invoicesOf(job);

    for (const who of ["owner", "manager"] as const) {
      const shown = await see(who, job);
      expect(shown.status, JSON.stringify(shown.json)).toBe(200);
      expect(shown.json.invoice?.id).toBe(invoice?.id);
      expect(shown.json.invoice?.lineItems).toHaveLength(1);
    }
    const again = await raise("manager", job);
    expect(again.status, JSON.stringify(again.json)).toBe(200);
    expect(again.json).toMatchObject({ invoiceId: invoice?.id, reused: true });
    await expect(invoicesOf(job)).resolves.toHaveLength(1);
  });

  it("a manager raises the invoice on a technician's job and sees it", async () => {
    const job = jobs.forManager;
    const issued = async () =>
      Promise.all((["owner", "manager", "technician"] as const).map(numbered));
    const [owner, manager, technician] = await issued();

    const res = await raise("manager", job);

    expect(res.status, JSON.stringify(res.json)).toBe(201);
    const row = await prisma.invoice.findUniqueOrThrow({
      where: { id: res.json.invoiceId },
    });
    expect(row.userId).toBe(people.owner.id);
    const log = await prisma.invoiceAuditLog.findFirst({
      where: { invoiceId: row.id, action: "created" },
    });
    expect(log?.userId).toBe(people.manager.id);
    await expect(issued()).resolves.toEqual([owner + 1, manager, technician]);
    const shown = await see("manager", job);
    expect(shown.json.invoice?.id).toBe(row.id);
  });

  it("an invoice the owner raised on a manager's job is the one the manager gets", async () => {
    const job = jobs.managersOwn;
    const first = await raise("owner", job);
    expect(first.status, JSON.stringify(first.json)).toBe(201);

    const second = await raise("manager", job);

    expect(second.status, JSON.stringify(second.json)).toBe(200);
    expect(second.json).toMatchObject({
      invoiceId: first.json.invoiceId,
      reused: true,
    });
    const shown = await see("manager", job);
    expect(shown.json.invoice?.id).toBe(first.json.invoiceId);
    await expect(invoicesOf(job)).resolves.toHaveLength(1);
  });

  it("the owner and a manager raising at the same moment make one invoice", async () => {
    const job = jobs.together;
    // signIn() answers per call, so each request is given its own caller.
    getServerSession
      .mockReset()
      .mockResolvedValueOnce({
        user: { id: people.owner.id, name: "owner", role: "ADMIN" },
      })
      .mockResolvedValueOnce({
        user: { id: people.manager.id, name: "manager", role: "MANAGER" },
      });
    const before = await numbered("owner");
    // Holds each request just short of its write until both have arrived.
    let arrived = 0;
    let release = () => {};
    const both = new Promise<void>((resolve) => {
      release = resolve;
    });
    const meet = async () => {
      arrived += 1;
      if (arrived === 2) release();
      else betweenCheckAndWrite.run = meet;
      await both;
    };
    betweenCheckAndWrite.run = meet;
    const send = async () =>
      answer(
        await generateInvoice(
          post(`/api/inspections/${job.inspection}/generate-invoice`),
          { params: Promise.resolve({ id: job.inspection }) },
        ),
      );

    try {
      const replies = await Promise.all([send(), send()]);

      expect(arrived).toBe(2);
      const statuses = replies.map((r) => r.status);
      expect(
        statuses.filter((s) => s === 201),
        JSON.stringify(replies),
      ).toHaveLength(1);
      // The other request is handed the same invoice, or told to try again.
      expect([200, 409], JSON.stringify(replies)).toContain(
        statuses.find((s) => s !== 201),
      );
      const rows = await invoicesOf(job);
      expect(rows.map((row) => row.userId)).toEqual([people.owner.id]);
      await expect(numbered("owner")).resolves.toBe(before + 1);
    } finally {
      betweenCheckAndWrite.run = null;
      release();
    }
  });

  it("an invoice already filed under the technician's job is reused, not doubled", async () => {
    const job = jobs.alreadyInvoiced;
    const earlier = await prisma.invoice.create({
      data: {
        userId: people.technician.id,
        reportId: job.report,
        estimateId: job.estimate,
        source: `inspection:${job.inspection}`,
        invoiceNumber: `${S}-earlier`,
        invoiceDate: new Date(),
        dueDate: new Date(),
        customerName: "Client",
        customerEmail: `${S}@client.local`,
        subtotalExGST: 100000,
        gstAmount: 10000,
        totalIncGST: 110000,
        amountDue: 110000,
      },
    });

    const res = await raise("owner", job);

    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json).toMatchObject({ invoiceId: earlier.id, reused: true });
    const shown = await see("owner", job);
    expect(shown.json.invoice?.id).toBe(earlier.id);
    await expect(invoicesOf(job)).resolves.toHaveLength(1);
  });

  it("the owner's own job is invoiced as before", async () => {
    const res = await raise("owner", jobs.ownersOwn);

    expect(res.status, JSON.stringify(res.json)).toBe(201);
    const row = await prisma.invoice.findUniqueOrThrow({
      where: { id: res.json.invoiceId },
    });
    expect(row.userId).toBe(people.owner.id);
  });

  it("a manager's own job is still billed to the manager", async () => {
    const res = await raise("manager", jobs.managerBilledOwn);

    expect(res.status, JSON.stringify(res.json)).toBe(201);
    const row = await prisma.invoice.findUniqueOrThrow({
      where: { id: res.json.invoiceId },
    });
    expect(row.userId).toBe(people.manager.id);
  });

  it("a job that does not exist gets not found", async () => {
    const missing = {
      inspection: `${S}-missing`,
      report: "",
      client: "",
      estimate: "",
    };

    const raised = await raise("owner", missing);
    const shown = await see("owner", missing);

    expect(raised.status, JSON.stringify(raised.json)).toBe(404);
    expect(shown.status, JSON.stringify(shown.json)).toBe(404);
  });

  it("a technician is refused on their own job, and nothing is written", async () => {
    const before = await footprint(jobs.refused);

    const raised = await raise("technician", jobs.refused);
    const shown = await see("technician", jobs.refused);

    expect(raised.status, JSON.stringify(raised.json)).toBe(403);
    expect(shown.status, JSON.stringify(shown.json)).toBe(403);
    await expect(footprint(jobs.refused)).resolves.toEqual(before);
  });

  it.each([
    ["the owner of another business", "outsider"],
    ["a manager in the owner's other organisation", "otherBranchManager"],
  ] as const)("%s gets not found, and nothing is written", async (_n, who) => {
    const before = await footprint(jobs.refused);
    expect(before.invoices).toBe(0);

    const raised = await raise(who, jobs.refused);
    const shown = await see(who, jobs.refused);

    expect(raised.status, JSON.stringify(raised.json)).toBe(404);
    expect(shown.status, JSON.stringify(shown.json)).toBe(404);
    await expect(footprint(jobs.refused)).resolves.toEqual(before);
  });

  it.each([
    ["the owner", "owner", "beforeJoining"],
    ["a manager", "manager", "beforeJoining"],
    ["another business's owner who shares the workspace", "outsider", "sharedOutside"],
  ] as const)(
    "a job that is not the caller's business's: %s gets not found, and nothing is written",
    async (_n, who, name) => {
      const before = await footprint(jobs[name]);
      expect(before.invoices).toBe(0);

      const raised = await raise(who, jobs[name]);
      const shown = await see(who, jobs[name]);

      expect(raised.status, JSON.stringify(raised.json)).toBe(404);
      expect(shown.status, JSON.stringify(shown.json)).toBe(404);
      await expect(footprint(jobs[name])).resolves.toEqual(before);
    },
  );

  it("an invoice on another report that borrows the job's tag or number is not shown", async () => {
    const borrow = (userId: string, tag: string, extra: object) =>
      prisma.invoice.create({
        data: {
          userId,
          reportId: jobs.elsewhere.report,
          invoiceNumber: `${S}-${tag}`,
          invoiceDate: new Date(),
          dueDate: new Date(),
          customerName: "Client",
          customerEmail: `${S}@client.local`,
          subtotalExGST: 100000,
          gstAmount: 10000,
          totalIncGST: 110000,
          amountDue: 110000,
          ...extra,
        },
      });
    await borrow(people.owner.id, "borrowed-tag", {
      source: `inspection:${jobs.borrowed.inspection}`,
    });
    await borrow(people.technician.id, "borrowed-number", {
      notes: `Follows ${S}-borrowed`,
    });

    for (const who of ["owner", "manager"] as const) {
      const shown = await see(who, jobs.borrowed);
      expect(shown.status, JSON.stringify(shown.json)).toBe(200);
      expect(shown.json.invoice).toBeNull();
    }
  });

  it("a colleague sees no invoice on a job with no report", async () => {
    await prisma.inspection.update({
      where: { id: jobs.noReport.inspection },
      data: { reportId: null },
    });
    await prisma.invoice.create({
      data: {
        userId: people.technician.id,
        reportId: jobs.elsewhere.report,
        invoiceNumber: `${S}-no-report`,
        invoiceDate: new Date(),
        dueDate: new Date(),
        customerName: "Client",
        customerEmail: `${S}@client.local`,
        subtotalExGST: 100000,
        gstAmount: 10000,
        totalIncGST: 110000,
        amountDue: 110000,
        notes: `Follows ${S}-no-report`,
      },
    });

    for (const who of ["owner", "manager"] as const) {
      const shown = await see(who, jobs.noReport);
      expect(shown.status, JSON.stringify(shown.json)).toBe(200);
      expect(shown.json.invoice).toBeNull();
    }
  });

  it("a stored reply is not given to a manager who has since left the business", async () => {
    const job = jobs.replayed;
    const send = async () => {
      signIn("manager");
      return answer(
        await generateInvoice(
          new NextRequest(
            `http://localhost/api/inspections/${job.inspection}/generate-invoice`,
            {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "Idempotency-Key": `${S}-replayed`,
              },
              body: "{}",
            },
          ),
          { params: Promise.resolve({ id: job.inspection }) },
        ),
      );
    };
    const first = await send();
    expect(first.status, JSON.stringify(first.json)).toBe(201);
    const stored = await send();
    expect(stored.json.invoiceId).toBe(first.json.invoiceId);

    const home = await prisma.user.findUniqueOrThrow({
      where: { id: people.manager.id },
      select: { organizationId: true },
    });
    try {
      await prisma.user.update({
        where: { id: people.manager.id },
        data: { organizationId: organisations[2] },
      });

      const after = await send();

      expect(after.status, JSON.stringify(after.json)).toBe(404);
      expect(after.json.invoiceId).toBeUndefined();
    } finally {
      await prisma.user.update({
        where: { id: people.manager.id },
        data: home,
      });
    }
  });

  it("a manager demoted between the check and the write writes nothing", async () => {
    const before = await footprint(jobs.demoted);
    const demote = vi.fn(async () => {
      await prisma.user.update({
        where: { id: people.manager.id },
        data: { role: "USER" },
      });
    });
    betweenCheckAndWrite.run = demote;

    try {
      const res = await raise("manager", jobs.demoted);

      expect(demote).toHaveBeenCalledTimes(1);
      expect(res.status, JSON.stringify(res.json)).toBe(404);
      await expect(footprint(jobs.demoted)).resolves.toEqual(before);
    } finally {
      betweenCheckAndWrite.run = null;
      await prisma.user.update({
        where: { id: people.manager.id },
        data: { role: "MANAGER" },
      });
    }
  });

  it("the job stays open until the invoice is paid", async () => {
    const refused = await close("owner", jobs.forOwner);

    expect(refused.status, JSON.stringify(refused.json)).toBe(409);
    expect(refused.json.missing).toContain("invoice_paid");
  });

  it("a card payment tells the invoice owner, never the technician", async () => {
    const [invoice] = await invoicesOf(jobs.forOwner);
    // Sending needs the mail provider; mark it sent as the send route would.
    await prisma.invoice.update({
      where: { id: invoice!.id },
      data: { status: "SENT" },
    });

    const paid = await reconcileInvoicePaymentIntent(
      { id: `evt_${S}` } as never,
      {
        id: `pi_${S}`,
        status: "succeeded",
        amount_received: invoice!.totalIncGST,
        currency: "aud",
        latest_charge: `ch_${S}`,
        metadata: {
          type: "invoice",
          invoiceId: invoice!.id,
          userId: invoice!.userId,
          invoiceNumber: invoice!.invoiceNumber,
        },
      } as never,
    );

    expect(paid.kind).toBe("recorded");
    const told = await vi.waitFor(async () => {
      const rows = await prisma.notification.findMany({
        where: { message: { contains: invoice!.invoiceNumber } },
        select: { userId: true },
      });
      expect(rows.length).toBeGreaterThan(0);
      return rows.map((r) => r.userId);
    });
    expect(told).toEqual([people.owner.id]);
  });

  it("closing a colleague's job still needs the owner: a manager is refused", async () => {
    const res = await close("manager", jobs.forOwner);

    expect(res.status, JSON.stringify(res.json)).toBe(404);
  });

  it("the paid invoice reaches the close summary and the owner closes the job", async () => {
    callAIProvider.mockClear();
    const draft = await buildCloseSummary({
      inspectionId: jobs.forOwner.inspection,
      userId: people.owner.id,
    });
    expect(draft.ok).toBe(true);
    expect(callAIProvider.mock.calls[0]?.[1].prompt).toContain(
      "$1,100.00 AUD",
    );

    const closed = await close("owner", jobs.forOwner);

    expect(closed.status, JSON.stringify(closed.json)).toBe(200);
    await expect(
      prisma.inspection.findUniqueOrThrow({
        where: { id: jobs.forOwner.inspection },
        select: { status: true },
      }),
    ).resolves.toEqual({ status: "CLOSED" });
  });

  it("the technician's job feeds show their field work and no invoice or payment event", async () => {
    const job = jobs.forOwner;
    const [invoice] = await invoicesOf(job);
    await prisma.auditLog.create({
      data: {
        inspectionId: job.inspection,
        userId: people.technician.id,
        action: "Photo uploaded",
        entityType: "InspectionPhoto",
        entityId: `${S}-photo`,
      },
    });
    // The payment notice writes its audit row after the webhook answers.
    await vi.waitFor(async () => {
      expect(
        await prisma.auditLog.count({
          where: {
            inspectionId: job.inspection,
            action: "INVOICE_PAID_OBSERVED",
          },
        }),
      ).toBe(1);
    });

    await prisma.inspection.update({
      where: { id: job.inspection },
      data: {
        closePackageStorageKey: `${S}-close.zip`,
        handoverPackageStorageKey: `${S}-handover.zip`,
      },
    });

    // Positive control: the business owner reads the same job and sees them.
    const owners = await history("owner", job, "job");
    expect(owners.status).toBe(200);
    expect(actionsIn(owners.json.inspection.auditLogs)).toEqual(
      expect.arrayContaining(["INVOICE_ISSUED", "INVOICE_PAID_OBSERVED"]),
    );
    expect(
      actionsIn((await history("owner", job, "activity")).json.activity),
    ).toContain("INVOICE_PAID_OBSERVED");

    expect(owners.json.inspection.handoverPackageStorageKey).toBe(
      `${S}-handover.zip`,
    );

    const opened = await history("technician", job, "job");
    expect(opened.status).toBe(200);
    const activity = await history("technician", job, "activity");
    expect(activity.status).toBe(200);
    for (const rows of [
      opened.json.inspection.auditLogs,
      activity.json.activity,
    ]) {
      expect(actionsIn(rows)).toContain("Photo uploaded");
      for (const withheld of WITHHELD) {
        expect(actionsIn(rows)).not.toContain(withheld);
      }
    }
    expect(opened.json.inspection.closePackageStorageKey).toBeNull();
    expect(opened.json.inspection.handoverPackageStorageKey).toBeNull();
    for (const body of [opened.json, activity.json]) {
      const sent = JSON.stringify(body);
      expect(sent).not.toContain(invoice!.id);
      expect(sent).not.toContain(invoice!.invoiceNumber);
    }
  });

  it("the technician's audit feed counts and finds no invoice event", async () => {
    const job = jobs.forOwner;

    const all = await history("technician", job, "audit");
    expect(all.status).toBe(200);
    expect(actionsIn(all.json.logs)).toContain("Photo uploaded");
    for (const withheld of WITHHELD) {
      expect(actionsIn(all.json.logs)).not.toContain(withheld);
    }
    expect(all.json.total).toBe(all.json.logs.length);
    expect(all.json.total).toBeLessThan(
      await prisma.auditLog.count({ where: { inspectionId: job.inspection } }),
    );

    for (const word of ["INVOICE", "PAID", "JOB_CLOSED"]) {
      const found = await history("technician", job, "audit", `?action=${word}`);
      expect(found.json).toEqual({ logs: [], total: 0 });
    }

    // Positive control: an owner reading their own job still finds the event.
    const own = await history(
      "owner",
      jobs.ownersOwn,
      "audit",
      "?action=INVOICE_ISSUED",
    );
    expect(own.json.total).toBe(1);
  });

  it("the technician's claim record carries no invoice evidence", async () => {
    const job = jobs.forOwner;
    const [invoice] = await invoicesOf(job);
    const claim = await prisma.claimProgress.upsert({
      where: { reportId: job.report },
      create: {
        reportId: job.report,
        inspectionId: job.inspection,
        currentState: "CLOSED",
      },
      update: { currentState: "CLOSED" },
    });
    await prisma.progressTransition.deleteMany({
      where: { claimProgressId: claim.id },
    });
    await prisma.progressTransition.create({
      data: {
        claimProgressId: claim.id,
        transitionKey: "close_job",
        fromState: "INVOICE_PAID",
        toState: "CLOSED",
        actorUserId: people.owner.id,
        actorRole: "ADMIN",
        actorName: "owner",
        integrityHash: `${S}-hash`,
        guardSnapshot: { evidence: { invoiceStatus: "PAID" } },
        integrationReceipts: { xero: invoice!.id },
      },
    });

    // Positive control: the owner is sent the evidence and the receipt.
    const owners = await claimOf("owner", job);
    expect(owners.status, JSON.stringify(owners.json)).toBe(200);
    expect(owners.json.data.recentTransitions[0]).toMatchObject({
      guardSnapshot: { evidence: { invoiceStatus: "PAID" } },
      integrationReceipts: { xero: invoice!.id },
    });

    const res = await claimOf("technician", job);
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.data.recentTransitions).toHaveLength(1);
    expect(res.json.data.recentTransitions[0]).toMatchObject({
      transitionKey: "close_job",
      toState: "CLOSED",
    });
    const sent = JSON.stringify(res.json);
    expect(sent).not.toContain("guardSnapshot");
    expect(sent).not.toContain("invoiceStatus");
    expect(sent).not.toContain(invoice!.id);
  });
});
