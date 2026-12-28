/**
 * Shared setup for the RA-8809 pricing tests: one business with its owner,
 * manager and technicians, another business, and thin callers for the real
 * routes. The test files mock `next-auth`; nothing here writes a scope, an
 * estimate or an approval into the database.
 */
import { vi } from "vitest";
import { NextRequest } from "next/server";
import { getServerSession } from "next-auth";
import { prisma } from "@/lib/prisma";
import { getWorkflowTemplate } from "@/lib/evidence/workflow-definitions";
import {
  POST as saveScopeRoute,
  GET as readScopeRoute,
} from "@/app/api/scopes/route";
import {
  POST as saveEstimateRoute,
  GET as readEstimateRoute,
} from "@/app/api/estimates/route";
import { GET as readEstimateByIdRoute } from "@/app/api/estimates/[id]/route";
import { PATCH as moveEstimateRoute } from "@/app/api/estimates/[id]/status/route";
import {
  GET as listApprovalsRoute,
  POST as requestApprovalRoute,
} from "@/app/api/reports/[id]/approvals/route";
import { POST as respondApprovalRoute } from "@/app/api/reports/[id]/approvals/[approvalId]/respond/route";

export const S = `ra8809-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
export const ago = (days: number) => new Date(Date.now() - days * 86_400_000);

export type Person =
  | "owner"
  | "manager"
  | "technician"
  | "colleague"
  | "mover"
  | "otherBranchManager"
  | "outsider"
  | "outsiderTechnician";

export const people = {} as Record<Person, { id: string; role: string }>;
export const business = {} as Record<"main" | "branch" | "other", string>;

export interface Job {
  inspection: string;
  report: string;
  client: string;
}

let requests = 0;
export function request(
  method: "GET" | "POST" | "PATCH",
  path: string,
  body?: object,
  key = `${S}-${++requests}`,
) {
  return new NextRequest(`http://localhost${path}`, {
    method,
    ...(method === "GET"
      ? {}
      : {
          headers: {
            "content-type": "application/json",
            "Idempotency-Key": key,
          },
          body: JSON.stringify(body ?? {}),
        }),
  });
}

export function sessionOf(who: Person) {
  return {
    user: { id: people[who].id, name: who, role: people[who].role },
  };
}

export function signIn(who: Person) {
  vi.mocked(getServerSession).mockResolvedValue(sessionOf(who) as never);
}

export async function answer(res: Response) {
  return { status: res.status, json: await res.json() };
}

const params = <T>(value: T) => ({ params: Promise.resolve(value) });

/** Round figures that appear nowhere else, so a leaked price can be searched for. */
export const PRICE = {
  mobilise: 2131.17,
  extract: 6244.35,
  subtotal: 8375.52,
  gst: 837.55,
  total: 9213.07,
};

export function scopeBody(job: Job) {
  return {
    reportId: job.report,
    scopeType: "WATER",
    siteVariables: { affectedAreaM2: 30 },
    labourParameters: { roles: [{ role: "Lead Tech", rate: 75, hours: 12 }] },
    summary: { labourCostTotal: PRICE.subtotal, totalDuration: 3 },
  };
}

export function estimateBody(job: Job, scopeId?: string, scale = 1) {
  const money = (value: number) => Math.round(value * scale * 100) / 100;
  return {
    reportId: job.report,
    ...(scopeId ? { scopeId } : {}),
    lineItems: [
      {
        category: "Labour",
        description: "Mobilisation call out",
        qty: 1,
        unit: "item",
        rate: money(PRICE.mobilise),
        subtotal: money(PRICE.mobilise),
      },
      {
        category: "Labour",
        description: "Water extraction, set up and monitoring",
        qty: 1,
        unit: "item",
        rate: money(PRICE.extract),
        subtotal: money(PRICE.extract),
      },
    ],
    labourSubtotal: money(PRICE.subtotal),
    subtotalExGST: money(PRICE.subtotal),
    gst: money(PRICE.gst),
    totalIncGST: money(PRICE.total),
    estimatedDuration: 3,
  };
}

export const saveScope = async (who: Person, body: object, key?: string) => {
  signIn(who);
  return answer(
    await saveScopeRoute(request("POST", "/api/scopes", body, key)),
  );
};

export const readScope = async (who: Person, job: Job) => {
  signIn(who);
  return answer(
    await readScopeRoute(request("GET", `/api/scopes?reportId=${job.report}`)),
  );
};

export const saveEstimate = async (who: Person, body: object, key?: string) => {
  signIn(who);
  return answer(
    await saveEstimateRoute(request("POST", "/api/estimates", body, key)),
  );
};

export const readEstimate = async (who: Person, job: Job) => {
  signIn(who);
  return answer(
    await readEstimateRoute(
      request("GET", `/api/estimates?reportId=${job.report}`),
    ),
  );
};

export const readEstimateById = async (who: Person, id: string) => {
  signIn(who);
  return answer(
    await readEstimateByIdRoute(
      request("GET", `/api/estimates/${id}`),
      params({ id }),
    ),
  );
};

export const move = async (who: Person, id: string, status: string) => {
  signIn(who);
  return answer(
    await moveEstimateRoute(
      request("PATCH", `/api/estimates/${id}/status`, { status }),
      params({ id }),
    ),
  );
};

export const listApprovals = async (who: Person, job: Job) => {
  signIn(who);
  return answer(
    await listApprovalsRoute(
      request("GET", `/api/reports/${job.report}/approvals`),
      params({ id: job.report }),
    ),
  );
};

export const requestApproval = async (
  who: Person,
  job: Job,
  body: object = { approvalType: "COST_ESTIMATE" },
  key?: string,
) => {
  signIn(who);
  return answer(
    await requestApprovalRoute(
      request("POST", `/api/reports/${job.report}/approvals`, body, key),
      params({ id: job.report }),
    ),
  );
};

export const respond = async (
  who: Person,
  job: Job,
  approvalId: string,
  status: "APPROVED" | "REJECTED",
) => {
  signIn(who);
  return answer(
    await respondApprovalRoute(
      request(
        "POST",
        `/api/reports/${job.report}/approvals/${approvalId}/respond`,
        { status },
      ),
      params({ id: job.report, approvalId }),
    ),
  );
};

/**
 * The accounts as invites and sign-up leave them. A member belongs to the
 * business from the invite they accepted, ten days ago.
 */
export async function setUpBusinesses() {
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
  await account("colleague", "USER");
  await account("mover", "MANAGER");
  await account("otherBranchManager", "MANAGER");
  await account("outsider", "ADMIN");
  await account("outsiderTechnician", "USER");

  const organisation = async (
    ownedBy: Person,
    tag: "main" | "branch" | "other",
  ) => {
    const org = await prisma.organization.create({
      data: { name: `${S} ${tag}`, ownerId: people[ownedBy].id, country: "AU" },
    });
    business[tag] = org.id;
  };
  await organisation("owner", "main");
  await organisation("owner", "branch");
  await organisation("outsider", "other");

  const join = (who: Person, organizationId: string) =>
    prisma.user.update({
      where: { id: people[who].id },
      data: { organizationId },
    });
  await join("owner", business.main);
  await join("outsider", business.other);

  const invite = async (who: Person, tag: "main" | "branch" | "other") => {
    await join(who, business[tag]);
    await prisma.userInvite.create({
      data: {
        token: `${S}-invite-${who}`,
        email: `${S}-${who}@test.local`,
        role: people[who].role as "MANAGER" | "USER",
        organizationId: business[tag],
        createdById: people[tag === "other" ? "outsider" : "owner"].id,
        expiresAt: ago(-30),
        usedAt: ago(10),
        createdAt: ago(11),
        acceptedUserId: people[who].id,
        acceptanceProvider: "credentials",
      },
    });
  };
  await invite("manager", "main");
  await invite("technician", "main");
  await invite("colleague", "main");
  await invite("mover", "main");
  await invite("otherBranchManager", "branch");
  await invite("outsiderTechnician", "other");
}

/** A field job as the technician leaves it: client, report and job, no price. */
export async function seedJob(
  creator: Person,
  tag: string,
  placed: { createdAt?: Date; workspaceId?: string } = {},
): Promise<Job> {
  const userId = people[creator].id;
  const client = await prisma.client.create({
    data: {
      userId,
      name: `Client ${tag}`,
      email: `${S}-${tag}@ra8809-client.com.au`,
    },
  });
  const report = await prisma.report.create({
    data: {
      userId,
      clientId: client.id,
      title: `${S} ${tag}`,
      clientName: client.name,
      propertyAddress: "1 Pricing St, Brisbane QLD",
      hazardType: "WATER",
      insuranceType: "Building",
      status: "COMPLETED",
      ...placed,
    },
  });
  const inspection = await prisma.inspection.create({
    data: {
      userId,
      reportId: report.id,
      clientId: client.id,
      inspectionNumber: `${S}-${tag}`,
      propertyAddress: "1 Pricing St, Brisbane QLD",
      propertyPostcode: "4000",
      claimType: "WATER",
      status: "SUBMITTED",
      ...placed,
    },
  });
  return { inspection: inspection.id, report: report.id, client: client.id };
}

/**
 * The technician's site capture: one record for each kind of evidence a water
 * job must hold before its report can be sent.
 */
export async function captureFieldEvidence(creator: Person, job: Job) {
  const classes = new Set(
    getWorkflowTemplate("WATER_DAMAGE")
      .steps.filter((step) => step.isMandatory)
      .flatMap((step) => step.requiredEvidenceClasses),
  );
  await prisma.evidenceItem.createMany({
    data: [...classes].map((evidenceClass) => ({
      inspectionId: job.inspection,
      evidenceClass,
      title: `${S} ${evidenceClass}`,
      capturedById: people[creator].id,
      capturedByName: creator,
    })),
  });
}

export async function removeBusinesses() {
  const userIds = Object.values(people).map((p) => p.id);
  if (userIds.length === 0) return;
  const mine = { userId: { in: userIds } };
  await prisma.securityEvent.deleteMany({ where: mine });
  await prisma.invoice.deleteMany({ where: mine });
  await prisma.inspection.deleteMany({ where: mine });
  await prisma.estimate.deleteMany({ where: mine });
  await prisma.report.deleteMany({ where: mine });
  await prisma.workspace.deleteMany({
    where: { ownerId: { in: userIds } },
  });
  await prisma.userInvite.deleteMany({
    where: { organizationId: { in: Object.values(business) } },
  });
  await prisma.organization.deleteMany({
    where: { id: { in: Object.values(business) } },
  });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
}
