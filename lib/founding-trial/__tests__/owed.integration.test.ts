/**
 * A last chance and the founder's email that were refused in the morning, through
 * the app's real scheduler and the real routes on Postgres. The scheduler never
 * repeats a daily job that has run, so this fails if anything relies on that.
 * Only the email provider and Date are replaced.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const sendTransactionalEmail = vi.hoisted(() => vi.fn());
vi.mock("@/lib/email/send-transactional", async (original) => ({
  ...(await original<typeof import("@/lib/email/send-transactional")>()),
  sendTransactionalEmail,
}));

import { GET as morning } from "@/app/api/cron/founding-trial/route";
import { GET as owed } from "@/app/api/cron/founding-trial-owed/route";
import { runSchedulerBackup } from "@/lib/cron/scheduler-backup";
import { prisma } from "@/lib/prisma";
import { mailKind } from "../delivery";

const DAY = 24 * 60 * 60 * 1000;
const SLOT = Date.parse("2096-05-09T22:00:00.000Z"); // Thursday 10 May, 8 am in Brisbane
const S = `ft-owed-${process.hrtime.bigint().toString(36)}`;
const JOBS: Record<string, (request: NextRequest) => Promise<Response>> = {
  "founding-trial": morning,
  "founding-trial-owed": owed,
};

describe.skipIf(!process.env.DATABASE_URL)("Founding Trial emails still owed", () => {
  let ownerId = "";
  let enrolmentId = "";
  const answers: Record<string, number> = {};

  /** One pass of the app's scheduler. Every other job is answered for it. */
  async function pass(minutesAfterSlot: number) {
    vi.setSystemTime(SLOT + minutesAfterSlot * 60_000);
    sendTransactionalEmail.mockClear();
    for (const path of Object.keys(answers)) delete answers[path];
    await runSchedulerBackup((async (input: URL, init: RequestInit) => {
      const path = new URL(input).pathname.replace("/api/cron/", "");
      if (!JOBS[path]) return Response.json({ status: "completed" });
      // Next.js answers a thrown handler with a 500.
      const response = await JOBS[path](new NextRequest(input, { headers: init.headers as never })).catch(() =>
        Response.json({}, { status: 500 }),
      );
      answers[path] = response.status;
      return response;
    }) as unknown as typeof fetch);
    return sendTransactionalEmail.mock.calls.map(([mail]) => mail.subject as string);
  }

  const clearJobs = () =>
    prisma.cronJobRun.deleteMany({ where: { startedAt: { gte: new Date(SLOT - DAY), lt: new Date(SLOT + 2 * DAY) } } });

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(SLOT - 60_000);
    vi.stubEnv("CRON_SECRET", "test-cron-secret");
    vi.stubEnv("NEXTAUTH_SECRET", "test-secret");
    // Nothing here may reach Linear.
    vi.stubEnv("LINEAR_API_KEY", "");
    vi.stubEnv("SIGNUP_ALERT_EMAIL", `${S}@founder.test`);
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    await clearJobs();
    const owner = await prisma.user.create({
      data: {
        email: `${S}@test.local`,
        subscriptionStatus: "TRIAL",
        trialEndsAt: new Date(SLOT + DAY + 60 * 60_000),
      },
    });
    ownerId = owner.id;
    const org = await prisma.organization.create({
      data: { name: S, ownerId, timezone: "Australia/Brisbane" },
    });
    const enrolment = await prisma.foundingTrialEnrolment.create({
      data: { organizationId: org.id, startedAt: new Date(SLOT - 5 * DAY) },
    });
    enrolmentId = enrolment.id;
  });

  afterAll(async () => {
    await clearJobs();
    await prisma.outboundEmailDelivery.deleteMany({
      where: { OR: [{ kind: mailKind(enrolmentId) }, { recipient: `${S}@founder.test` }] },
    });
    await prisma.organization.deleteMany({ where: { ownerId } });
    await prisma.user.deleteMany({ where: { id: ownerId } });
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("go out within the hour, once, though the morning's job is never run again", async () => {
    const business = "Last chance: your RestoreAssist trial ends tomorrow";
    const founder = `Ring ${S}: their trial is about to end`;
    const refused = { data: null, error: { name: "validation_error", message: "451" } };

    sendTransactionalEmail.mockResolvedValue(refused);
    expect(await pass(5)).toEqual([business, founder]);
    // The hourly job leaves the morning's hour to the morning's job.
    expect(answers).toEqual({ "founding-trial": 200, "founding-trial-owed": 200 });
    expect(await pass(20)).toEqual([]);
    expect(answers).toEqual({});

    // Still refused: tried again, and the job says it failed.
    expect(await pass(65)).toEqual([business, founder]);
    expect(answers).toEqual({ "founding-trial-owed": 500 });

    sendTransactionalEmail.mockResolvedValue({ data: { id: "m" }, error: null });
    expect(await pass(125)).toEqual([business]);
    expect(await pass(185)).toEqual([]);
    expect(answers).toEqual({ "founding-trial-owed": 200 });
  });

  it("answer only the scheduler", async () => {
    for (const [path, job] of Object.entries(JOBS)) {
      const call = (headers: HeadersInit) => job(new NextRequest(`https://app.test/api/cron/${path}`, { headers }));
      expect((await call({})).status).toBe(401);
      expect((await call({ authorization: "Bearer wrong" })).status).toBe(401);
    }
  });

  it("holds back everything when email is not set up, and says so", async () => {
    await prisma.outboundEmailDelivery.deleteMany({ where: { kind: mailKind(enrolmentId) } });
    sendTransactionalEmail.mockResolvedValue({ data: null, error: { name: "not_configured", message: "no key" } });
    const dry = await owed(
      new NextRequest("https://app.test/api/cron/founding-trial-owed?dryRun=1", {
        headers: { authorization: "Bearer test-cron-secret" },
      }),
    );
    expect(await dry.json()).toMatchObject({ status: "dry-run", byMessage: { end_1: 1 } });
    expect(await prisma.outboundEmailDelivery.count({ where: { kind: mailKind(enrolmentId) } })).toBe(0);
    expect(await pass(245)).toContain("Last chance: your RestoreAssist trial ends tomorrow");
    expect(answers).toEqual({ "founding-trial-owed": 500 });
  });
});
