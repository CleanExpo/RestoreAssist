/**
 * RA-9330 / RA-9329: the ordinary screens never reach another business.
 *
 * Real Postgres, real route handlers; only the signed-in session is supplied.
 * Two ordinary owners in different organisations and one login on the
 * RestoreAssist staff allowlist each try to list, search, open and change the
 * other business's jobs, clients, invoices and reports. Runs when DATABASE_URL
 * is set (`npm run test:db`).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const signedIn = vi.hoisted(() => ({ session: null as unknown }));
vi.mock("next-auth", async (original) => ({
  ...(await original<typeof import("next-auth")>()),
  getServerSession: async () => signedIn.session,
}));
vi.mock("@/lib/auth/get-api-session", () => ({
  getApiSession: async () => signedIn.session,
}));
vi.mock("@/lib/rate-limiter", async (original) => ({
  ...(await original<typeof import("@/lib/rate-limiter")>()),
  applyRateLimit: vi.fn().mockResolvedValue(null),
}));

import { NextRequest } from "next/server";
import { GET as listClients } from "@/app/api/clients/route";
import {
  DELETE as deleteClient,
  GET as openClient,
  PUT as changeClient,
} from "@/app/api/clients/[id]/route";
import { GET as listJobs } from "@/app/api/inspections/route";
import {
  DELETE as deleteJob,
  GET as openJob,
  PATCH as changeJob,
} from "@/app/api/inspections/[id]/route";
import { GET as listInvoices } from "@/app/api/invoices/route";
import {
  DELETE as deleteInvoice,
  GET as openInvoice,
  PUT as changeInvoice,
} from "@/app/api/invoices/[id]/route";
import { GET as listReports } from "@/app/api/reports/route";
import {
  DELETE as deleteReport,
  GET as openReport,
  PUT as changeReport,
} from "@/app/api/reports/[id]/route";
import { GET as searchAll } from "@/app/api/search/route";
import {
  assertInspectionReadable,
  assertInspectionTenancy,
  assertReportLinkable,
  assertReportTenancy,
  canLinkRecord,
  reportLinkableInTx,
  resolveInspectionWrite,
  resolveInspectionWriteReach,
  resolveLeadReach,
  resolveLeadWriteReach,
} from "@/lib/auth/assert-tenancy";
import { prisma } from "@/lib/prisma";

const S = `srx${Date.now().toString(36)}`;
const PEOPLE = ["owner-a", "owner-b", "staff"] as const;
type Person = (typeof PEOPLE)[number];
type Kind = "job" | "client" | "invoice" | "report";
const id = (person: Person, kind: string) => `${S}-${person}-${kind}`;
const user = (person: Person) => id(person, "user");
const as = (person: Person) => ({
  user: { id: user(person), role: "ADMIN", email: `${user(person)}@test.local` },
  expires: "",
});

type Handler = (
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) => Promise<Response>;

async function call(handler: Handler, path: string, target = "", method = "GET", body?: object) {
  const response = await handler(
    new NextRequest(`http://localhost${path}`, {
      method,
      headers: { origin: "http://localhost", host: "localhost", "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }),
    { params: Promise.resolve({ id: target }) },
  );
  return { status: response.status, text: await response.text() };
}

const LISTS: [string, Kind, Handler, string][] = [
  ["the job list", "job", listJobs as Handler, "/api/inspections?limit=100"],
  ["the job list on a phone", "job", listJobs as Handler, "/api/inspections?limit=100&view=mobile"],
  ["the job list, searched", "job", listJobs as Handler, `/api/inspections?limit=100&search=${S}`],
  ["the client list and job page picker", "client", listClients as Handler, "/api/clients?limit=100"],
  ["the client list, searched", "client", listClients as Handler, `/api/clients?limit=100&search=${S}`],
  ["the invoice list", "invoice", listInvoices as Handler, "/api/invoices?limit=100"],
  ["the invoice list, searched", "invoice", listInvoices as Handler, `/api/invoices?limit=100&search=${S}`],
  ["the report list", "report", listReports as Handler, "/api/reports?page=1&limit=100"],
  ["the report list, searched", "report", listReports as Handler, `/api/reports?page=1&limit=100&search=${S}`],
];
const OPENS: [Kind, Handler, string][] = [
  ["job", openJob as Handler, "/api/inspections/x"],
  ["client", openClient as Handler, "/api/clients/x"],
  ["invoice", openInvoice as Handler, "/api/invoices/x"],
  ["report", openReport as Handler, "/api/reports/x"],
];
const CHANGES: [string, Kind, Handler, string, object][] = [
  ["change", "job", changeJob as Handler, "PATCH", { technicianName: "Changed" }],
  ["assign", "job", changeJob as Handler, "PATCH", { technicianId: null }],
  ["change", "client", changeClient as Handler, "PUT", { name: "Changed", email: `${S}@changed.test` }],
  ["change", "invoice", changeInvoice as Handler, "PUT", { customerName: "Changed", notes: "Changed" }],
  ["change", "report", changeReport as Handler, "PUT", { title: "Changed", clientName: "Changed" }],
  ["delete", "job", deleteJob as Handler, "DELETE", {}],
  ["delete", "client", deleteClient as Handler, "DELETE", {}],
  ["delete", "invoice", deleteInvoice as Handler, "DELETE", {}],
  ["delete", "report", deleteReport as Handler, "DELETE", {}],
];

/** Every row the other business owns, for a before and after comparison. */
const snapshot = async (person: Person) =>
  JSON.stringify([
    await prisma.inspection.findUnique({ where: { id: id(person, "job") } }),
    await prisma.client.findUnique({ where: { id: id(person, "client") } }),
    await prisma.invoice.findUnique({ where: { id: id(person, "invoice") } }),
    await prisma.report.findUnique({ where: { id: id(person, "report") } }),
  ]);

const PAIRS: [Person, Person][] = [
  ["owner-a", "owner-b"],
  ["owner-b", "owner-a"],
  ["staff", "owner-a"],
  ["staff", "owner-b"],
  ["owner-a", "staff"],
];

describe.skipIf(!process.env.DATABASE_URL)("ordinary screens stay inside one business", () => {
  beforeAll(async () => {
    for (const person of PEOPLE) {
      const userId = user(person);
      await prisma.user.create({
        data: {
          id: userId,
          email: `${userId}@test.local`,
          name: person,
          role: "ADMIN",
          subscriptionStatus: "ACTIVE",
        },
      });
      await prisma.organization.create({
        data: { id: id(person, "org"), name: `${S} ${person}`, ownerId: userId },
      });
      await prisma.user.update({
        where: { id: userId },
        data: { organizationId: id(person, "org") },
      });
      await prisma.client.create({
        data: {
          id: id(person, "client"),
          name: `${S} ${person} client`,
          email: `${id(person, "client")}@test.local`,
          userId,
        },
      });
      await prisma.report.create({
        data: {
          id: id(person, "report"),
          title: `${S} ${person} report`,
          clientName: `${S} ${person} client`,
          propertyAddress: `${S} ${person} street`,
          hazardType: "Water",
          insuranceType: "Home",
          userId,
        },
      });
      await prisma.inspection.create({
        data: {
          id: id(person, "job"),
          inspectionNumber: `${S}-${person}`,
          propertyAddress: `${S} ${person} street`,
          propertyPostcode: "4000",
          userId,
        },
      });
      await prisma.invoice.create({
        data: {
          id: id(person, "invoice"),
          invoiceNumber: `${S}-${person}-inv`,
          dueDate: new Date("2030-01-01"),
          customerName: `${S} ${person} client`,
          customerEmail: `${id(person, "client")}@test.local`,
          subtotalExGST: 1000,
          gstAmount: 100,
          totalIncGST: 1100,
          amountDue: 1100,
          userId,
        },
      });
    }
  });

  beforeEach(() => {
    vi.stubEnv("PLATFORM_SUPPORT_USER_IDS", user("staff"));
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    const mine = { userId: { startsWith: S } };
    await prisma.invoice.deleteMany({ where: mine });
    await prisma.inspection.deleteMany({ where: mine });
    await prisma.report.deleteMany({ where: mine });
    await prisma.client.deleteMany({ where: mine });
    await prisma.user.updateMany({
      where: { id: { startsWith: S } },
      data: { organizationId: null },
    });
    await prisma.organization.deleteMany({ where: { id: { startsWith: S } } });
    await prisma.user.deleteMany({ where: { id: { startsWith: S } } });
    await prisma.$disconnect();
  });

  // The control: a route that answered nobody would pass every refusal below.
  describe.each(PEOPLE)("%s still reaches their own", (person) => {
    it.each(LISTS)("in %s", async (_name, kind, handler, path) => {
      signedIn.session = as(person);
      const { status, text } = await call(handler, path);
      expect(status).toBe(200);
      expect(text).toContain(id(person, kind));
    });
    it.each(OPENS)("opening a %s", async (kind, handler, path) => {
      signedIn.session = as(person);
      expect((await call(handler, path, id(person, kind))).status).toBe(200);
    });
    it.each(CHANGES.filter(([verb]) => verb !== "delete"))(
      "with a request to %s a %s",
      async (_verb, kind, handler, method, body) => {
        signedIn.session = as(person);
        // An invoice is changed from the version that was opened.
        const opened =
          kind === "invoice"
            ? {
                expectedUpdatedAt: (
                  await prisma.invoice.findUniqueOrThrow({ where: { id: id(person, kind) } })
                ).updatedAt,
              }
            : {};
        const { status, text } = await call(handler, "/api/x", id(person, kind), method, {
          ...body,
          ...opened,
          ...("email" in body ? { email: `${id(person, "client")}@test.local` } : {}),
          ...("name" in body ? { name: `${S} ${person} client` } : {}),
        });
        expect(`${status} ${status === 200 ? "" : text}`).toBe("200 ");
      },
    );
    it("in global search", async () => {
      signedIn.session = as(person);
      const { status, text } = await call(searchAll as Handler, `/api/search?q=${S}`);
      expect(status).toBe(200);
      expect(text).toContain(id(person, "job"));
    });
  });

  describe.each(PAIRS)("%s cannot reach the records of %s", (caller, other) => {
    it.each(LISTS)("in %s", async (_name, _kind, handler, path) => {
      signedIn.session = as(caller);
      const { status, text } = await call(handler, path);
      expect(status).toBe(200);
      expect(text).not.toContain(`${S}-${other}`);
      expect(text).not.toContain(`${S} ${other}`);
    });

    it("in global search", async () => {
      signedIn.session = as(caller);
      const { status, text } = await call(searchAll as Handler, `/api/search?q=${S}`);
      expect(status).toBe(200);
      expect(text).not.toContain(`${S}-${other}`);
      expect(text).not.toContain(`${S} ${other}`);
    });

    it.each(OPENS)("by opening a %s", async (kind, handler, path) => {
      signedIn.session = as(caller);
      const { status, text } = await call(handler, path, id(other, kind));
      expect(status).toBe(404);
      expect(text).not.toContain(`${S} ${other}`);
    });

    it.each(CHANGES)("by a request to %s a %s", async (_verb, kind, handler, method, body) => {
      signedIn.session = as(caller);
      const before = await snapshot(other);
      const { status } = await call(handler, "/api/x", id(other, kind), method, body);
      expect(status).toBe(404);
      expect(await snapshot(other)).toBe(before);
    });

    it("through any shared check other routes rely on", async () => {
      const session = as(caller);
      const job = id(other, "job");
      const report = id(other, "report");
      const reached = {
        assertInspectionTenancy: (await assertInspectionTenancy(session, job)).ok,
        assertInspectionReadable: (await assertInspectionReadable(session, job)).ok,
        resolveInspectionWrite: (await resolveInspectionWrite(session, job)).ok,
        assertReportTenancy: (await assertReportTenancy(session, report)).ok,
        assertReportLinkable: (await assertReportLinkable(session, report)).ok,
        reportLinkableInTx: await prisma.$transaction((tx) =>
          reportLinkableInTx(tx, user(caller), report),
        ),
        canLinkClient: await canLinkRecord(session, "client", id(other, "client")),
        canLinkReport: await canLinkRecord(session, "report", report),
      };
      expect(Object.entries(reached).filter(([, ok]) => ok)).toEqual([]);

      const write = await resolveInspectionWriteReach(session);
      const leads = [await resolveLeadReach(session), await resolveLeadWriteReach(session)];
      if (!write.ok) throw new Error("a signed-in caller always has a reach");
      expect(await prisma.inspection.count({ where: { AND: [{ id: job }, write.data] } })).toBe(0);
      for (const lead of leads) {
        if (!lead.ok) throw new Error("a signed-in caller always has a reach");
        expect(
          await prisma.client.count({
            where: { AND: [{ id: id(other, "client") }, lead.data.client] },
          }),
        ).toBe(0);
      }
    });
  });

  // The production setting offered as today's stopgap: an empty allowlist.
  it("with the allowlist empty, staff reach only their own business", async () => {
    vi.stubEnv("PLATFORM_SUPPORT_USER_IDS", "");
    signedIn.session = as("staff");
    for (const [, kind, handler, path] of LISTS) {
      const { text } = await call(handler, path);
      expect(text).toContain(id("staff", kind));
      expect(text).not.toContain(`${S}-owner`);
    }
    for (const [kind, handler, path] of OPENS) {
      expect((await call(handler, path, id("owner-a", kind))).status).toBe(404);
    }
  });
});
