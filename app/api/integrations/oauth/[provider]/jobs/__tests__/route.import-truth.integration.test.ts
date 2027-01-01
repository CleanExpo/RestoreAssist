/**
 * RA-7663 — Real-database proof that the job import tells the truth.
 *
 * `route.test.ts` mocks the database, so it cannot see a report the real one
 * refuses. Here prisma is NOT mocked: one synthetic ServiceM8 job is seeded and
 * the real database decides, both when it refuses the report and when it takes
 * it.
 *
 * Runs only when DATABASE_URL is set, like the neighbouring
 * `*.integration.test.ts` suites.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const getServerSession = vi.fn();
vi.mock("next-auth", () => ({
  getServerSession: (...a: unknown[]) => getServerSession(...a),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));

import { prisma } from "@/lib/prisma";
import { POST as importClients } from "../../clients/route";
import { GET, POST } from "../route";

const HAS_DB = !!process.env.DATABASE_URL;
const S = `ra7663-${Date.now().toString(36)}`;
const ids = { user: "", integration: "", externalJob: "" };

describe.skipIf(!HAS_DB)(
  "POST /api/integrations/oauth/servicem8/jobs against a real database (RA-7663)",
  () => {
    beforeAll(async () => {
      const user = await prisma.user.create({
        data: {
          email: `${S}@test.local`,
          role: "ADMIN",
          subscriptionStatus: "ACTIVE",
        },
      });
      ids.user = user.id;

      const integration = await prisma.integration.create({
        data: {
          userId: user.id,
          provider: "SERVICEM8",
          name: "ServiceM8",
          status: "CONNECTED",
        },
      });
      ids.integration = integration.id;

      const job = await prisma.externalJob.create({
        data: {
          integrationId: integration.id,
          externalId: `${S}-sm8-job-1`,
          title: "Synthetic burst pipe, kitchen",
          status: "IN_PROGRESS",
          address: "1 Example St, Brisbane QLD 4000",
          description: "Synthetic test job",
          rawData: { uuid: `${S}-sm8-job-1` },
        },
      });
      ids.externalJob = job.id;
    });

    afterAll(async () => {
      if (ids.user) {
        await prisma.report.deleteMany({ where: { userId: ids.user } });
        // Integration and ExternalJob cascade from the user.
        await prisma.user.delete({ where: { id: ids.user } });
      }
    });

    const importJob = async (jobId = `${S}-sm8-job-1`) => {
      getServerSession.mockResolvedValue({ user: { id: ids.user } });
      const row = await prisma.externalJob.findFirstOrThrow({
        where: { integrationId: ids.integration, externalId: jobId },
      });
      const res = await POST(
        new NextRequest(
          "http://localhost/api/integrations/oauth/servicem8/jobs",
          {
            method: "POST",
            body: JSON.stringify({ jobIds: [jobId], rows: { [jobId]: row.id }, jobType: "WATER" }),
          },
        ),
        { params: Promise.resolve({ provider: "servicem8" }) },
      );
      return { status: res.status, body: await res.json() };
    };

    it("answers success: false, imported: 0, failed: 1 when the database rejects the report", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      // The import reads the already-synced job; it must not call ServiceM8.
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("no external calls in this test"));
      // A rule of the database itself, for this user's reports only.
      const rule = `"ra7663_refuse_${S.replace(/\W/g, "_")}"`;
      await prisma.$executeRawUnsafe(
        `ALTER TABLE "Report" ADD CONSTRAINT ${rule} CHECK ("userId" <> '${ids.user}') NOT VALID`,
      );
      let result: Awaited<ReturnType<typeof importJob>>;
      try {
        result = await importJob();
      } finally {
        await prisma.$executeRawUnsafe(`ALTER TABLE "Report" DROP CONSTRAINT ${rule}`);
      }
      expect(fetchSpy).not.toHaveBeenCalled();
      fetchSpy.mockRestore();
      expect(result).toEqual({
        status: 422,
        body: expect.objectContaining({
          success: false,
          imported: 0,
          failed: 1,
          errors: [{ id: `${S}-sm8-job-1`, error: expect.any(String) }],
        }),
      });
      // The database really did refuse: nothing of the import is left.
      expect(await prisma.report.count({ where: { userId: ids.user } })).toBe(0);
      expect(await prisma.activationEvent.count({ where: { userId: ids.user } })).toBe(0);
      const job = await prisma.externalJob.findUnique({ where: { id: ids.externalJob } });
      expect(job?.claimId).toBeNull();
    });

    it("saves one report for a job, however often it is imported", async () => {
      // The import reads the already-synced ExternalJob row; it must not call
      // ServiceM8. Any outbound fetch fails the test.
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("no external calls in this test"));

      // Two at once: both asked for it, and it is there for both.
      const together = await Promise.all([importJob(), importJob()]);
      expect(together.map((r) => r.body.imported)).toEqual([1, 1]);
      const again = await importJob();

      expect(fetchSpy).not.toHaveBeenCalled();
      fetchSpy.mockRestore();
      expect(again.status).toBe(200);
      expect(again.body).toMatchObject({ success: true, imported: 1, failed: 0 });

      const reports = await prisma.report.findMany({
        where: { userId: ids.user },
      });
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({
        title: "Synthetic burst pipe, kitchen",
        propertyAddress: "1 Example St, Brisbane QLD 4000",
        clientName: "To be completed",
        status: "PENDING",
        hazardType: "Water",
      });
      const job = await prisma.externalJob.findUnique({
        where: { id: ids.externalJob },
      });
      expect(job?.claimId).toBe(reports[0].id);
      // The first saved report is counted once, by the save itself.
      const events = await prisma.activationEvent.findMany({
        where: { userId: ids.user, eventName: "first_report_saved" },
      });
      expect(events.map((e) => e.properties)).toEqual([{ reportId: reports[0].id }]);
    });

    it("gives a job its client when both are imported at the same moment", async () => {
      const client = await prisma.client.create({
        data: { userId: ids.user, name: "Same Moment", email: `${S}-moment@test.local` },
      });
      const synced = await prisma.externalClient.create({
        data: { integrationId: ids.integration, externalId: `${S}-moment`, name: "Synced Name", rawData: {} },
      });
      const job = await prisma.externalJob.create({
        data: {
          integrationId: ids.integration,
          externalId: `${S}-moment-job`,
          clientExternalId: `${S}-moment`,
          title: "Same moment",
          rawData: {},
        },
      });
      // The client's import has linked them, and looked for their jobs, but is
      // not saved yet.
      let sent!: ReturnType<typeof importJob>;
      await prisma.$transaction(async (tx) => {
        await tx.externalClient.update({ where: { id: synced.id }, data: { contactId: client.id } });
        sent = importJob(`${S}-moment-job`);
        await new Promise((resolve) => setTimeout(resolve, 400));
      });
      expect((await sent).body).toMatchObject({ imported: 1, failed: 0 });
      const { claimId } = await prisma.externalJob.findUniqueOrThrow({ where: { id: job.id } });
      expect(await prisma.report.findUniqueOrThrow({ where: { id: claimId! } })).toMatchObject({
        clientId: client.id,
        clientName: "Same Moment",
      });
    });

    it("gives a job its client when they are first synced, and imported, while the job is being saved", async () => {
      const externalId = `${S}-new-client`;
      const job = await prisma.externalJob.create({
        data: {
          integrationId: ids.integration,
          externalId: `${externalId}-job`,
          clientExternalId: externalId,
          title: "New client",
          rawData: {},
        },
      });
      let sentJob!: ReturnType<typeof importJob>;
      let sentClient!: ReturnType<typeof importClients>;
      await prisma.$transaction(async (tx) => {
        // The job's import has looked for the client, and waits here to be saved.
        await tx.$queryRaw`SELECT "id" FROM "ExternalJob" WHERE "id" = ${job.id} FOR UPDATE`;
        sentJob = importJob(`${externalId}-job`);
        await new Promise((resolve) => setTimeout(resolve, 400));
        const synced = await prisma.externalClient.create({
          data: {
            integrationId: ids.integration,
            externalId,
            name: "New Client",
            email: `${externalId}@test.local`,
            rawData: {},
          },
        });
        sentClient = importClients(
          new NextRequest("http://localhost/api/integrations/oauth/servicem8/clients", {
            method: "POST",
            body: JSON.stringify({ clientIds: [externalId], rows: { [externalId]: synced.id } }),
          }),
          { params: Promise.resolve({ provider: "servicem8" }) },
        );
        await new Promise((resolve) => setTimeout(resolve, 400));
      });
      expect((await sentJob).body).toMatchObject({ imported: 1, failed: 0 });
      expect((await sentClient).status).toBe(200);
      const { contactId } = await prisma.externalClient.findFirstOrThrow({ where: { externalId } });
      const { claimId } = await prisma.externalJob.findUniqueOrThrow({ where: { id: job.id } });
      expect(contactId).toBeTruthy();
      expect(await prisma.report.findUniqueOrThrow({ where: { id: claimId! } })).toMatchObject({
        clientId: contactId,
        clientName: "New Client",
      });
    });

    it("does not save a job for a client a sync has just taken it from", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const client = await prisma.client.create({
        data: { userId: ids.user, name: "Old Client", email: `${S}-old@test.local` },
      });
      await prisma.externalClient.create({
        data: { integrationId: ids.integration, externalId: `${S}-old`, name: "Old Client", contactId: client.id, rawData: {} },
      });
      const early = await prisma.report.create({
        data: {
          userId: ids.user,
          title: "Imported early",
          description: "",
          clientName: "To be completed",
          propertyAddress: "1 Example St",
          hazardType: "Water",
          insuranceType: "UNKNOWN",
        },
      });
      for (const claimId of [null, early.id]) {
        const job = await prisma.externalJob.create({
          data: {
            integrationId: ids.integration,
            externalId: `${S}-taken-${claimId ? "early" : "new"}`,
            clientExternalId: `${S}-old`,
            title: "Taken",
            claimId,
            rawData: {},
          },
        });
        let sent!: ReturnType<typeof importJob>;
        await prisma.$transaction(async (tx) => {
          await tx.externalJob.update({ where: { id: job.id }, data: { clientExternalId: `${S}-other` } });
          sent = importJob(job.externalId);
          await new Promise((resolve) => setTimeout(resolve, 400));
        });
        expect((await sent).body).toMatchObject({ imported: 1, failed: 0 });
      }
      expect(await prisma.report.count({ where: { clientId: client.id } })).toBe(0);
      // Read again, so it was saved without the client it no longer has.
      const jobs = await prisma.externalJob.findMany({ where: { clientExternalId: `${S}-other` } });
      expect(jobs.every((job) => job.claimId)).toBe(true);
      await prisma.externalJob.deleteMany({ where: { clientExternalId: `${S}-other` } });
    });

    it("saves the details a sync has just corrected", async () => {
      const job = await prisma.externalJob.create({
        data: { integrationId: ids.integration, externalId: `${S}-corrected`, title: "Old", address: "1 Old St", rawData: {} },
      });
      let sent!: ReturnType<typeof importJob>;
      await prisma.$transaction(async (tx) => {
        await tx.externalJob.update({ where: { id: job.id }, data: { title: "New", address: "2 New St" } });
        sent = importJob(job.externalId);
        await new Promise((resolve) => setTimeout(resolve, 400));
      });
      expect((await sent).body).toMatchObject({ imported: 1, failed: 0 });
      const { claimId } = await prisma.externalJob.findUniqueOrThrow({ where: { id: job.id } });
      expect(await prisma.report.findUniqueOrThrow({ where: { id: claimId! } })).toMatchObject({
        title: "New",
        propertyAddress: "2 New St",
      });
    });

    it("imports a job whose client was deleted here, under the name it came with", async () => {
      await prisma.externalClient.create({
        data: { integrationId: ids.integration, externalId: `${S}-deleted`, name: "Came With", contactId: "client-since-deleted", rawData: {} },
      });
      const job = await prisma.externalJob.create({
        data: { integrationId: ids.integration, externalId: `${S}-deleted-job`, clientExternalId: `${S}-deleted`, title: "Job", rawData: {} },
      });
      expect((await importJob(job.externalId)).body).toMatchObject({ imported: 1, failed: 0 });
      const { claimId } = await prisma.externalJob.findUniqueOrThrow({ where: { id: job.id } });
      expect(await prisma.report.findUniqueOrThrow({ where: { id: claimId! } })).toMatchObject({
        clientId: null,
        clientName: "Came With",
      });
    });

    it("lists what is not imported past the first page, and a job whose report was deleted", async () => {
      const report = await prisma.report.create({
        data: {
          userId: ids.user,
          title: "Already in",
          description: "",
          clientName: "Mock",
          propertyAddress: "1 Example St",
          hazardType: "Water",
          insuranceType: "UNKNOWN",
        },
      });
      // Imported here, whether or not the tests above have run.
      const seeded = await prisma.externalJob.findUniqueOrThrow({
        where: { id: ids.externalJob },
      });
      await prisma.externalJob.update({
        where: { id: seeded.id },
        data: { claimId: report.id },
      });
      const more = Array.from({ length: 5 }, (_, i) => `${S}-list-${i}`);
      await prisma.externalJob.createMany({
        data: more.map((externalId, i) => ({
          integrationId: ids.integration,
          externalId,
          title: "Same title",
          rawData: {},
          claimId: i === 4 ? "report-since-deleted" : i === 3 ? report.id : null,
        })),
      });
      const get = async (query: string) => {
        getServerSession.mockResolvedValue({ user: { id: ids.user } });
        return GET(
          new NextRequest(
            `http://localhost/api/integrations/oauth/servicem8/jobs?unimported=1${query}`,
          ),
          { params: Promise.resolve({ provider: "servicem8" }) },
        );
      };
      const list = async (after = "") =>
        (await get(`&limit=2&after=${after}`)).json();
      for (const limit of ["abc", "0", "-1", "1.5", ""]) {
        expect((await (await get(`&limit=${limit}`)).json()).jobs).toHaveLength(4);
      }
      expect((await get("&after=not%20a%20place")).status).toBe(400);
      const mine = { integrationId: ids.integration, externalId: { in: more } };
      const pages = [await list()];
      expect(pages[0].pagination).toMatchObject({ total: 4, hasMore: true });
      const [first, second] = pages[0].jobs;
      // Both are imported by someone else before the next page is asked for.
      await prisma.externalJob.updateMany({
        where: { id: { in: [first.id, second.id] } },
        data: { claimId: report.id },
      });
      // And the last one is renamed: the next page still goes on from here.
      await prisma.externalJob.update({ where: { id: second.id }, data: { title: "Zz" } });
      pages.push(await list(pages[0].pagination.next));
      expect(pages[1].pagination).toMatchObject({ total: 2, hasMore: false });
      const seen = pages.flatMap((p) => p.jobs.map((j: { externalId: string }) => j.externalId));
      expect([...seen].sort()).toEqual([more[0], more[1], more[2], more[4]]);
      await prisma.externalJob.deleteMany({ where: mine });
      await prisma.externalJob.update({
        where: { id: seeded.id },
        data: { claimId: seeded.claimId },
      });
      await prisma.report.delete({ where: { id: report.id } });
    });

    it("counts the first report once when two different jobs arrive together", async () => {
      await prisma.activationEvent.deleteMany({ where: { userId: ids.user } });
      const jobIds = ["a", "b", "c", "d"].map((n) => `${S}-sm8-${n}`);
      await prisma.externalJob.createMany({
        data: jobIds.map((externalId) => ({
          integrationId: ids.integration,
          externalId,
          title: externalId,
          rawData: {},
        })),
      });
      const sent = await Promise.all(jobIds.map((id) => importJob(id)));
      expect(sent.map((r) => r.body.imported)).toEqual([1, 1, 1, 1]);
      expect(await prisma.activationEvent.count({ where: { userId: ids.user } })).toBe(1);
    });
  },
);
