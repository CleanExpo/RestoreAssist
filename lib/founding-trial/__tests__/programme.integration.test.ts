/**
 * The Founding Trial programme on a migrated Postgres: what is sent, what a
 * failed send may not cause, the founder's decisions, and the way to Linear.
 * Runs only when DATABASE_URL is set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { AddonSku, type Prisma } from "@prisma/client";
import type Stripe from "stripe";
import TrialFeedbackPage from "@/app/trial-feedback/page";
import { prisma } from "@/lib/prisma";
import { COMPLIMENTARY_PRICE_ID } from "@/lib/billing/founding-trial-grant";
import { applyRecurringAddonSubscription } from "@/lib/billing/fulfill-recurring-addon";
import { isSeatLockedFor } from "@/lib/billing/seat-lock-check";
import { stripeCustomerFor } from "@/lib/billing/stripe-customer";
import { oneSeatOrderAtATime } from "@/lib/billing/seat-order-hold";
import {
  TechnicianSeatLimitReached,
  assertTechnicianSeatAvailable,
  isTrialSeatLocked,
  seatWorkspaceFor,
  technicianSeatUsage,
} from "@/lib/billing/technician-seats";
import { EmailDeliveryNotAttempted, EmailDeliveryRejected, EmailDeliveryWithdrawn } from "@/lib/email-delivery-errors";
import { sendTrialReminders } from "@/lib/cron/trial-reminders";
import { getTrialStatus } from "@/lib/trial-handling";
import { cohort } from "../cohort";
import { mailKind, type OutgoingMail } from "../delivery";
import { applyFounderDecision, enrolWithGrant } from "../enrolment";
import { mayTurnOn, recordTrialFeedback, saveAppFeedback, setTrialEmails } from "../feedback";
import { addressMark, feedbackToken, readFeedbackToken } from "../feedback-link";
import { emailFounder } from "../founder-digest";
import { endNoticeKey, feedbackKey } from "../policy";
import { fileFeedbackById, fileOutstanding, noteTrial } from "../planning";
import { runFoundingTrialProgramme, saveIfStillSilent } from "../programme";
import { FOUNDING_TRIAL_DECISION_EVENT } from "@/lib/security-audit";
import { lockBusiness, lockUser, trialKey, trialRecords } from "../records";

/** The ordinary trial reminder, kept here instead of being sent. */
const ordinary = vi.hoisted(() => vi.fn());
// No seat subscription but the one a test sends. It needs no Stripe key.
const retrieve = vi.hoisted(() => vi.fn());
const createCustomer = vi.hoisted(() => vi.fn());
vi.mock("@/lib/stripe", () => ({ stripe: { customers: { create: createCustomer }, subscriptions: { retrieve, list: async () => ({ data: [] }) } } }));
vi.mock("@/lib/email", async (original) => ({
  ...(await original<typeof import("@/lib/email")>()),
  sendTrialExpiringEmail: ordinary,
}));

const HAS_DB = !!process.env.DATABASE_URL;
const S = `ft-${Date.now().toString(36)}`;
const DAY = 24 * 60 * 60 * 1000;
// A Wednesday, 8:11 am in Brisbane.
const NOW = new Date("2027-02-02T22:11:00Z");
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);
const made: string[] = [];

async function business(opts: { started?: number; endsIn?: number; enrol?: boolean } = {}) {
  const tag = `${S}-${made.length}`;
  const owner = await prisma.user.create({
    data: {
      email: `${tag}@test.local`,
      name: "Sam Smith",
      role: "ADMIN",
      subscriptionStatus: "TRIAL",
      trialEndsAt: new Date(NOW.getTime() + (opts.endsIn ?? 60) * DAY),
      creditsRemaining: 700,
    },
  });
  made.push(owner.id);
  const org = await prisma.organization.create({
    data: { name: `${tag}-org`, ownerId: owner.id, timezone: "Australia/Brisbane" },
  });
  await prisma.user.update({ where: { id: owner.id }, data: { organizationId: org.id } });
  const workspace = await prisma.workspace.create({
    data: { name: tag, slug: tag, ownerId: owner.id, status: "READY" },
  });
  await prisma.featureEntitlement.create({
    data: { workspaceId: workspace.id, sku: AddonSku.TECHNICIAN_SEATS, active: true, seats: 999, stripePriceId: COMPLIMENTARY_PRICE_ID },
  });
  const enrolment =
    opts.enrol === false
      ? null
      : await prisma.foundingTrialEnrolment.create({
          data: { organizationId: org.id, startedAt: ago(opts.started ?? 3) },
        });
  return { owner, org, workspace, enrolmentId: enrolment?.id ?? "" };
}

async function mailedEarlier(enrolmentId: string, key: string, at: Date) {
  await prisma.outboundEmailDelivery.create({
    data: {
      idempotencyKey: `ft:${enrolmentId}:${key}`,
      kind: mailKind(enrolmentId),
      recipient: "x@test.local",
      status: "SENT",
      payloadHash: "x",
    },
  });
  await prisma.$executeRaw`UPDATE "OutboundEmailDelivery" SET "updatedAt" = ${at} WHERE "idempotencyKey" = ${`ft:${enrolmentId}:${key}`}`;
}

/** Runs the day and returns what went to one business. */
async function run(to: string, now = NOW, reply?: () => { data: { id: string } }, owedSince?: Date) {
  const sent: OutgoingMail[] = [];
  const began = new Date();
  const result = await runFoundingTrialProgramme({
    db: prisma,
    now,
    owedSince,
    send: async (mail) => {
      if (mail.to === to) {
        sent.push(mail);
        if (reply) return reply();
      }
      return { data: { id: `m-${Math.random()}` } };
    },
  });
  // The ledger stamps the real time. Put what this run wrote on the day it pretends to be.
  await prisma.$executeRaw`UPDATE "OutboundEmailDelivery" SET "updatedAt" = ${now} WHERE "kind" LIKE 'founding-trial%' AND "updatedAt" BETWEEN ${began} AND ${new Date()}`;
  return { sent, result };
}

/** Both tries of this email went, and we cannot say whether either arrived. */
async function unconfirmed(enrolmentId: string, key: string, at: Date) {
  for (const k of [key, `${key}#2`]) {
    await mailedEarlier(enrolmentId, k, at);
    await prisma.$executeRaw`UPDATE "OutboundEmailDelivery" SET "status" = 'AMBIGUOUS' WHERE "idempotencyKey" = ${`ft:${enrolmentId}:${k}`}`;
  }
}
/** Platform staff, and how the business asked for its emails again. */
const STAFF = { staffUserId: "staff-1", askedBy: "phone" } as const;

/** What the founder would see now, closing before every reminder has gone. */
async function view(organizationId: string, early = true) {
  const row = (await cohort(prisma, NOW)).trials.find((t) => t.organizationId === organizationId)!;
  return { early, ended: row.state === "ended", seenEndsAt: row.endsAt, seenFeedbackAt: row.lastFeedbackAt, seenUpdatedAt: row.updatedAt, seenOwnerEmail: row.ownerEmail };
}

/** Feedback given on the app's own Feedback page. */
const inApp = (userId: string, organizationIds: string[], whatHappened: string, now = NOW, rating: number | null = null) =>
  saveAppFeedback(prisma, { userId, organizationIds, rating, whatDoing: null, whatHappened, page: null, now });

const rowOf = async (organizationId: string, now = NOW) =>
  (await cohort(prisma, now)).trials.find((t) => t.organizationId === organizationId)!;

/** What the latest email to a business carries. */
const linkOf = async (enrolmentId: string) => {
  const { startedAt, organization } = await prisma.foundingTrialEnrolment.findUniqueOrThrow({
    where: { id: enrolmentId },
    select: { startedAt: true, organization: { select: { owner: { select: { email: true } } } } },
  });
  return { enrolmentId, startedAt, sentTo: addressMark(organization.owner.email) };
};

/** Returns once another transaction is waiting for a lock this one holds. */
async function someoneWaits(tx: Prisma.TransactionClient) {
  for (const began = Date.now(); Date.now() - began < 4000; ) {
    const [{ waiting }] = await tx.$queryRaw<Array<{ waiting: number }>>`
      SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))`;
    if (waiting > 0) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("nobody waited for the lock");
}

const enrolmentOf = (id: string) => prisma.foundingTrialEnrolment.findUniqueOrThrow({ where: { id } });

describe.skipIf(!HAS_DB)("Founding Trial programme", () => {
  beforeAll(() => {
    vi.stubEnv("NEXTAUTH_SECRET", "test-secret");
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterAll(async () => {
    const enrolments = await prisma.foundingTrialEnrolment.findMany({
      where: { organization: { ownerId: { in: made } } },
      select: { id: true },
    });
    await prisma.outboundEmailDelivery.deleteMany({
      where: { OR: [{ kind: { in: enrolments.map((e) => mailKind(e.id)) } }, { recipient: "founder@test.local" }] },
    });
    for (const { id } of await prisma.organization.findMany({ where: { ownerId: { in: made } }, select: { id: true } })) {
      await prisma.securityEvent.deleteMany({ where: { eventType: FOUNDING_TRIAL_DECISION_EVENT, details: { contains: id } } });
    }
    await prisma.workspace.deleteMany({ where: { ownerId: { in: made } } });
    await prisma.organization.deleteMany({ where: { ownerId: { in: made } } });
    await prisma.user.deleteMany({ where: { id: { in: made } } });
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("sends the 15-day notice once, however often the day runs", async () => {
    const b = await business({ endsIn: 15 });
    expect((await run(b.owner.email)).sent.map((m) => m.subject)).toEqual([
      "Your RestoreAssist trial ends in 15 days",
    ]);
    expect((await run(b.owner.email)).sent).toEqual([]);
  });

  it("a dry run sends and writes nothing", async () => {
    const b = await business({ endsIn: 15 });
    const send = vi.fn();
    const result = await runFoundingTrialProgramme({ db: prisma, now: NOW, dryRun: true, send });
    expect(result.byMessage.end_15).toBeGreaterThanOrEqual(1);
    expect(send).not.toHaveBeenCalled();
    expect(await prisma.outboundEmailDelivery.count({ where: { kind: mailKind(b.enrolmentId) } })).toBe(0);
  });

  it("says nothing to a business that has subscribed", async () => {
    const b = await business({ endsIn: 5 });
    await prisma.user.update({ where: { id: b.owner.id }, data: { subscriptionId: "sub_x" } });
    expect((await run(b.owner.email)).sent).toEqual([]);
  });

  it("does not start the extra week on an email that was refused", async () => {
    const b = await business({ started: 28 });
    await mailedEarlier(b.enrolmentId, feedbackKey(ago(28), "reminder"), ago(14));
    const refused = await run(b.owner.email, NOW, () => {
      throw new EmailDeliveryRejected("550");
    });
    expect(refused.sent[0].subject).toBe("Do you want to keep your RestoreAssist trial?");
    expect((await enrolmentOf(b.enrolmentId)).finalWeekUntil).toBeNull();

    await run(b.owner.email);
    expect((await enrolmentOf(b.enrolmentId)).finalWeekUntil).toEqual(new Date(NOW.getTime() + 7 * DAY));
  });

  it("marks a silent business ready but leaves its trial running, until feedback clears it", async () => {
    const b = await business({ started: 36 });
    await mailedEarlier(b.enrolmentId, feedbackKey(ago(36), "reminder"), ago(22));
    await mailedEarlier(b.enrolmentId, feedbackKey(ago(36), "final_week"), ago(8));
    await prisma.foundingTrialEnrolment.update({ where: { id: b.enrolmentId }, data: { finalWeekUntil: ago(1) } });
    await run(b.owner.email);
    expect((await enrolmentOf(b.enrolmentId)).readyToCloseAt).toEqual(NOW);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: b.owner.id } })).subscriptionStatus).toBe("TRIAL");
    const row = (await cohort(prisma, NOW)).trials.find((t) => t.organizationId === b.org.id);
    expect(row?.state).toBe("decide");

    await recordTrialFeedback(prisma, { enrolmentId: b.enrolmentId, answer: "ok", text: "", now: NOW });
    expect(await enrolmentOf(b.enrolmentId)).toMatchObject({ readyToCloseAt: null, finalWeekUntil: null });
  });

  it("counts feedback any staff member gives in the app, but not an empty form", async () => {
    const b = await business({ started: 9 });
    const tech = await prisma.user.create({ data: { email: `${S}-tech@test.local`, organizationId: b.org.id } });
    made.push(tech.id);
    await inApp(tech.id, [b.org.id], "", ago(1));
    expect((await run(b.owner.email)).sent[0]?.subject).toBe("How did RestoreAssist go this week?");
    const c = await business({ started: 9 });
    await prisma.user.update({ where: { id: tech.id }, data: { organizationId: c.org.id } });
    await inApp(tech.id, [c.org.id], "", ago(1), 4);
    expect((await run(c.owner.email)).sent).toEqual([]);
  });

  it("closing ends free access and frees the add-ons to be bought; reopening puts it all back", async () => {
    const b = await business({ endsIn: 40 });
    expect(await applyFounderDecision(prisma, b.org.id, "close", NOW, await view(b.org.id))).toMatchObject({ ok: true });
    const owner = () => prisma.user.findUniqueOrThrow({ where: { id: b.owner.id } });
    const addon = () => prisma.featureEntitlement.findFirstOrThrow({ where: { workspaceId: b.workspace.id } });
    expect(await owner()).toMatchObject({ subscriptionStatus: "EXPIRED", trialEndsAt: NOW, creditsRemaining: 0 });
    expect(await addon()).toMatchObject({ active: false, stripePriceId: null });
    expect((await run(b.owner.email)).sent).toEqual([]);

    const later = new Date(NOW.getTime() + 2 * DAY);
    expect(await applyFounderDecision(prisma, b.org.id, "reopen", later, await view(b.org.id))).toMatchObject({ ok: true });
    expect(await owner()).toMatchObject({
      subscriptionStatus: "TRIAL",
      creditsRemaining: 700,
      trialEndsAt: new Date(NOW.getTime() + 42 * DAY),
    });
    expect(await addon()).toMatchObject({ active: true, stripePriceId: COMPLIMENTARY_PRICE_ID });
  });

  it.each([
    ["TRIAL", 3],
    ["EXPIRED", 3],
    // Closed at the very moment it ran out.
    ["TRIAL", 0],
  ] as const)("closes a trial that has run out (%s, %i days ago), so its free add-ons go off", async (status, daysAgo) => {
    const b = await business({ endsIn: -daysAgo });
    // Credits on an EXPIRED account came after the trial, so they are theirs.
    await prisma.user.update({ where: { id: b.owner.id }, data: { subscriptionStatus: status, creditsRemaining: 5 } });
    const seen = await view(b.org.id, false);
    expect(await rowOf(b.org.id)).toMatchObject({ state: "ended", canClose: true });
    // Nothing else can be done to it, and not from a page that showed it running.
    expect(await applyFounderDecision(prisma, b.org.id, "pause_feedback", NOW, seen)).toMatchObject({ ok: false });
    expect(await applyFounderDecision(prisma, b.org.id, "close", NOW, { ...seen, ended: false })).toMatchObject({ ok: false });
    const addon = () => prisma.featureEntitlement.findFirstOrThrow({ where: { workspaceId: b.workspace.id } });
    expect(await addon()).toMatchObject({ active: true });

    expect(await applyFounderDecision(prisma, b.org.id, "close", NOW, seen)).toMatchObject({ ok: true });
    expect(await addon()).toMatchObject({ active: false, stripePriceId: null });
    expect(await prisma.user.findUniqueOrThrow({ where: { id: b.owner.id } })).toMatchObject({
      subscriptionStatus: "EXPIRED",
      trialEndsAt: ago(daysAgo),
      creditsRemaining: status === "TRIAL" ? 0 : 5,
    });
    // There are no days left to give back.
    expect(await rowOf(b.org.id)).toMatchObject({ state: "closed", canClose: false, canReopen: false });
    expect(await applyFounderDecision(prisma, b.org.id, "reopen", NOW, await view(b.org.id))).toMatchObject({ ok: false });
    expect(await addon()).toMatchObject({ active: false });
  });

  it("does not close a running trial from a page that showed it as over", async () => {
    const b = await business();
    expect(
      await applyFounderDecision(prisma, b.org.id, "close", NOW, { ...(await view(b.org.id)), ended: true }),
    ).toMatchObject({ ok: false });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: b.owner.id } })).subscriptionStatus).toBe("TRIAL");
  });

  it.each([{ subscriptionStatus: "ACTIVE", subscriptionId: "sub_z" }, { subscriptionStatus: "CANCELED" }, { lifetimeAccess: true }] as const)(
    "does not close a business that took a plan before its trial ran out: %j",
    async (plan) => {
      const b = await business({ endsIn: -3 });
      await prisma.user.update({ where: { id: b.owner.id }, data: plan });
      expect(await rowOf(b.org.id)).toMatchObject({ canClose: false });
      expect(
        await applyFounderDecision(prisma, b.org.id, "close", NOW, { ...(await view(b.org.id)), ended: true }),
      ).toMatchObject({ ok: false });
      expect((await prisma.featureEntitlement.findFirstOrThrow({ where: { workspaceId: b.workspace.id } })).active).toBe(true);
    },
  );

  it("refuses to close a business that has started paying", async () => {
    const b = await business();
    await prisma.user.update({ where: { id: b.owner.id }, data: { subscriptionId: "sub_y", subscriptionStatus: "ACTIVE" } });
    expect(await applyFounderDecision(prisma, b.org.id, "close", NOW, await view(b.org.id))).toMatchObject({ ok: false });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: b.owner.id } })).subscriptionStatus).toBe("ACTIVE");
  });

  it("closes only what the founder was shown: not early unasked, and not over new feedback", async () => {
    const b = await business({ started: 40 });
    const status = async () =>
      (await prisma.user.findUniqueOrThrow({ where: { id: b.owner.id } })).subscriptionStatus;
    const close = async (seen: { early: boolean; seenFeedbackAt: string | null }) =>
      applyFounderDecision(prisma, b.org.id, "close", NOW, { ...(await view(b.org.id)), ...seen });
    expect(await applyFounderDecision(prisma, b.org.id, "close", NOW)).toMatchObject({ ok: false });
    expect(await close({ early: false, seenFeedbackAt: null })).toMatchObject({ ok: false });

    await prisma.foundingTrialEnrolment.update({ where: { id: b.enrolmentId }, data: { readyToCloseAt: ago(1) } });
    // Given inside the app, which leaves the mark until the next daily run.
    await inApp(b.owner.id, [b.org.id], "Going well", ago(0.1));
    expect(await close({ early: true, seenFeedbackAt: null })).toMatchObject({ ok: false });
    expect(await close({ early: false, seenFeedbackAt: ago(0.1).toISOString() })).toMatchObject({ ok: false });
    expect(await status()).toBe("TRIAL");
    const row = (await cohort(prisma, NOW)).trials.find((t) => t.organizationId === b.org.id);
    expect(row?.state).toBe("on_track");

    expect(await close({ early: true, seenFeedbackAt: row!.lastFeedbackAt })).toMatchObject({ ok: true });
    expect(await status()).toBe("EXPIRED");
  });

  it("closes a business that is past its extra week without a second warning", async () => {
    const b = await business({ started: 40 });
    await mailedEarlier(b.enrolmentId, feedbackKey(ago(40), "reminder"), ago(26));
    await prisma.foundingTrialEnrolment.update({ where: { id: b.enrolmentId }, data: { finalWeekUntil: ago(1), readyToCloseAt: ago(1) } });
    expect(
      await applyFounderDecision(prisma, b.org.id, "close", NOW, await view(b.org.id, false)),
    ).toMatchObject({ ok: true });
  });

  it("does not reopen over lifetime access given since", async () => {
    const b = await business();
    await applyFounderDecision(prisma, b.org.id, "close", NOW, await view(b.org.id));
    await prisma.user.update({ where: { id: b.owner.id }, data: { lifetimeAccess: true } });
    expect(await applyFounderDecision(prisma, b.org.id, "reopen", NOW, await view(b.org.id))).toMatchObject({ ok: false });
    expect(await prisma.user.findUniqueOrThrow({ where: { id: b.owner.id } })).toMatchObject({
      subscriptionStatus: "EXPIRED",
      lifetimeAccess: true,
    });
  });

  it("files the rest when Linear refuses one request", async () => {
    const b = await business();
    const at = (hours: number) => new Date(NOW.getTime() - hours * 60 * 60 * 1000);
    for (const [text, hours] of [["Refused by Linear", 3], ["Second request", 2], ["Third request", 1]] as const) {
      await inApp(b.owner.id, [b.org.id], text, at(hours));
    }
    await fileOutstanding(prisma, async ({ id, title }) => {
      if (title.includes("Refused by Linear")) throw new Error("Linear API 400");
      return { id, identifier: "RA-2", url: "https://linear.example/RA-2" };
    });
    const tickets = await prisma.feedbackPlanningTicket.findMany({
      where: { organizationId: b.org.id },
      select: { filedAt: true, feedback: { select: { whatHappened: true } } },
    });
    expect(tickets.filter((t) => t.filedAt).map((t) => t.feedback.whatHappened).sort()).toEqual([
      "Second request",
      "Third request",
    ]);
  });

  it("keeps a technician's feedback with the business it was given for", async () => {
    const [was, now] = [await business({ started: 9 }), await business({ started: 9 })];
    const tech = await prisma.user.create({ data: { email: `${S}-mover@test.local`, organizationId: was.org.id } });
    made.push(tech.id);
    await inApp(tech.id, [was.org.id], "Before the move", ago(1));
    await prisma.user.update({ where: { id: tech.id }, data: { organizationId: now.org.id } });
    expect((await run(now.owner.email)).sent).toHaveLength(1);
    expect(await prisma.outboundEmailDelivery.count({ where: { kind: mailKind(was.enrolmentId) } })).toBe(0);
    await fileOutstanding(prisma, async ({ id }) => ({ id, identifier: "RA-3", url: "https://linear.example/RA-3" }));
    expect(await prisma.feedbackPlanningTicket.count({ where: { organizationId: was.org.id } })).toBe(1);
    expect(await prisma.feedbackPlanningTicket.count({ where: { organizationId: now.org.id } })).toBe(0);
  });

  it("does not email a business that paid while the run was going", async () => {
    // Enrolments are handled in id order, so the first one's send can change the second.
    const pair = [await business({ endsIn: 15 }), await business({ endsIn: 15 })].sort((x, y) =>
      x.enrolmentId < y.enrolmentId ? -1 : 1,
    );
    const sentTo: string[] = [];
    await runFoundingTrialProgramme({
      db: prisma,
      now: NOW,
      send: async (mail) => {
        sentTo.push(mail.to);
        if (mail.to === pair[0].owner.email) {
          await prisma.user.update({ where: { id: pair[1].owner.id }, data: { subscriptionId: "sub_mid_run" } });
        }
        return { data: { id: "m" } };
      },
    });
    expect(sentTo).toContain(pair[0].owner.email);
    expect(sentTo).not.toContain(pair[1].owner.email);
  });

  it("still reaches a decision when a run died before saving the extra week", async () => {
    const b = await business({ started: 40 });
    await mailedEarlier(b.enrolmentId, feedbackKey(ago(40), "reminder"), ago(26));
    await mailedEarlier(b.enrolmentId, feedbackKey(ago(40), "final_week"), ago(8));
    await run(b.owner.email);
    expect((await enrolmentOf(b.enrolmentId)).readyToCloseAt).toEqual(NOW);
  });

  it("says when email is not set up at all", async () => {
    const b = await business({ endsIn: 15 });
    const { result } = await run(b.owner.email, NOW, () => {
      throw new EmailDeliveryNotAttempted("not configured");
    });
    expect(result.mailUnavailable).toBe(true);
  });

  it("reopening keeps credits given back since, and gives add-ons to nobody new", async () => {
    const b = await business();
    await applyFounderDecision(prisma, b.org.id, "close", NOW, await view(b.org.id));
    await prisma.user.update({ where: { id: b.owner.id }, data: { creditsRemaining: { increment: 1 } } });
    const buyer = await prisma.user.create({ data: { email: `${S}-buyer@test.local` } });
    made.push(buyer.id);
    await prisma.workspace.update({ where: { id: b.workspace.id }, data: { ownerId: buyer.id } });
    expect(await applyFounderDecision(prisma, b.org.id, "reopen", NOW, await view(b.org.id))).toMatchObject({ ok: true });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: b.owner.id } })).creditsRemaining).toBe(701);
    expect((await prisma.featureEntitlement.findFirstOrThrow({ where: { workspaceId: b.workspace.id } })).active).toBe(false);
  });

  it("files what a business says after its trial was closed", async () => {
    const b = await business();
    await applyFounderDecision(prisma, b.org.id, "close", NOW, await view(b.org.id));
    const said = await recordTrialFeedback(prisma, { enrolmentId: b.enrolmentId, answer: "bad", text: "Too dear", now: NOW });
    if (!said.ok) throw new Error(said.reason);
    await fileFeedbackById(prisma, said.feedbackId, async ({ id }) => ({ id, identifier: "RA-4", url: "https://linear.example/RA-4" }));
    expect(await prisma.feedbackPlanningTicket.count({ where: { feedbackId: said.feedbackId, filedAt: { not: null } } })).toBe(1);
  });

  it("leaves an earlier grant alone until the founder starts it", async () => {
    const b = await business({ endsIn: 15, enrol: false });
    expect((await run(b.owner.email)).sent).toEqual([]);
    expect((await cohort(prisma, NOW)).notStarted.map((n) => n.organizationId)).toContain(b.org.id);
    expect(await applyFounderDecision(prisma, b.org.id, "start", NOW)).toMatchObject({ ok: true });
    expect((await run(b.owner.email)).sent).toHaveLength(1);
  });

  it("counts a business that pays for every add-on, known only by its grant", async () => {
    const b = await business({ endsIn: 15, enrol: false });
    await prisma.featureEntitlement.deleteMany({ where: { workspaceId: b.workspace.id } });
    const listed = async () => (await cohort(prisma, NOW)).notStarted.map((n) => n.organizationId);
    expect(await listed()).not.toContain(b.org.id);
    expect(await applyFounderDecision(prisma, b.org.id, "start", NOW)).toMatchObject({ ok: false });
    await prisma.subscriptionEvent.create({
      data: { userId: b.owner.id, eventType: "FOUNDING_TRIAL_GRANTED" },
    });
    expect(await listed()).toContain(b.org.id);
    expect(await applyFounderDecision(prisma, b.org.id, "start", NOW)).toMatchObject({ ok: true });
  });

  it("enrols with a grant, keeps its history on a repeat, and starts afresh after a close", async () => {
    const b = await business({ enrol: false });
    const where = { organizationId: b.org.id };
    const grant = (outcome: "extended" | "kept_longer" | "skipped_paying", at: Date) =>
      prisma.$transaction((tx) => enrolWithGrant(tx, b.org.id, { outcome }, at));
    await grant("skipped_paying", ago(20));
    expect(await prisma.foundingTrialEnrolment.count({ where })).toBe(0);
    await grant("extended", ago(20));
    await grant("kept_longer", NOW);
    expect(await prisma.foundingTrialEnrolment.findUniqueOrThrow({ where })).toMatchObject({ startedAt: ago(20) });
    await prisma.foundingTrialEnrolment.update({ where, data: { closedAt: ago(1), feedbackPausedAt: ago(2) } });
    await grant("kept_longer", NOW);
    expect(await prisma.foundingTrialEnrolment.findUniqueOrThrow({ where })).toMatchObject({
      startedAt: NOW,
      closedAt: null,
      feedbackPausedAt: null,
    });
  });

  it("files a request once, and catches up one Linear refused", async () => {
    const b = await business();
    const recorded = await recordTrialFeedback(prisma, { enrolmentId: b.enrolmentId, answer: "bad", text: "Photos are slow", now: NOW });
    if (!recorded.ok) throw new Error(recorded.reason);
    const again = await recordTrialFeedback(prisma, { enrolmentId: b.enrolmentId, answer: "bad", text: "Photos are slow", now: NOW });
    expect(again).toMatchObject({ repeat: true, feedbackId: recorded.feedbackId });

    await fileFeedbackById(prisma, recorded.feedbackId, async () => {
      throw new Error("Linear API 503");
    });
    const ticket = () => prisma.feedbackPlanningTicket.findUniqueOrThrow({ where: { feedbackId: recorded.feedbackId } });
    expect(await ticket()).toMatchObject({ filedAt: null, attempts: 1, lastError: "Linear API 503" });

    const file = vi.fn(async ({ id }: { id: string }) => ({ id, identifier: "RA-1", url: "https://linear.example/RA-1" }));
    await fileOutstanding(prisma, file);
    await fileOutstanding(prisma, file);
    expect(await ticket()).toMatchObject({ linearIdentifier: "RA-1", lastError: null });
    expect(file.mock.calls.filter(([i]) => (i as unknown as { title: string }).title.includes("Photos are slow"))).toHaveLength(1);
  });

  it("stops every email when the business says so, and starts afresh when it says so", async () => {
    const b = await business({ started: 40, endsIn: 15 });
    await prisma.foundingTrialEnrolment.update({ where: { id: b.enrolmentId }, data: { finalWeekUntil: ago(2), readyToCloseAt: ago(1) } });
    await setTrialEmails(prisma, await linkOf(b.enrolmentId), false, NOW);
    expect((await run(b.owner.email)).sent).toEqual([]);
    expect(await enrolmentOf(b.enrolmentId)).toMatchObject({ emailsStoppedAt: NOW, readyToCloseAt: null });
    expect((await cohort(prisma, NOW)).trials.find((t) => t.organizationId === b.org.id)?.state).toBe("emails_off");
    // A new grant does not undo what they asked for.
    await prisma.$transaction((tx) => enrolWithGrant(tx, b.org.id, { outcome: "extended" }, NOW));
    expect((await run(b.owner.email)).sent).toEqual([]);

    await setTrialEmails(prisma, await linkOf(b.enrolmentId), true, NOW);
    expect(await enrolmentOf(b.enrolmentId)).toMatchObject({ emailsStoppedAt: null, silenceResetAt: NOW });
    expect((await run(b.owner.email)).sent).toHaveLength(1);
  });

  it("lets staff give the extra week when we cannot say its email arrived", async () => {
    const b = await business({ started: 40 });
    const key = feedbackKey(ago(40), "final_week");
    await mailedEarlier(b.enrolmentId, feedbackKey(ago(40), "reminder"), ago(20));
    await unconfirmed(b.enrolmentId, key, ago(5));
    await run(b.owner.email);
    expect(await enrolmentOf(b.enrolmentId)).toMatchObject({ finalWeekUntil: null, readyToCloseAt: null });
    expect((await cohort(prisma, NOW)).trials.find((t) => t.organizationId === b.org.id)).toMatchObject({
      state: "email_problem",
      mayGiveExtraWeek: true,
    });
    expect(await applyFounderDecision(prisma, b.org.id, "extra_week", NOW, await view(b.org.id))).toMatchObject({ ok: true });
    const later = new Date(NOW.getTime() + 8 * DAY);
    await run(b.owner.email, later);
    expect((await enrolmentOf(b.enrolmentId)).readyToCloseAt).toEqual(later);
    const fresh = await business();
    expect(await applyFounderDecision(prisma, fresh.org.id, "extra_week", NOW, await view(fresh.org.id))).toMatchObject({ ok: false });
  });

  it("files a request however old it is, behind however many others", async () => {
    const b = await business({ started: 60 });
    for (let i = 0; i < 3; i++) await inApp(b.owner.id, [b.org.id], "", ago(50), 4);
    const asked = await inApp(b.owner.id, [b.org.id], "Add a map", ago(45));
    expect(await prisma.feedbackPlanningTicket.count({ where: { organizationId: b.org.id, toFile: true } })).toBe(1);
    await prisma.feedbackPlanningTicket.update({ where: { feedbackId: asked.id }, data: { attempts: 50 } });
    await fileOutstanding(prisma, async ({ id }) => ({ id, identifier: "RA-5", url: "https://linear.example/RA-5" }));
    expect(await prisma.feedbackPlanningTicket.findUniqueOrThrow({ where: { feedbackId: asked.id } })).toMatchObject({
      linearIdentifier: "RA-5",
    });
  });

  it("owes planning only what was said about the trial, not before it or long after", async () => {
    const b = await business({ started: 80 });
    await prisma.user.update({ where: { id: b.owner.id }, data: { subscriptionStatus: "ACTIVE", trialEndsAt: ago(40) } });
    await inApp(b.owner.id, [b.org.id], "Before", ago(81));
    const during = await inApp(b.owner.id, [b.org.id], "During", ago(50));
    await inApp(b.owner.id, [b.org.id], "Long after", ago(5));
    const owed = await prisma.feedbackPlanningTicket.findMany({ where: { organizationId: b.org.id, toFile: true }, select: { feedbackId: true } });
    expect(owed.map((t) => t.feedbackId)).toEqual([during.id]);
  });

  it("stops owing planning a month after a trial moved to another business", async () => {
    const b = await business({ started: 80 });
    await prisma.foundingTrialEnrolment.update({ where: { id: b.enrolmentId }, data: { closedAt: ago(50) } });
    await inApp(b.owner.id, [b.org.id], "Why we moved", ago(40));
    await inApp(b.owner.id, [b.org.id], "Fifty days on", NOW);
    expect(await prisma.feedbackPlanningTicket.count({ where: { organizationId: b.org.id, toFile: true } })).toBe(1);
  });

  it("still files a request when a new trial starts before it was filed", async () => {
    const b = await business({ started: 80 });
    const asked = await inApp(b.owner.id, [b.org.id], "From the first trial", ago(10));
    await prisma.$transaction((tx) => enrolWithGrant(tx, b.org.id, { outcome: "extended" }, ago(1)));
    expect(
      await fileFeedbackById(prisma, asked.id, async ({ id }) => ({ id, identifier: "RA-7", url: "https://linear.example/RA-7" })),
    ).toBe(true);
  });

  it("does not take a row of spaces for an answer", async () => {
    const b = await business({ started: 9 });
    const { id } = await inApp(b.owner.id, [b.org.id], " \u00a0\u3000\ufeff ", ago(1));
    expect(await prisma.feedback.findUniqueOrThrow({ where: { id } })).toMatchObject({ whatHappened: null });
    // However it got there.
    await prisma.feedback.create({ data: { userId: b.owner.id, organizationId: b.org.id, whatHappened: "  ", createdAt: ago(1) } });
    expect((await rowOf(b.org.id)).lastFeedbackAt).toBeNull();
    expect((await run(b.owner.email)).sent).toHaveLength(1);
  });

  it("hears someone with two businesses, without telling either business", async () => {
    const b = await business({ started: 40 });
    const second = await prisma.organization.create({ data: { name: `${S}-two`, ownerId: b.owner.id } });
    const { id } = await inApp(b.owner.id, [b.org.id, second.id], "Photos are slow", ago(1));
    expect(await prisma.feedback.findUniqueOrThrow({ where: { id } })).toMatchObject({ organizationId: null });
    expect((await run(b.owner.email)).sent).toEqual([]);
    expect(await rowOf(b.org.id)).toMatchObject({
      state: "on_track",
      lastFeedbackAt: ago(1).toISOString(),
      feedback: [{ id, unnamed: true }],
    });
    let filed = "";
    await fileFeedbackById(prisma, id, async (issue) => {
      filed = issue.description;
      return { id: issue.id, identifier: "RA-8", url: "https://linear.example/RA-8" };
    });
    expect(filed).toContain("another of their businesses");
  });

  it("does not send again what another run is still sending", async () => {
    const b = await business({ endsIn: 1 });
    let release = () => {};
    const sending = new Promise<void>((resolve) => (release = resolve));
    let reached = () => {};
    const started = new Promise<void>((resolve) => (reached = resolve));
    const sent: string[] = [];
    const send = async (mail: OutgoingMail) => {
      if (mail.to === b.owner.email) {
        sent.push(mail.subject);
        reached();
        await sending;
      }
      return { data: { id: "m" } };
    };
    const first = runFoundingTrialProgramme({ db: prisma, now: NOW, send });
    await started;
    await runFoundingTrialProgramme({ db: prisma, now: NOW, send });
    release();
    await first;
    expect(sent).toHaveLength(1);
  });

  it("keeps one answer when two identical ones arrive at the same moment", async () => {
    const b = await business();
    const say = () => recordTrialFeedback(prisma, { enrolmentId: b.enrolmentId, answer: "bad", text: "Twice", now: NOW });
    const both = await Promise.all([say(), say(), say()]);
    expect(await prisma.feedback.count({ where: { organizationId: b.org.id } })).toBe(1);
    expect(both.filter((r) => r.ok && !r.repeat)).toHaveLength(1);
  });

  it("does not close over feedback that is being saved at that moment", async () => {
    const b = await business();
    const seen = await view(b.org.id);
    let closing: ReturnType<typeof applyFounderDecision> | undefined;
    await prisma.$transaction(async (tx) => {
      await lockBusiness(tx, b.org.id);
      closing = applyFounderDecision(prisma, b.org.id, "close", NOW, seen);
      await someoneWaits(tx);
      const said = { userId: b.owner.id, organizationId: b.org.id, whatHappened: "Wait", createdAt: ago(0.01) };
      await noteTrial(tx, await tx.feedback.create({ data: said }), [b.org.id]);
    });
    expect(await closing).toMatchObject({ ok: false });
  });

  it("does not start or end the extra week over feedback given since the list was read", async () => {
    const b = await business({ started: 36 });
    const [record] = await trialRecords(prisma, { openOnly: true, organizationId: b.org.id, take: 1 });
    await recordTrialFeedback(prisma, { enrolmentId: b.enrolmentId, answer: "ok", text: "", now: ago(0.01) });
    expect(await saveIfStillSilent(prisma, record, { readyToCloseAt: NOW })).toBe(false);
    expect((await enrolmentOf(b.enrolmentId)).readyToCloseAt).toBeNull();
  });

  it("does not close a new trial from a page that showed the old one", async () => {
    const b = await business({ started: 80 });
    const old = await view(b.org.id);
    await prisma.$transaction((tx) => enrolWithGrant(tx, b.org.id, { outcome: "extended" }, ago(1)));
    expect(await applyFounderDecision(prisma, b.org.id, "close", NOW, old)).toMatchObject({ ok: false });
    // Nor from one left open while it was closed and opened again.
    const left = await view(b.org.id);
    expect(await applyFounderDecision(prisma, b.org.id, "close", NOW, left)).toMatchObject({ ok: true });
    expect(await applyFounderDecision(prisma, b.org.id, "reopen", NOW, await view(b.org.id))).toMatchObject({ ok: true });
    expect(await applyFounderDecision(prisma, b.org.id, "close", NOW, left)).toMatchObject({ ok: false });
    expect(await applyFounderDecision(prisma, b.org.id, "close", NOW, await view(b.org.id))).toMatchObject({ ok: true });
  });

  it("runs one owner's trial for one of their businesses at a time", async () => {
    const b = await business({ endsIn: 15 });
    const second = await prisma.organization.create({ data: { name: `${S}-second`, ownerId: b.owner.id } });
    expect(await applyFounderDecision(prisma, second.id, "start", NOW)).toMatchObject({ ok: false });
    expect((await cohort(prisma, NOW)).notStarted.map((n) => n.organizationId)).not.toContain(second.id);

    await prisma.$transaction((tx) => enrolWithGrant(tx, second.id, { outcome: "kept_longer" }, NOW));
    expect((await enrolmentOf(b.enrolmentId)).closedAt).toEqual(NOW);
    expect((await run(b.owner.email)).sent).toHaveLength(1);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: b.owner.id } })).subscriptionStatus).toBe("TRIAL");
  });

  it("does not reopen a trial once the owner has had another, and offers no button for it", async () => {
    const b = await business({ started: 10 });
    await applyFounderDecision(prisma, b.org.id, "close", ago(5), await view(b.org.id));
    expect((await rowOf(b.org.id)).canReopen).toBe(true);
    const second = await prisma.organization.create({ data: { name: `${S}-later`, ownerId: b.owner.id } });
    await prisma.user.update({ where: { id: b.owner.id }, data: { subscriptionStatus: "TRIAL", trialEndsAt: ago(1) } });
    await prisma.$transaction((tx) => enrolWithGrant(tx, second.id, { outcome: "extended" }, ago(4)));
    // That one has run out.
    await prisma.user.update({ where: { id: b.owner.id }, data: { subscriptionStatus: "EXPIRED" } });
    expect((await rowOf(b.org.id)).canReopen).toBe(false);
    expect(await applyFounderDecision(prisma, b.org.id, "reopen", NOW, await view(b.org.id))).toMatchObject({ ok: false });
    // The one that moved was never closed by staff, so it has no button either.
    const moved = await business();
    await prisma.foundingTrialEnrolment.update({ where: { id: moved.enrolmentId }, data: { closedAt: NOW } });
    expect((await rowOf(moved.org.id)).canReopen).toBe(false);
  });

  it("never ends a trial that is moving to another business at that moment", async () => {
    const b = await business();
    const second = await prisma.organization.create({ data: { name: `${S}-moving`, ownerId: b.owner.id } });
    const seen = await view(b.org.id);
    let closing: ReturnType<typeof applyFounderDecision> | undefined;
    await prisma.$transaction(async (tx) => {
      // As the grant does: the owner is locked first.
      await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${b.owner.id} FOR UPDATE`;
      closing = applyFounderDecision(prisma, b.org.id, "close", NOW, seen);
      await new Promise((done) => setTimeout(done, 300));
      await enrolWithGrant(tx, second.id, { outcome: "kept_longer" }, NOW);
    });
    expect(await closing).toMatchObject({ ok: false });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: b.owner.id } })).subscriptionStatus).toBe("TRIAL");
  });

  it("does not send to a business that turned the emails off after the run looked", async () => {
    const pair = [await business({ endsIn: 15 }), await business({ endsIn: 15 })];
    // The last write before the email is handed over.
    const ledger = prisma.outboundEmailDelivery;
    const create = ledger.create.bind(ledger);
    const spy = vi.spyOn(ledger, "create").mockImplementation((async (args: Parameters<typeof create>[0]) => {
      const row = await create(args);
      if (args.data.kind === mailKind(pair[1].enrolmentId)) await setTrialEmails(prisma, await linkOf(pair[1].enrolmentId), false, NOW);
      return row;
    }) as never);
    const sentTo: string[] = [];
    const result = await runFoundingTrialProgramme({
      db: prisma,
      now: NOW,
      send: async (mail) => {
        sentTo.push(mail.to);
        return { data: { id: "m" } };
      },
    });
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
    expect(sentTo).toContain(pair[0].owner.email);
    expect(sentTo).not.toContain(pair[1].owner.email);
    expect(result.mailUnavailable).toBe(false);
  });

  it("keeps the emails off when the trial moves to another of their businesses", async () => {
    const b = await business({ endsIn: 15 });
    await setTrialEmails(prisma, await linkOf(b.enrolmentId), false, NOW);
    const second = await prisma.organization.create({ data: { name: `${S}-quiet`, ownerId: b.owner.id } });
    await prisma.$transaction((tx) => enrolWithGrant(tx, second.id, { outcome: "kept_longer" }, NOW));
    expect((await run(b.owner.email)).sent).toEqual([]);
    // Staff turn them on when asked. An old email from the first business cannot,
    // but it still turns them off.
    const old = await linkOf(b.enrolmentId);
    expect(await setTrialEmails(prisma, old, true, NOW)).toBe(false);
    expect((await run(b.owner.email)).sent).toEqual([]);
    expect(await applyFounderDecision(prisma, second.id, "emails_on", NOW, await view(second.id), STAFF)).toMatchObject({ ok: true });
    expect((await run(b.owner.email)).sent).toHaveLength(1);
    expect(await setTrialEmails(prisma, old, false, NOW)).toBe(true);
    expect(await prisma.foundingTrialEnrolment.findUniqueOrThrow({ where: { organizationId: second.id } })).toMatchObject({
      emailsStoppedAt: NOW,
    });
  });

  it("takes no feedback for a new trial from an old trial's email", async () => {
    const b = await business({ started: 80 });
    const old = readFeedbackToken(feedbackToken({ enrolmentId: b.enrolmentId, startedAt: ago(80), sentTo: addressMark(b.owner.email) }))!;
    await prisma.$transaction((tx) => enrolWithGrant(tx, b.org.id, { outcome: "extended" }, ago(1)));
    expect(await recordTrialFeedback(prisma, { ...old, answer: "ok", text: "", now: NOW })).toEqual({
      ok: false,
      reason: "earlier_trial",
    });
  });

  it("goes no further on a reminder we cannot say arrived", async () => {
    const b = await business({ started: 40 });
    const key = feedbackKey(ago(40), "reminder");
    await unconfirmed(b.enrolmentId, key, ago(20));
    expect((await run(b.owner.email)).sent.map((m) => m.subject)).not.toContain("Do you want to keep your RestoreAssist trial?");
    expect(await rowOf(b.org.id)).toMatchObject({ state: "email_problem", mayGiveExtraWeek: true });
    expect(await applyFounderDecision(prisma, b.org.id, "extra_week", NOW, await view(b.org.id))).toMatchObject({ ok: true });
    expect(await rowOf(b.org.id)).toMatchObject({ state: "extra_week", emailsSent: 0 });
  });

  it("asks the founder to decide when silence comes too late for an extra week", async () => {
    const b = await business({ started: 73, endsIn: 17 });
    await inApp(b.owner.id, [b.org.id], "", ago(28), 4);
    await mailedEarlier(b.enrolmentId, feedbackKey(ago(28), "reminder"), ago(14));
    const { sent } = await run(b.owner.email);
    expect(sent).toEqual([]);
    expect((await enrolmentOf(b.enrolmentId)).readyToCloseAt).toEqual(NOW);
    const row = await rowOf(b.org.id);
    expect(row.state).toBe("decide");
    expect(row.stateText).toContain("You can still give the extra week");
    expect(row.mayGiveExtraWeek).toBe(true);
    const late = await rowOf(b.org.id, new Date(NOW.getTime() + 10 * DAY));
    expect(late.stateText).toContain("no time left for an extra week");
    expect(late.mayGiveExtraWeek).toBe(false);
    // It stays marked, and only their own answer clears it.
    const tomorrow = new Date(NOW.getTime() + DAY);
    await run(b.owner.email, tomorrow);
    expect((await enrolmentOf(b.enrolmentId)).readyToCloseAt).toEqual(NOW);
    await inApp(b.owner.id, [b.org.id], "Sorry, flat out", tomorrow);
    await run(b.owner.email, new Date(tomorrow.getTime() + DAY));
    expect((await enrolmentOf(b.enrolmentId)).readyToCloseAt).toBeNull();
  });

  it("does not let an earlier trial's email undo a later choice to stop", async () => {
    const b = await business({ started: 80, endsIn: 15 });
    const old = await linkOf(b.enrolmentId);
    await prisma.$transaction((tx) => enrolWithGrant(tx, b.org.id, { outcome: "extended" }, ago(1)));
    expect(await mayTurnOn(prisma, old)).toBe(false);
    expect(await setTrialEmails(prisma, await linkOf(b.enrolmentId), false, NOW)).toBe(true);
    expect(await setTrialEmails(prisma, old, true, NOW)).toBe(false);
    expect((await enrolmentOf(b.enrolmentId)).emailsStoppedAt).toEqual(NOW);
    expect(await setTrialEmails(prisma, await linkOf(b.enrolmentId), true, NOW)).toBe(true);
    // Held back by us, so not shown as refused by them.
    await prisma.outboundEmailDelivery.create({
      data: {
        idempotencyKey: `ft:${b.enrolmentId}:x`, kind: mailKind(b.enrolmentId), recipient: "x@test.local", status: "FAILED",
        payloadHash: "x", lastError: new EmailDeliveryWithdrawn("they stopped").message,
      },
    });
    expect((await rowOf(b.org.id)).state).toBe("on_track");
  });

  it("keeps a choice to stop that is made while the trial moves", async () => {
    const b = await business({ endsIn: 15 });
    const second = await prisma.organization.create({ data: { name: `${S}-midmove`, ownerId: b.owner.id } });
    const link = await linkOf(b.enrolmentId);
    let stopping: ReturnType<typeof setTrialEmails> | undefined;
    await prisma.$transaction(async (tx) => {
      // As the grant does.
      await lockBusiness(tx, second.id);
      await lockUser(tx, b.owner.id);
      await enrolWithGrant(tx, second.id, { outcome: "kept_longer" }, NOW);
      stopping = setTrialEmails(prisma, link, false, NOW);
      await new Promise((done) => setTimeout(done, 300));
    });
    expect(await stopping).toBe(true);
    expect((await run(b.owner.email)).sent).toEqual([]);
  });

  it("keeps feedback with its trial when its author, who owns a business too, changes jobs", async () => {
    const [was, next] = [await business({ started: 9 }), await business({ started: 9 })];
    const tech = await prisma.user.create({ data: { email: `${S}-both@test.local`, organizationId: was.org.id } });
    made.push(tech.id);
    const own = await prisma.organization.create({ data: { name: `${S}-own`, ownerId: tech.id } });
    await inApp(tech.id, [was.org.id, own.id], "Photos are slow", ago(1));
    await prisma.user.update({ where: { id: tech.id }, data: { organizationId: next.org.id } });
    expect((await rowOf(was.org.id)).lastFeedbackAt).toBe(ago(1).toISOString());
    expect((await rowOf(next.org.id)).lastFeedbackAt).toBeNull();
  });

  it("does not count a reply to the old trial for one granted at that moment", async () => {
    const b = await business({ started: 80 });
    const old = await linkOf(b.enrolmentId);
    let saying: ReturnType<typeof recordTrialFeedback> | undefined;
    await prisma.$transaction(async (tx) => {
      await lockBusiness(tx, b.org.id);
      saying = recordTrialFeedback(prisma, { ...old, answer: "ok", text: "", now: NOW });
      await new Promise((done) => setTimeout(done, 300));
      await enrolWithGrant(tx, b.org.id, { outcome: "extended" }, ago(1));
    });
    expect(await saying).toEqual({ ok: false, reason: "earlier_trial" });
    expect((await rowOf(b.org.id)).lastFeedbackAt).toBeNull();
  });

  it("does not send to a business that paid after the run looked", async () => {
    const b = await business({ endsIn: 15 });
    const ledger = prisma.outboundEmailDelivery;
    const create = ledger.create.bind(ledger);
    const spy = vi.spyOn(ledger, "create").mockImplementation((async (args: Parameters<typeof create>[0]) => {
      const row = await create(args);
      if (args.data.kind === mailKind(b.enrolmentId)) {
        await prisma.user.update({ where: { id: b.owner.id }, data: { subscriptionId: "sub_just_now" } });
      }
      return row;
    }) as never);
    const { sent } = await run(b.owner.email);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
    expect(sent).toEqual([]);
  });

  it("tries a last chance that did not go again every hour, and nothing else", async () => {
    const hourly = (to: string, hours: number, reply?: () => { data: { id: string } }) =>
      run(to, new Date(NOW.getTime() + hours * 60 * 60 * 1000), reply, NOW);
    const refuse = () => {
      throw new EmailDeliveryRejected("550");
    };
    const b = await business({ endsIn: 1 });
    expect((await run(b.owner.email, NOW, refuse)).sent).toHaveLength(1);
    expect((await hourly(b.owner.email, 1, refuse)).sent).toHaveLength(1);
    expect((await hourly(b.owner.email, 2)).sent.map((m) => m.subject)).toEqual([
      "Last chance: your RestoreAssist trial ends tomorrow",
    ]);
    expect((await hourly(b.owner.email, 3)).sent).toEqual([]);

    // The first try timed out and the second was refused: still owed, never given up on.
    const c = await business({ endsIn: 1 });
    const timeout = () => {
      throw new Error("socket timeout");
    };
    expect((await run(c.owner.email, NOW, timeout)).sent).toHaveLength(1);
    expect((await rowOf(c.org.id)).lastChanceInDoubt).toBe(false);
    expect((await hourly(c.owner.email, 1, refuse)).sent).toHaveLength(1);
    expect((await rowOf(c.org.id)).lastChanceInDoubt).toBe(true);
    expect((await hourly(c.owner.email, 2)).sent).toHaveLength(1);
    expect((await rowOf(c.org.id)).lastChanceInDoubt).toBe(false);

    // A notice with a tomorrow waits for it, and one due tomorrow is not sent at midnight.
    const d = await business({ endsIn: 15 });
    const e = await business({ endsIn: 2 });
    expect((await hourly(d.owner.email, 1)).sent).toEqual([]);
    expect((await hourly(e.owner.email, 18)).sent).toEqual([]);
  });

  it("tells the founder a trial is ending in silence, but does not call it due to be closed", async () => {
    // Last heard from on day 66 of 90, reminded on day 80.
    const b = await business({ started: 87, endsIn: 3 });
    await inApp(b.owner.id, [b.org.id], "", ago(21), 4);
    await mailedEarlier(b.enrolmentId, feedbackKey(ago(21), "reminder"), ago(7));
    await run(b.owner.email);
    expect(await rowOf(b.org.id)).toMatchObject({ state: "ending", founderOwed: true });
    const early = await applyFounderDecision(prisma, b.org.id, "close", NOW, await view(b.org.id, false));
    expect(early).toMatchObject({ ok: false, reason: expect.stringContaining("not had every reminder") });
    expect(await applyFounderDecision(prisma, b.org.id, "close", NOW, await view(b.org.id, true))).toMatchObject({ ok: true });
  });

  it("does not let an old page undo what the business has asked for since", async () => {
    const b = await business();
    const link = await linkOf(b.enrolmentId);
    await setTrialEmails(prisma, link, false, ago(3));
    const old = await view(b.org.id);
    await setTrialEmails(prisma, link, true, ago(2));
    await setTrialEmails(prisma, link, false, ago(1));
    for (const decision of ["emails_on", "pause_feedback", "resume_feedback", "extra_week", "close"] as const) {
      expect(await applyFounderDecision(prisma, b.org.id, decision, NOW, old)).toMatchObject({ ok: false });
      expect(await applyFounderDecision(prisma, b.org.id, decision, NOW)).toMatchObject({ ok: false });
    }
    expect((await enrolmentOf(b.enrolmentId)).emailsStoppedAt).toEqual(ago(1));
    expect(await applyFounderDecision(prisma, b.org.id, "emails_on", NOW, await view(b.org.id), STAFF)).toMatchObject({ ok: true });
  });

  it("hears the same short answer again in a new trial, but once for a double tap", async () => {
    const b = await business({ started: 80 });
    const say = async (now: Date, enrolment = b.enrolmentId) =>
      recordTrialFeedback(prisma, { ...(await linkOf(enrolment)), answer: "ok", text: "", now });
    const minutes = (n: number) => new Date(NOW.getTime() + n * 60_000);
    expect(await say(minutes(0))).toMatchObject({ ok: true, repeat: false });
    expect(await say(minutes(1))).toMatchObject({ ok: true, repeat: true });
    // Dated a little before the answer above: its request began first.
    await prisma.$transaction((tx) => enrolWithGrant(tx, b.org.id, { outcome: "extended" }, minutes(-1)));
    expect((await rowOf(b.org.id)).lastFeedbackAt).toBeNull();
    expect(await say(minutes(2))).toMatchObject({ ok: true, repeat: false });
    expect((await rowOf(b.org.id)).lastFeedbackAt).toBe(minutes(2).toISOString());
  });

  it("writes a trial's key the same way in the database and in the code", async () => {
    const b = await business();
    const startedAt = new Date("2027-01-09T03:04:05.678Z");
    await prisma.foundingTrialEnrolment.update({ where: { id: b.enrolmentId }, data: { startedAt } });
    const [row] = await prisma.$queryRaw<Array<{ key: string }>>`
      SELECT e."id" || '@' || (extract(epoch FROM e."startedAt") * 1000)::bigint AS "key"
      FROM "FoundingTrialEnrolment" e WHERE e."id" = ${b.enrolmentId}`;
    expect(row.key).toBe(trialKey(b.enrolmentId, startedAt));
  });

  it("does not put app feedback down to a trial that ended long ago", async () => {
    const b = await business({ started: 200, endsIn: -100 });
    const { id } = await inApp(b.owner.id, [b.org.id], "Love it");
    expect(await prisma.feedbackPlanningTicket.count({ where: { feedbackId: id } })).toBe(0);
  });

  it("does not mark a business whose feedback emails were just paused", async () => {
    const b = await business({ started: 40 });
    const [record] = await trialRecords(prisma, { openOnly: true, organizationId: b.org.id, take: 1 });
    await applyFounderDecision(prisma, b.org.id, "pause_feedback", NOW, await view(b.org.id));
    expect(await saveIfStillSilent(prisma, record, { readyToCloseAt: NOW })).toBe(false);
  });

  it("does not send an old nudge once staff have given another week", async () => {
    const b = await business({ started: 40 });
    await prisma.foundingTrialEnrolment.update({ where: { id: b.enrolmentId }, data: { finalWeekUntil: new Date(NOW.getTime() + 2 * DAY) } });
    const ledger = prisma.outboundEmailDelivery;
    const create = ledger.create.bind(ledger);
    const spy = vi.spyOn(ledger, "create").mockImplementation((async (args: Parameters<typeof create>[0]) => {
      const row = await create(args);
      if (args.data.kind === mailKind(b.enrolmentId)) {
        await prisma.foundingTrialEnrolment.update({ where: { id: b.enrolmentId }, data: { finalWeekUntil: new Date(NOW.getTime() + 7 * DAY) } });
      }
      return row;
    }) as never);
    const { sent } = await run(b.owner.email);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
    expect(sent).toEqual([]);
  });

  it("asks for a decision on the day a notice goes, and before a silent trial runs out", async () => {
    const b = await business({ started: 80, endsIn: 3 });
    await inApp(b.owner.id, [b.org.id], "", ago(28), 4);
    await mailedEarlier(b.enrolmentId, feedbackKey(ago(28), "reminder"), ago(14));
    expect((await run(b.owner.email)).sent.map((m) => m.subject)).toEqual(["Your RestoreAssist trial ends in 3 days"]);
    expect(await rowOf(b.org.id)).toMatchObject({ state: "decide" });
  });

  it("keeps the emails off when they ask to stop twice, whatever an older staff page says", async () => {
    const b = await business({ endsIn: 15 });
    await setTrialEmails(prisma, await linkOf(b.enrolmentId), false, NOW);
    const seen = await view(b.org.id);
    await new Promise((done) => setTimeout(done, 5));
    await setTrialEmails(prisma, await linkOf(b.enrolmentId), false, NOW);
    expect(await applyFounderDecision(prisma, b.org.id, "emails_on", NOW, seen, STAFF)).toMatchObject({ ok: false });
    expect((await run(b.owner.email)).sent).toEqual([]);
    expect(await applyFounderDecision(prisma, b.org.id, "emails_on", NOW, await view(b.org.id), STAFF)).toMatchObject({ ok: true });
  });

  it("the hourly catch-up sends no other notice to a trial that was extended while it ran", async () => {
    const b = await business({ endsIn: 1 });
    const real = prisma.foundingTrialEnrolment.findMany.bind(prisma.foundingTrialEnrolment);
    let listed = false;
    const once = vi.spyOn(prisma.foundingTrialEnrolment, "findMany").mockImplementation((async (args: never) => {
      const rows = await real(args);
      if (!listed) {
        listed = true;
        await prisma.user.update({ where: { id: b.owner.id }, data: { trialEndsAt: new Date(NOW.getTime() + 9 * DAY) } });
      }
      return rows;
    }) as never);
    expect((await run(b.owner.email, NOW, undefined, NOW)).sent).toEqual([]);
    once.mockRestore();
    expect((await run(b.owner.email)).sent.map((m) => m.subject)).toEqual(["Your RestoreAssist trial ends in 9 days"]);
  });

  it("counts only this trial's emails", async () => {
    const b = await business({ started: 3 });
    await mailedEarlier(b.enrolmentId, "end:2026-12-01:15", ago(60));
    await mailedEarlier(b.enrolmentId, feedbackKey(ago(3), "weekly"), ago(1));
    expect(await rowOf(b.org.id)).toMatchObject({ emailsSent: 1, stateText: "No feedback yet" });
  });

  it("the ordinary trial reminder leaves this programme's businesses out, in one read", async () => {
    const soon = new Date(Date.now() + 12 * 60 * 60 * 1000);
    const [on, off] = [await business(), await business({ enrol: false })];
    await prisma.user.updateMany({ where: { id: { in: [on.owner.id, off.owner.id] } }, data: { trialEndsAt: soon } });
    const real = prisma.user.findMany.bind(prisma.user);
    const chosen: string[] = [];
    const spy = vi.spyOn(prisma.user, "findMany").mockImplementation((async (args: never) => {
      const rows = await real(args);
      chosen.push(...rows.map((u) => u.id));
      return rows;
    }) as never);
    await sendTrialReminders({ dryRun: true });
    spy.mockRestore();
    expect(chosen).toContain(off.owner.id);
    expect(chosen).not.toContain(on.owner.id);
  });

  it("sends to the address they have when it leaves, not the one the run read", async () => {
    const b = await business({ endsIn: 15 });
    const moved = `new-${b.owner.email}`;
    const ledger = prisma.outboundEmailDelivery;
    const create = ledger.create.bind(ledger);
    const spy = vi.spyOn(ledger, "create").mockImplementation((async (args: Parameters<typeof create>[0]) => {
      if (args.data.kind === mailKind(b.enrolmentId)) {
        await prisma.user.update({ where: { id: b.owner.id }, data: { email: moved } });
      }
      return create(args);
    }) as never);
    const to: string[] = [];
    await runFoundingTrialProgramme({
      db: prisma,
      now: NOW,
      send: async (mail) => {
        if (mail.to.endsWith(b.owner.email)) to.push(mail.to);
        return { data: { id: `m-${Math.random()}` } };
      },
    });
    spy.mockRestore();
    expect(to).toEqual([moved]);
  });

  it("an extra week given after a reminder of unknown fate still leaves two weeks from the first email that arrived", async () => {
    const b = await business({ started: 16 });
    const key = feedbackKey(ago(16), "reminder");
    await unconfirmed(b.enrolmentId, key, ago(1));
    expect(await applyFounderDecision(prisma, b.org.id, "extra_week", NOW, await view(b.org.id))).toMatchObject({ ok: true });
    const on = (days: number) => new Date(NOW.getTime() + days * DAY);
    const until = (await enrolmentOf(b.enrolmentId)).finalWeekUntil!;
    await mailedEarlier(b.enrolmentId, feedbackKey(ago(16), "final_nudge", until), on(5));
    await run(b.owner.email, on(8));
    expect((await enrolmentOf(b.enrolmentId)).readyToCloseAt).toBeNull();
    expect((await rowOf(b.org.id, on(8))).stateText).toContain("cannot confirm they had two weeks");
    const row = await rowOf(b.org.id);
    expect(
      await applyFounderDecision(prisma, b.org.id, "close", on(8), { early: false, ended: false, seenEndsAt: row.endsAt, seenFeedbackAt: null, seenUpdatedAt: row.updatedAt, seenOwnerEmail: row.ownerEmail }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining("has not had every reminder") });
    await run(b.owner.email, on(19));
    expect((await rowOf(b.org.id, on(19))).state).toBe("decide");
  });

  it("gives an extra week only when it can finish before the last three days, and not while feedback emails are paused", async () => {
    for (const [endsIn, may] of [[11, true], [10, false], [8, false]] as const) {
      const b = await business({ started: 60, endsIn });
      await mailedEarlier(b.enrolmentId, feedbackKey(ago(60), "reminder"), ago(20));
      await prisma.foundingTrialEnrolment.update({ where: { id: b.enrolmentId }, data: { readyToCloseAt: ago(5) } });
      expect([endsIn, (await rowOf(b.org.id)).mayGiveExtraWeek]).toEqual([endsIn, may]);
      if (!may) {
        expect((await rowOf(b.org.id)).stateText).toContain("no time left for an extra week");
        expect(await applyFounderDecision(prisma, b.org.id, "extra_week", NOW, await view(b.org.id))).toMatchObject({ ok: false });
        continue;
      }
      await applyFounderDecision(prisma, b.org.id, "pause_feedback", NOW, await view(b.org.id));
      expect(await rowOf(b.org.id)).toMatchObject({ mayGiveExtraWeek: false, state: "decide" });
      expect((await rowOf(b.org.id)).stateText).toContain("You paused their feedback emails");
      expect(await applyFounderDecision(prisma, b.org.id, "extra_week", NOW, await view(b.org.id))).toMatchObject({ ok: false });
      await prisma.foundingTrialEnrolment.update({ where: { id: b.enrolmentId }, data: { feedbackPausedAt: null } });
      expect(await applyFounderDecision(prisma, b.org.id, "extra_week", NOW, await view(b.org.id))).toMatchObject({ ok: true });
      // Every morning of the week it reads as an extra week, and the founder hears when it is over.
      for (let n = 0; n < 7; n++) {
        const now = new Date(NOW.getTime() + n * DAY + 60_000);
        await run(b.owner.email, now);
        expect([n, (await rowOf(b.org.id, now)).state]).toEqual([n, "extra_week"]);
      }
      expect((await enrolmentOf(b.enrolmentId)).readyToCloseAt).toBeNull();
      // Over since that afternoon, before the next morning's run has marked it.
      const over = new Date(NOW.getTime() + 7 * DAY + 60_000);
      expect(await rowOf(b.org.id, over)).toMatchObject({ state: "decide", founderOwed: false });
      expect((await rowOf(b.org.id, over)).stateText).toContain("the extra week is over");
      await run(b.owner.email, over);
      expect(await rowOf(b.org.id, over)).toMatchObject({ state: "decide", founderOwed: true });
    }
  });

  it("says that no reminder will go while an extra week is paused, and just paused once it is over", async () => {
    const b = await business({ started: 40 });
    await mailedEarlier(b.enrolmentId, feedbackKey(ago(40), "reminder"), ago(20));
    await prisma.foundingTrialEnrolment.update({
      where: { id: b.enrolmentId },
      data: { feedbackPausedAt: NOW, finalWeekUntil: new Date(NOW.getTime() + 4 * DAY) },
    });
    const row = await rowOf(b.org.id);
    expect(row.state).toBe("extra_week");
    expect(row.stateText).toContain("no reminder will go");
    expect((await rowOf(b.org.id, new Date(NOW.getTime() + 5 * DAY))).stateText).toBe("Feedback emails paused by you");
  });

  it("keeps a record of who turned the emails on, when and how they were asked", async () => {
    const b = await business();
    await setTrialEmails(prisma, await linkOf(b.enrolmentId), false, ago(1));
    for (const by of [undefined, { staffUserId: "staff-1" }, { staffUserId: "", askedBy: "phone" as const }]) {
      expect(await applyFounderDecision(prisma, b.org.id, "emails_on", NOW, await view(b.org.id), by)).toMatchObject({ ok: false });
    }
    const kept = () =>
      prisma.securityEvent.findMany({ where: { eventType: FOUNDING_TRIAL_DECISION_EVENT, userId: "staff-1", details: { contains: b.org.id } } });
    expect((await enrolmentOf(b.enrolmentId)).emailsStoppedAt).not.toBeNull();
    expect(await kept()).toEqual([]);
    expect(await applyFounderDecision(prisma, b.org.id, "emails_on", NOW, await view(b.org.id), STAFF)).toMatchObject({ ok: true });
    const [event, ...others] = await kept();
    expect(others).toEqual([]);
    expect(event).toMatchObject({ userId: "staff-1", createdAt: NOW });
    expect(JSON.parse(event.details!)).toEqual({ organizationId: b.org.id, decision: "emails_on", askedBy: "phone", sentTo: addressMark(b.owner.email) });
  });

  it("keeps a record when a business turns its own emails off and on, once for each change", async () => {
    const b = await business();
    const link = await linkOf(b.enrolmentId);
    for (const [on, at] of [[true, 5], [false, 4], [false, 3], [true, 2], [true, 1]] as const) await setTrialEmails(prisma, link, on, ago(at));
    const kept = await prisma.securityEvent.findMany({
      where: { eventType: FOUNDING_TRIAL_DECISION_EVENT, details: { contains: b.org.id } },
      orderBy: { createdAt: "asc" },
    });
    expect(kept.map((k) => [k.userId, k.createdAt, JSON.parse(k.details!)])).toEqual([
      [b.owner.id, ago(4), { organizationId: b.org.id, decision: "emails_off", askedBy: "email_link", sentTo: link.sentTo }],
      [b.owner.id, ago(2), { organizationId: b.org.id, decision: "emails_on", askedBy: "email_link", sentTo: link.sentTo }],
    ]);
  });

  it("gives one extra week for each silence, whoever gave it", async () => {
    const b = await business({ started: 40 });
    await mailedEarlier(b.enrolmentId, feedbackKey(ago(40), "reminder"), ago(20));
    await prisma.foundingTrialEnrolment.update({ where: { id: b.enrolmentId }, data: { readyToCloseAt: ago(1) } });
    expect(await applyFounderDecision(prisma, b.org.id, "extra_week", NOW, await view(b.org.id))).toMatchObject({ ok: true });
    for (const days of [1, 8]) {
      const now = new Date(NOW.getTime() + days * DAY);
      await run(b.owner.email, now);
      const row = await rowOf(b.org.id, now);
      expect([days, row.mayGiveExtraWeek]).toEqual([days, false]);
      const seen = { early: false, ended: false, seenEndsAt: row.endsAt, seenFeedbackAt: null, seenUpdatedAt: row.updatedAt, seenOwnerEmail: row.ownerEmail };
      expect(await applyFounderDecision(prisma, b.org.id, "extra_week", now, seen)).toMatchObject({ ok: false, reason: expect.stringContaining("not waiting on an extra week") });
    }
  });

  it("lets a link sent to an address the owner has left stop the emails, and nothing else", async () => {
    const b = await business({ endsIn: 15 });
    const old = await linkOf(b.enrolmentId);
    await prisma.user.update({ where: { id: b.owner.id }, data: { email: `${S}-moved-on@test.local` } });
    expect(await mayTurnOn(prisma, old)).toBe(false);
    expect(await recordTrialFeedback(prisma, { ...old, answer: "ok", text: "", now: NOW })).toEqual({ ok: false, reason: "earlier_address" });
    expect(await setTrialEmails(prisma, old, false, NOW)).toBe(true);
    expect(await setTrialEmails(prisma, old, true, NOW)).toBe(false);
    expect((await enrolmentOf(b.enrolmentId)).emailsStoppedAt).toEqual(NOW);
    expect(await setTrialEmails(prisma, await linkOf(b.enrolmentId), true, NOW)).toBe(true);
    // The email itself carries the address it went to.
    const { sent } = await run(`${S}-moved-on@test.local`);
    const token = new URL(sent[0].headers!["List-Unsubscribe"].match(/<(https?:[^>]+)>/)![1]).searchParams.get("token");
    expect(readFeedbackToken(token)).toEqual(await linkOf(b.enrolmentId));
  });

  it("stops the emails even when the record of it cannot be written, but never starts them without one", async () => {
    const b = await business();
    const link = await linkOf(b.enrolmentId);
    // A real refusal by the database, which undoes the whole of whatever it is part of.
    await prisma.$executeRawUnsafe(
      `ALTER TABLE "SecurityEvent" ADD CONSTRAINT ft_no_record CHECK ("userId" IS DISTINCT FROM '${b.owner.id}') NOT VALID`,
    );
    try {
      expect(await setTrialEmails(prisma, link, false, NOW)).toBe(true);
      expect((await enrolmentOf(b.enrolmentId)).emailsStoppedAt).toEqual(NOW);
      await expect(setTrialEmails(prisma, link, true, NOW)).rejects.toThrow();
      expect((await enrolmentOf(b.enrolmentId)).emailsStoppedAt).toEqual(NOW);
    } finally {
      await prisma.$executeRawUnsafe(`ALTER TABLE "SecurityEvent" DROP CONSTRAINT ft_no_record`);
    }
  });

  it("turns emails on, or closes, only for the address staff were looking at", async () => {
    const b = await business();
    await setTrialEmails(prisma, await linkOf(b.enrolmentId), false, ago(1));
    const seen = await view(b.org.id);
    await prisma.user.update({ where: { id: b.owner.id }, data: { email: `${S}-elsewhere@test.local` } });
    for (const decision of ["emails_on", "close"] as const) {
      expect(await applyFounderDecision(prisma, b.org.id, decision, NOW, seen, STAFF)).toMatchObject({
        ok: false,
        reason: expect.stringContaining("email address has changed"),
      });
    }
    expect(await enrolmentOf(b.enrolmentId)).toMatchObject({ emailsStoppedAt: ago(1), closedAt: null });
    expect(await applyFounderDecision(prisma, b.org.id, "emails_on", NOW, await view(b.org.id), STAFF)).toMatchObject({ ok: true });
  });

  it("tries the record of a stop twice, then reports it", async () => {
    const b = await business();
    const link = await linkOf(b.enrolmentId);
    const kept = () => prisma.securityEvent.count({ where: { userId: b.owner.id } });
    const spy = vi.spyOn(prisma.securityEvent, "create").mockRejectedValueOnce(new Error("down"));
    vi.mocked(console.error).mockClear();
    await setTrialEmails(prisma, link, false, NOW);
    expect(await kept()).toBe(1);
    expect(console.error).not.toHaveBeenCalled();
    await setTrialEmails(prisma, link, true, NOW);
    spy.mockRejectedValueOnce(new Error("down")).mockRejectedValueOnce(new Error("still down"));
    expect(await setTrialEmails(prisma, link, false, NOW)).toBe(true);
    spy.mockRestore();
    expect(await kept()).toBe(2);
    expect(console.error).toHaveBeenCalled();
  });

  it("shows the feedback form only to the address in use now", async () => {
    const b = await business();
    const token = feedbackToken(await linkOf(b.enrolmentId));
    const page = async (query: Record<string, string> = {}) =>
      renderToStaticMarkup(await TrialFeedbackPage({ searchParams: Promise.resolve({ token, ...query }) }));
    expect(await page()).toContain("How did RestoreAssist go this week?");
    await prisma.user.update({ where: { id: b.owner.id }, data: { email: `${S}-new-box@test.local` } });
    expect(await page()).toContain("This link is out of date");
    expect(await page({ emails: "start" })).toContain("This link is out of date");
    expect(await page({ emails: "stop" })).toContain("Stop these emails");
  });

  it("the ordinary trial reminder looks again before each email leaves", async () => {
    const b = await business({ enrol: false });
    await prisma.user.update({ where: { id: b.owner.id }, data: { trialEndsAt: new Date(Date.now() + 12 * 60 * 60 * 1000) } });
    const real = prisma.user.findMany.bind(prisma.user);
    // Everyone else is left out, and this one is given 90 days once the list is read.
    const spy = vi.spyOn(prisma.user, "findMany").mockImplementation((async (args: never) => {
      const rows = (await real(args)).filter((u) => u.id === b.owner.id);
      if (rows.length) await prisma.foundingTrialEnrolment.create({ data: { organizationId: b.org.id, startedAt: new Date() } });
      return rows;
    }) as never);
    const result = await sendTrialReminders();
    spy.mockRestore();
    // It was on the list, and only then given the trial.
    expect((await enrolmentOf((await prisma.foundingTrialEnrolment.findUniqueOrThrow({ where: { organizationId: b.org.id } })).id)).closedAt).toBeNull();
    expect(result.itemsProcessed).toBe(0);
    expect(await prisma.outboundEmailDelivery.count({ where: { idempotencyKey: { startsWith: `trial:${b.owner.id}:` } } })).toBe(0);
  });

  describe("an ordinary reminder whose business changes while the ledger is written", () => {
    async function whileClaiming(change: (b: Awaited<ReturnType<typeof business>>) => Promise<unknown>) {
      const b = await business({ enrol: false });
      await prisma.user.update({ where: { id: b.owner.id }, data: { trialEndsAt: new Date(Date.now() + 12 * 60 * 60 * 1000) } });
      ordinary.mockReset().mockImplementation(async () => ({ data: { id: `m-${Math.random()}` } }));
      const list = prisma.user.findMany.bind(prisma.user);
      const claim = prisma.outboundEmailDelivery.create.bind(prisma.outboundEmailDelivery);
      const lists = vi.spyOn(prisma.user, "findMany").mockImplementation((async (args: never) =>
        (await list(args)).filter((u) => u.id === b.owner.id)) as never);
      const claims = vi.spyOn(prisma.outboundEmailDelivery, "create").mockImplementationOnce((async (args: never) => {
        const row = await claim(args);
        await change(b);
        return row;
      }) as never);
      const result = await sendTrialReminders();
      lists.mockRestore();
      claims.mockRestore();
      const rows = await prisma.outboundEmailDelivery.findMany({ where: { idempotencyKey: { startsWith: `trial:${b.owner.id}:` } } });
      const { trialReminderSentAt } = await prisma.user.findUniqueOrThrow({ where: { id: b.owner.id } });
      return { b, result, rows, stamped: trialReminderSentAt !== null, to: ordinary.mock.calls.map(([mail]) => mail.recipientEmail) };
    }

    it("sends as usual when nothing changes", async () => {
      const { b, result, rows, stamped, to } = await whileClaiming(async () => {});
      expect(to).toEqual([b.owner.email]);
      expect(result.itemsProcessed).toBe(1);
      expect(rows).toMatchObject([{ status: "SENT", recipient: b.owner.email }]);
      expect(stamped).toBe(true);
    });

    it("sends nothing once they are given the Founding Trial", async () => {
      const { result, rows, stamped, to } = await whileClaiming((b) =>
        prisma.foundingTrialEnrolment.create({ data: { organizationId: b.org.id, startedAt: new Date() } }),
      );
      expect(to).toEqual([]);
      expect(result.itemsProcessed).toBe(0);
      expect(rows).toMatchObject([{ status: "FAILED", lastError: expect.stringMatching(/^Withdrawn: /) }]);
      expect(stamped).toBe(false);
    });

    it("sends to the new address, once, when only that changed", async () => {
      const moved = `${S}-moved@test.local`;
      const { result, rows, stamped, to } = await whileClaiming((b) =>
        prisma.user.update({ where: { id: b.owner.id }, data: { email: moved } }),
      );
      expect(to).toEqual([moved]);
      expect(result.itemsProcessed).toBe(1);
      expect(rows).toMatchObject([{ status: "SENT", recipient: moved }]);
      expect(stamped).toBe(true);
    });

    it("leaves it to be tried again when that last look fails", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const { result, rows, to } = await whileClaiming(async () => {
        vi.spyOn(prisma.user, "findFirst").mockRejectedValueOnce(new Error("database away"));
      });
      expect(to).toEqual([]);
      expect(result.itemsProcessed).toBe(0);
      expect(rows).toMatchObject([{ status: "FAILED" }]);
    });

    it("stops looking after three changes in a row", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      let n = 0;
      const move = (id: string) => prisma.user.update({ where: { id }, data: { email: `${S}-hop-${n++}@test.local` } });
      const { result, rows, to } = await whileClaiming(async (b) => {
        await move(b.owner.id);
        const claimAgain = prisma.outboundEmailDelivery.updateMany.bind(prisma.outboundEmailDelivery);
        vi.spyOn(prisma.outboundEmailDelivery, "updateMany").mockImplementation((async (args: { data: { status?: string } }) => {
          const done = await claimAgain(args as never);
          if (args.data.status === "PENDING") await move(b.owner.id);
          return done;
        }) as never);
      });
      vi.mocked(prisma.outboundEmailDelivery.updateMany).mockRestore();
      expect(n).toBe(3);
      expect(to).toEqual([]);
      expect(result.itemsProcessed).toBe(0);
      expect(rows).toMatchObject([{ status: "FAILED", attemptCount: 3 }]);
    });
  });

  it("does not resume or turn on what is not paused or stopped", async () => {
    const b = await business();
    for (const decision of ["resume_feedback", "emails_on"] as const) {
      expect(await applyFounderDecision(prisma, b.org.id, decision, NOW, await view(b.org.id), STAFF)).toMatchObject({ ok: false });
    }
    expect((await enrolmentOf(b.enrolmentId)).silenceResetAt).toBeNull();
  });

  it("does not doubt a last-chance email whose second try is leaving right now", async () => {
    const b = await business({ endsIn: 1 });
    await unconfirmed(b.enrolmentId, endNoticeKey(b.owner.trialEndsAt!, 1), NOW);
    expect((await rowOf(b.org.id)).lastChanceInDoubt).toBe(true);
    await prisma.outboundEmailDelivery.updateMany({
      where: { kind: mailKind(b.enrolmentId), idempotencyKey: { endsWith: "#2" } },
      data: { status: "PENDING", leaseExpiresAt: new Date(Date.now() + 60_000) },
    });
    expect((await rowOf(b.org.id)).lastChanceInDoubt).toBe(false);
    // Nor is it sent a third time.
    expect((await run(b.owner.email)).sent).toEqual([]);
  });

  it("sends an end notice once, though the business then changes its time zone", async () => {
    // Ends at half past midnight in Sydney, still the evening before in Perth.
    const endsAt = new Date("2027-02-17T13:30:00Z");
    for (const [from, to, morning] of [
      ["Australia/Sydney", "Australia/Perth", "2027-02-02T22:11:00Z"], // 15 days left
      ["Australia/Sydney", "Australia/Perth", "2027-02-16T22:11:00Z"], // its last chance
      ["Australia/Perth", "Australia/Sydney", "2027-02-01T22:11:00Z"], // 15 days left
    ] as const) {
      const b = await business();
      await prisma.user.update({ where: { id: b.owner.id }, data: { trialEndsAt: endsAt } });
      const zone = (timezone: string) => prisma.organization.update({ where: { id: b.org.id }, data: { timezone } });
      await prisma.foundingTrialEnrolment.update({ where: { id: b.enrolmentId }, data: { feedbackPausedAt: NOW } });
      await zone(from);
      const first = new Date(morning);
      expect((await run(b.owner.email, first)).sent).toHaveLength(1);
      await zone(to);
      expect((await run(b.owner.email, new Date(first.getTime() + 60 * 60 * 1000))).sent).toEqual([]);
      const nextDay = new Date(first.getTime() + DAY);
      if (nextDay < endsAt) expect((await run(b.owner.email, nextDay)).sent).toEqual([]);
    }
  });

  it("gives a reopened trial its last chance again only when it now ends on another day", async () => {
    const minutes = (n: number) => n * 60 * 1000;
    for (const [timezone, endsAt, closedFor, again] of [
      ["Australia/Perth", "2027-02-17T14:30:00Z", 120, true], // 10:30 pm to 12:30 am
      ["Australia/Sydney", "2027-02-17T12:30:00Z", 60, true], // 11:30 pm to 12:30 am
      ["Australia/Perth", "2027-02-17T13:55:00Z", 10, false], // 9:55 to 10:05 pm, midnight in Brisbane
      ["Australia/Sydney", "2027-02-17T13:30:00Z", 60, false], // 12:30 to 1:30 am, midnight in Brisbane
    ] as const) {
      const b = await business();
      await prisma.organization.update({ where: { id: b.org.id }, data: { timezone } });
      await prisma.user.update({ where: { id: b.owner.id }, data: { trialEndsAt: new Date(endsAt) } });
      await prisma.foundingTrialEnrolment.update({ where: { id: b.enrolmentId }, data: { feedbackPausedAt: NOW } });
      const lastChance = (mail: OutgoingMail[]) => mail.filter((m) => /tomorrow/i.test(m.subject)).length;
      // The morning of the day before it ends.
      const morning = new Date(endsAt.startsWith("2027-02-17T13:30") ? "2027-02-16T22:11:00Z" : "2027-02-15T22:11:00Z");
      expect(lastChance((await run(b.owner.email, morning)).sent)).toBe(1);
      const closed = new Date(morning.getTime() + minutes(180));
      const reopened = new Date(closed.getTime() + minutes(closedFor));
      expect(await applyFounderDecision(prisma, b.org.id, "close", closed, await view(b.org.id))).toMatchObject({ ok: true });
      expect(await applyFounderDecision(prisma, b.org.id, "reopen", reopened, await view(b.org.id))).toMatchObject({ ok: true });
      await prisma.foundingTrialEnrolment.update({ where: { id: b.enrolmentId }, data: { feedbackPausedAt: NOW } });
      let later = lastChance((await run(b.owner.email, new Date(reopened.getTime() + minutes(60)))).sent);
      const nextDay = new Date(morning.getTime() + DAY);
      if (nextDay < new Date(endsAt)) later += lastChance((await run(b.owner.email, nextDay)).sent);
      expect(later, `${timezone} ${endsAt}`).toBe(again ? 1 : 0);
    }
  });

  it("stops doubting a last chance that arrived after the end moved within its day", async () => {
    const endsAt = new Date(NOW.getTime() + DAY);
    const b = await business();
    await prisma.user.update({ where: { id: b.owner.id }, data: { trialEndsAt: endsAt } });
    await unconfirmed(b.enrolmentId, endNoticeKey(new Date(endsAt.getTime() - 60 * 60 * 1000), 1), NOW);
    expect((await rowOf(b.org.id)).lastChanceInDoubt).toBe(true);
    await mailedEarlier(b.enrolmentId, endNoticeKey(endsAt, 1), NOW);
    expect((await rowOf(b.org.id)).lastChanceInDoubt).toBe(false);
  });

  it("writes the notice again when the business's time zone changes as it leaves", async () => {
    const b = await business({ endsIn: 15 });
    const read = prisma.foundingTrialEnrolment.findMany.bind(prisma.foundingTrialEnrolment);
    let reads = 0;
    const spy = vi.spyOn(prisma.foundingTrialEnrolment, "findMany").mockImplementation((async (args: { where: { organizationId?: string } }) => {
      // Its second look on its own is the last one before the email leaves.
      if (args.where.organizationId === b.org.id && ++reads === 2) {
        await prisma.organization.update({ where: { id: b.org.id }, data: { timezone: "Pacific/Auckland" } });
      }
      return read(args as never);
    }) as never);
    const { sent } = await run(b.owner.email);
    spy.mockRestore();
    expect(reads).toBeGreaterThan(2);
    expect(sent).toHaveLength(1);
  });

  it("says so when a business keeps changing as its email leaves", async () => {
    const b = await business({ endsIn: 15 });
    const read = prisma.foundingTrialEnrolment.findMany.bind(prisma.foundingTrialEnrolment);
    let n = 0;
    const spy = vi.spyOn(prisma.foundingTrialEnrolment, "findMany").mockImplementation(((args: object) => {
      const moved = prisma.user.update({ where: { id: b.owner.id }, data: { email: `${S}-m${n++}@test.local` } });
      return moved.then(() => read(args as never));
    }) as never);
    const { result, sent } = await run(b.owner.email);
    spy.mockRestore();
    expect(sent).toEqual([]);
    expect(result.failed).toBeGreaterThan(0);
    // Held back by us, which says nothing about whether email works.
    expect(result.mailUnavailable).toBe(false);
  });

  describe("the founder's own email", () => {
    // Other tests leave businesses waiting; here only this block's count.
    beforeEach(async () => {
      vi.stubEnv("SIGNUP_ALERT_EMAIL", "founder@test.local");
      await prisma.foundingTrialEnrolment.updateMany({
        where: { organization: { ownerId: { in: made } } },
        data: { closedAt: NOW },
      });
    });
    // Mornings no other test uses, since the ledger keeps what each one sent. A Wednesday.
    const morning = () => new Date(NOW.getTime() + (1 + Math.floor(Math.random() * 5000)) * 7 * DAY);
    const waiting = async (now: Date) => {
      const b = await business({ started: 40 });
      await prisma.user.update({ where: { id: b.owner.id }, data: { trialEndsAt: new Date(now.getTime() + 30 * DAY) } });
      await prisma.foundingTrialEnrolment.update({
        where: { id: b.enrolmentId },
        data: { readyToCloseAt: new Date(now.getTime() - 60_000) },
      });
      return b;
    };
    const ok = async (_mail: OutgoingMail) => ({ data: { id: "m" } });

    it("goes once, and again when another business joins", async () => {
      const send = vi.fn(ok);
      const now = morning();
      const later = new Date(now.getTime() + 60 * 60 * 1000);
      const first = await waiting(now);
      expect(await emailFounder(prisma, { now, send })).toBe("sent");
      expect(await emailFounder(prisma, { now: later, send })).toBe("not_due");
      await waiting(later);
      expect(await emailFounder(prisma, { now: later, send })).toBe("sent");
      // Deciding on one of them does not bring a second summary of the other.
      await applyFounderDecision(prisma, first.org.id, "close", later, await view(first.org.id));
      expect(await emailFounder(prisma, { now: later, send })).toBe("not_due");
      expect(send).toHaveBeenCalledTimes(2);
    });

    it("stays owed until it goes", async () => {
      const now = morning();
      const at = (hours: number) => new Date(now.getTime() + hours * 60 * 60 * 1000);
      await waiting(now);
      const refused = vi.fn(async () => {
        throw new EmailDeliveryRejected("550");
      });
      await expect(emailFounder(prisma, { now, send: refused })).rejects.toThrow("550");
      await expect(emailFounder(prisma, { now: at(1), send: refused })).rejects.toThrow("550");
      const send = vi.fn(ok);
      expect(await emailFounder(prisma, { now: at(2), send })).toBe("sent");
      expect(await emailFounder(prisma, { now: at(3), send })).toBe("not_due");
      expect(send).toHaveBeenCalledTimes(1);
    });

    it("tries twice when it cannot tell, then asks again the next day", async () => {
      const now = morning();
      await waiting(now);
      const silent = vi.fn(async () => {
        throw new Error("socket timeout");
      });
      expect(await emailFounder(prisma, { now, send: silent })).toBe("unconfirmed");
      expect(await emailFounder(prisma, { now, send: silent })).toBe("unconfirmed");
      expect(silent).toHaveBeenCalledTimes(2);
      const send = vi.fn(ok);
      expect(await emailFounder(prisma, { now: new Date(now.getTime() + DAY), send })).toBe("sent");
    });

    it("sends one Monday round-up, not another each hour or at midnight", async () => {
      // Sunday 22:11 UTC is Monday 8:11 am in Brisbane.
      const monday = new Date(morning().getTime() - 2 * DAY);
      const b = await business({ started: 3 });
      await prisma.user.update({ where: { id: b.owner.id }, data: { trialEndsAt: new Date(monday.getTime() + 40 * DAY) } });
      const send = vi.fn(ok);
      expect(await emailFounder(prisma, { now: new Date(monday.getTime() - 6 * 60 * 60 * 1000), send })).toBe("not_due");
      expect(await emailFounder(prisma, { now: monday, send })).toBe("sent");
      expect(await emailFounder(prisma, { now: new Date(monday.getTime() + 60 * 60 * 1000), send })).toBe("already_sent");
      expect(send).toHaveBeenCalledTimes(1);
    });

    it("tries every email when one is refused, and leaves an open staff page usable", async () => {
      const now = morning();
      const b = await waiting(now);
      const doubtful = await waiting(now);
      const endsAt = new Date(now.getTime() + DAY);
      await prisma.user.update({ where: { id: doubtful.owner.id }, data: { trialEndsAt: endsAt } });
      await mailedEarlier(doubtful.enrolmentId, endNoticeKey(endsAt, 1), now);
      await prisma.outboundEmailDelivery.updateMany({ where: { kind: mailKind(doubtful.enrolmentId) }, data: { status: "FAILED" } });
      const before = (await enrolmentOf(b.enrolmentId)).updatedAt;
      const send = vi.fn(async (mail: OutgoingMail) => {
        if (mail.subject.startsWith("Ring")) throw new EmailDeliveryRejected("550");
        return { data: { id: "m" } };
      });
      await expect(emailFounder(prisma, { now, send })).rejects.toThrow("550");
      expect(send.mock.calls.map(([m]) => m.subject)).toEqual([
        `Ring ${doubtful.org.name}: their trial is about to end`,
        "2 trials need you",
      ]);
      expect(await enrolmentOf(b.enrolmentId)).toMatchObject({ founderToldAt: now, updatedAt: before });
    });

    it("is owed when a reminder of unknown fate leaves a silent trial about to end", async () => {
      const b = await business({ started: 87, endsIn: 3 });
      await inApp(b.owner.id, [b.org.id], "", ago(20), 4);
      await mailedEarlier(b.enrolmentId, feedbackKey(ago(20), "reminder"), ago(3));
      await prisma.outboundEmailDelivery.updateMany({ where: { kind: mailKind(b.enrolmentId) }, data: { status: "AMBIGUOUS" } });
      const { sent } = await run(b.owner.email);
      expect(sent.map((m) => m.subject)).toEqual(["Your RestoreAssist trial ends in 3 days"]);
      expect(await rowOf(b.org.id)).toMatchObject({ state: "ending", founderOwed: true });
    });

    it("says once which business to ring when its last chance may not have arrived", async () => {
      const b = await business({ endsIn: 1 });
      await run(b.owner.email, NOW, () => {
        throw new EmailDeliveryRejected("550");
      });
      const send = vi.fn(ok);
      expect(await emailFounder(prisma, { now: NOW, send })).toBe("sent");
      expect(await emailFounder(prisma, { now: NOW, send })).toBe("already_sent");
      expect(send.mock.calls.map(([m]) => m.subject).filter((subject) => subject.includes(b.org.name))).toEqual([
        `Ring ${b.org.name}: their trial is about to end`,
      ]);
    });
  });

  it("offers no extra week once they have answered", async () => {
    const b = await business({ started: 40 });
    await prisma.foundingTrialEnrolment.update({ where: { id: b.enrolmentId }, data: { readyToCloseAt: ago(1) } });
    expect((await rowOf(b.org.id)).mayGiveExtraWeek).toBe(true);
    await inApp(b.owner.id, [b.org.id], "Going well", ago(0.1));
    expect((await rowOf(b.org.id)).mayGiveExtraWeek).toBe(false);
  });

  it("closes the add-ons the grant gave even if their workspace has changed hands", async () => {
    const b = await business();
    await prisma.subscriptionEvent.create({
      data: { userId: b.owner.id, eventType: "FOUNDING_TRIAL_GRANTED", payload: { organizationId: b.org.id, workspaceId: b.workspace.id } },
    });
    const buyer = await prisma.user.create({ data: { email: `${S}-taker@test.local` } });
    made.push(buyer.id);
    await prisma.workspace.update({ where: { id: b.workspace.id }, data: { ownerId: buyer.id } });
    const active = async () =>
      (await prisma.featureEntitlement.findFirstOrThrow({ where: { workspaceId: b.workspace.id } })).active;
    expect(await applyFounderDecision(prisma, b.org.id, "close", NOW, await view(b.org.id))).toMatchObject({ ok: true });
    expect(await active()).toBe(false);
  });

  /** A grant of this workspace's add-ons, on the record of whoever was given it. */
  const grantOn = (userId: string, workspaceId: string, minutesAgo: number, eventType = "FOUNDING_TRIAL_GRANTED") =>
    prisma.subscriptionEvent.create({
      data: { userId, eventType, payload: { workspaceId }, createdAt: new Date(Date.now() - minutesAgo * 60_000) },
    });
  const seatsOn = (workspaceId: string) =>
    prisma.featureEntitlement.findFirstOrThrow({ where: { workspaceId, sku: AddonSku.TECHNICIAN_SEATS } });
  const closeNow = async (b: { org: { id: string } }) =>
    applyFounderDecision(prisma, b.org.id, "close", NOW, await view(b.org.id, false));

  it.each(["FOUNDING_TRIAL_GRANTED", "FOUNDING_TRIAL_ADDONS_GRANTED"])(
    "leaves on the add-ons a workspace's new owner was granted since (%s)",
    async (eventType) => {
      const [b, taker] = [await business({ endsIn: -1 }), await business({ enrol: false })];
      await grantOn(b.owner.id, b.workspace.id, 20);
      await grantOn(taker.owner.id, b.workspace.id, 10, eventType);
      await prisma.user.update({ where: { id: taker.owner.id }, data: { subscriptionStatus: "ACTIVE" } });
      await prisma.workspace.update({ where: { id: b.workspace.id }, data: { ownerId: taker.owner.id } });
      expect(await closeNow(b)).toMatchObject({ ok: true });
      expect(await seatsOn(b.workspace.id)).toMatchObject({ active: true, stripePriceId: COMPLIMENTARY_PRICE_ID });
    },
  );

  it("turns off a workspace that changed hands though its new owner has a trial on another", async () => {
    const [b, taker] = [await business({ endsIn: -1 }), await business()];
    await grantOn(b.owner.id, b.workspace.id, 20);
    await grantOn(taker.owner.id, taker.workspace.id, 10);
    await prisma.workspace.update({ where: { id: b.workspace.id }, data: { ownerId: taker.owner.id } });
    expect(await closeNow(b)).toMatchObject({ ok: true });
    expect((await seatsOn(b.workspace.id)).active).toBe(false);
    expect((await seatsOn(taker.workspace.id)).active).toBe(true);
  });

  it("waits for a grant to a workspace's new owner, then leaves its add-ons on", async () => {
    const [b, taker] = [await business({ endsIn: -1 }), await business({ enrol: false })];
    await grantOn(b.owner.id, b.workspace.id, 20);
    await prisma.workspace.update({ where: { id: b.workspace.id }, data: { ownerId: taker.owner.id } });
    const seen = await view(b.org.id, false);
    let closing: Promise<unknown> = Promise.resolve();
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Workspace" WHERE "id" = ${b.workspace.id} FOR UPDATE`;
      closing = applyFounderDecision(prisma, b.org.id, "close", NOW, seen);
      await someoneWaits(tx);
      await tx.subscriptionEvent.create({
        data: { userId: taker.owner.id, eventType: "FOUNDING_TRIAL_GRANTED", payload: { workspaceId: b.workspace.id } },
      });
    });
    expect(await closing).toMatchObject({ ok: true });
    expect((await seatsOn(b.workspace.id)).active).toBe(true);
  });

  it("turns off every free add-on, however many workspaces and grants there are", async () => {
    const b = await business({ endsIn: -1 });
    const skus = Object.values(AddonSku);
    const ids = Array.from({ length: 60 }, (_, i) => `${b.workspace.id}-${i}`);
    await prisma.workspace.createMany({
      data: ids.map((id) => ({ id, name: id, slug: id, ownerId: b.owner.id, status: "READY" as const })),
    });
    await prisma.featureEntitlement.createMany({
      data: ids.flatMap((workspaceId) =>
        skus.map((sku) => ({ workspaceId, sku, active: true, stripePriceId: COMPLIMENTARY_PRICE_ID })),
      ),
    });
    await prisma.subscriptionEvent.createMany({
      data: ids.map((workspaceId) => ({ userId: b.owner.id, eventType: "FOUNDING_TRIAL_GRANTED", payload: { workspaceId } })),
    });
    expect(await closeNow(b)).toMatchObject({ ok: true });
    expect(ids.length * skus.length).toBeGreaterThan(200);
    expect(await prisma.featureEntitlement.count({ where: { workspaceId: { in: ids }, active: true } })).toBe(0);
  });

  it("turns off every workspace its grants named, though more than fifty have changed hands", async () => {
    const [b, taker] = [await business({ endsIn: -1 }), await business({ enrol: false })];
    const ids = Array.from({ length: 60 }, (_, i) => `${b.workspace.id}-gone-${i}`);
    await prisma.workspace.createMany({
      data: ids.map((id) => ({ id, name: id, slug: id, ownerId: taker.owner.id, status: "READY" as const })),
    });
    await prisma.featureEntitlement.createMany({
      data: ids.map((workspaceId) => ({ workspaceId, sku: AddonSku.TECHNICIAN_SEATS, active: true, stripePriceId: COMPLIMENTARY_PRICE_ID })),
    });
    await prisma.subscriptionEvent.createMany({
      data: ids.map((workspaceId) => ({ userId: b.owner.id, eventType: "FOUNDING_TRIAL_GRANTED", payload: { workspaceId } })),
    });
    expect(await closeNow(b)).toMatchObject({ ok: true });
    expect(await prisma.featureEntitlement.count({ where: { workspaceId: { in: ids }, active: true } })).toBe(0);
  });

  /** Technicians in a business, and the owner's plan once the trial is closed. */
  async function technicians(organizationId: string, count: number) {
    for (let i = 0; i < count; i++) {
      const tech = await prisma.user.create({ data: { email: `${S}-${made.length}-tech@test.local`, role: "USER", organizationId } });
      made.push(tech.id);
    }
  }
  const takesPlan = (ownerId: string) =>
    prisma.user.update({
      where: { id: ownerId },
      data: { createdAt: ago(200), subscriptionStatus: "ACTIVE", subscriptionId: `sub_${ownerId}` },
    });

  it("asks an owner of two businesses for a seat for each technician in both, from either", async () => {
    const b = await business({ endsIn: -1 });
    const second = await prisma.organization.create({ data: { name: `${S}-two`, ownerId: b.owner.id } });
    await technicians(second.id, 3);
    await prisma.userInvite.create({
      data: { email: `${S}-inv@test.local`, token: `${S}-inv`, role: "USER", organizationId: b.org.id, createdById: b.owner.id, expiresAt: new Date(Date.now() + DAY) },
    });
    expect(await closeNow(b)).toMatchObject({ ok: true });
    await takesPlan(b.owner.id);
    for (const { id } of [b.org, second]) {
      expect(await isTrialSeatLocked(prisma, id)).toBe(true);
      expect((await technicianSeatUsage(prisma, id)).buy).toBe(4);
    }
  });

  it("asks the trial's own team to pay for seats, not the team of whoever has its workspace now", async () => {
    const [b, taker] = [await business({ endsIn: -1 }), await business({ enrol: false })];
    await grantOn(b.owner.id, b.workspace.id, 20);
    await technicians(b.org.id, 3);
    await technicians(taker.org.id, 1);
    // The taker had no workspace of their own, and the trial's owner has made another.
    await prisma.workspace.delete({ where: { id: taker.workspace.id } });
    await prisma.workspace.update({ where: { id: b.workspace.id }, data: { ownerId: taker.owner.id } });
    const tag = `${b.workspace.id}-next`;
    await prisma.workspace.create({ data: { name: tag, slug: tag, ownerId: b.owner.id, status: "READY" } });
    expect(await closeNow(b)).toMatchObject({ ok: true });
    await takesPlan(b.owner.id);
    await takesPlan(taker.owner.id);
    expect(await isTrialSeatLocked(prisma, b.org.id)).toBe(true);
    expect((await technicianSeatUsage(prisma, b.org.id)).buy).toBe(3);
    expect(await seatsOn(b.workspace.id)).toMatchObject({ active: false, stripePriceId: null });
    // The proxy's own reading, by person: technicians only, whoever's trial it was.
    const person = (organizationId: string) => prisma.user.findFirstOrThrow({ where: { organizationId, role: "USER" } });
    expect(await isSeatLockedFor((await person(b.org.id)).id)).toBe(true);
    expect(await isSeatLockedFor((await person(taker.org.id)).id)).toBe(false);
    expect(await isSeatLockedFor(b.owner.id)).toBe(false);
    expect(await isSeatLockedFor("nobody")).toBe(false);
    expect(await isTrialSeatLocked(prisma, taker.org.id)).toBe(false);
  });

  it.each([[true, "sub_bought"], [false, null]] as const)("does not take seats they bought for seats the trial gave (still paid for: %s)", async (active, stripeSubscriptionId) => {
    const b = await business({ endsIn: -1 });
    await grantOn(b.owner.id, b.workspace.id, 20);
    await technicians(b.org.id, 1);
    // An older workspace, where the bought seat is counted.
    const tag = `${b.workspace.id}-older`;
    const older = await prisma.workspace.create({
      data: { name: tag, slug: tag, ownerId: b.owner.id, status: "READY", createdAt: ago(300) },
    });
    const bought = { active, seats: 1, stripePriceId: "price_x", stripeSubscriptionId };
    await prisma.featureEntitlement.create({ data: { workspaceId: older.id, sku: AddonSku.TECHNICIAN_SEATS, ...bought } });
    expect(await closeNow(b)).toMatchObject({ ok: true });
    expect(await seatsOn(older.id)).toMatchObject(bought);
    expect((await seatsOn(b.workspace.id)).active).toBe(false);
  });

  const workspaceFor = (ownerId: string, tag: string, createdAt?: Date) =>
    prisma.workspace.create({ data: { name: tag, slug: tag, ownerId, status: "READY", ...(createdAt ? { createdAt } : {}) } });
  /** Locked, and asked for this many seats. */
  async function owes(organizationId: string, seats: number) {
    expect(await isTrialSeatLocked(prisma, organizationId)).toBe(true);
    expect((await technicianSeatUsage(prisma, organizationId)).buy).toBe(seats);
  }

  it("still asks the trial's team to pay when their old workspace is on a later grant", async () => {
    const [b, taker] = [await business({ endsIn: -1 }), await business()];
    await technicians(b.org.id, 3);
    await grantOn(b.owner.id, b.workspace.id, 20);
    await grantOn(taker.owner.id, b.workspace.id, 10);
    await prisma.workspace.update({ where: { id: b.workspace.id }, data: { ownerId: taker.owner.id } });
    await workspaceFor(b.owner.id, `${b.workspace.id}-own`);
    expect(await closeNow(b)).toMatchObject({ ok: true });
    await takesPlan(b.owner.id);
    await owes(b.org.id, 3);
    expect((await seatsOn(b.workspace.id)).active).toBe(true);
  });

  it("still asks them to pay when they had no workspace at the close, or got a used one since", async () => {
    const [b, taker, earlier] = [await business({ endsIn: -1 }), await business({ enrol: false }), await business({ endsIn: -1 })];
    await technicians(b.org.id, 2);
    await grantOn(b.owner.id, b.workspace.id, 20);
    await prisma.workspace.update({ where: { id: b.workspace.id }, data: { ownerId: taker.owner.id } });
    expect(await closeNow(b)).toMatchObject({ ok: true });
    await takesPlan(b.owner.id);
    expect(await isTrialSeatLocked(prisma, b.org.id)).toBe(true);
    // One whose own free seats went off with another trial. Nothing was bought on it.
    expect(await closeNow(earlier)).toMatchObject({ ok: true });
    await prisma.workspace.update({ where: { id: earlier.workspace.id }, data: { ownerId: b.owner.id } });
    await owes(b.org.id, 2);
  });

  it("leaves what is owed with the trial's owner when the workspace moves after the close", async () => {
    const [b, taker] = [await business({ endsIn: -1 }), await business({ enrol: false })];
    await technicians(b.org.id, 2);
    await technicians(taker.org.id, 1);
    expect(await closeNow(b)).toMatchObject({ ok: true });
    await takesPlan(b.owner.id);
    await takesPlan(taker.owner.id);
    await prisma.workspace.delete({ where: { id: taker.workspace.id } });
    await prisma.workspace.update({ where: { id: b.workspace.id }, data: { ownerId: taker.owner.id } });
    await workspaceFor(b.owner.id, `${b.workspace.id}-after`);
    await owes(b.org.id, 2);
    expect(await isTrialSeatLocked(prisma, taker.org.id)).toBe(false);
  });

  it("locks nobody when the closed trial had no technicians, and nobody once seats are bought", async () => {
    const b = await business({ endsIn: -1 });
    expect(await closeNow(b)).toMatchObject({ ok: true });
    await takesPlan(b.owner.id);
    expect(await isTrialSeatLocked(prisma, b.org.id)).toBe(false);
    await technicians(b.org.id, 1);
    await owes(b.org.id, 1);
    await prisma.featureEntitlement.updateMany({
      where: { workspaceId: b.workspace.id },
      data: { active: true, seats: 1, stripePriceId: "price_x", stripeSubscriptionId: `sub_s_${b.owner.id}` },
    });
    expect(await isTrialSeatLocked(prisma, b.org.id)).toBe(false);
  });

  it.each([true, false])("keeps them waiting when a seat checkout is abandoned or declined (seat row there: %s)", async (row) => {
    const b = await business({ endsIn: -1 });
    await technicians(b.org.id, 1);
    expect(await closeNow(b)).toMatchObject({ ok: true });
    await takesPlan(b.owner.id);
    if (!row) await prisma.featureEntitlement.deleteMany({ where: { workspaceId: b.workspace.id } });
    const event = (status: string) => {
      const now = {
        id: `sub_try_${b.owner.id}`,
        status,
        customer: "cus_x",
        metadata: { type: "technician_seats_addon", workspaceId: b.workspace.id },
        items: { data: [{ price: { id: "price_x" }, quantity: 1 }] },
      } as unknown as Stripe.Subscription;
      retrieve.mockResolvedValue(now);
      return now;
    };
    for (const status of ["incomplete", "past_due", "unpaid", "incomplete_expired"]) {
      await applyRecurringAddonSubscription(event(status));
      await owes(b.org.id, 1);
    }
    await applyRecurringAddonSubscription(event("active"));
    expect(await isTrialSeatLocked(prisma, b.org.id)).toBe(false);
    // Seats paid for and then cancelled are owed again.
    await applyRecurringAddonSubscription(event("canceled"));
    await owes(b.org.id, 1);
  });

  it("finds the seats they pay for though an older workspace turns up", async () => {
    const b = await business({ endsIn: -1 });
    await technicians(b.org.id, 3);
    expect(await closeNow(b)).toMatchObject({ ok: true });
    await takesPlan(b.owner.id);
    await prisma.featureEntitlement.updateMany({
      where: { workspaceId: b.workspace.id },
      data: { active: true, seats: 3, stripePriceId: "price_x", stripeSubscriptionId: `sub_w_${b.owner.id}` },
    });
    const old = await workspaceFor(b.owner.id, `${b.workspace.id}-old`, ago(400));
    expect(await technicianSeatUsage(prisma, b.org.id)).toMatchObject({ purchased: 3, used: 3 });
    expect(await isTrialSeatLocked(prisma, b.org.id)).toBe(false);
    // Checkout adds to those seats, and does not sell a second lot.
    expect(await seatWorkspaceFor(prisma, b.owner.id)).toEqual({ id: b.workspace.id });
    // Nor while their card has failed, unless free seats are on elsewhere.
    await prisma.featureEntitlement.updateMany({ where: { workspaceId: b.workspace.id }, data: { active: false } });
    expect(await seatWorkspaceFor(prisma, b.owner.id)).toEqual({ id: b.workspace.id });
    await owes(b.org.id, 3);
    await prisma.featureEntitlement.create({
      data: { workspaceId: old.id, sku: AddonSku.TECHNICIAN_SEATS, active: true, seats: 999, stripePriceId: COMPLIMENTARY_PRICE_ID },
    });
    expect(await seatWorkspaceFor(prisma, b.owner.id)).toEqual({ id: old.id });
    expect(await isTrialSeatLocked(prisma, b.org.id)).toBe(false);
  });

  it.each([5, 16])("ends the free seat with the trial it came from, however early the close (day %i)", async (day) => {
    const b = await business();
    await technicians(b.org.id, 1);
    expect(await applyFounderDecision(prisma, b.org.id, "close", NOW, await view(b.org.id))).toMatchObject({ ok: true });
    await takesPlan(b.owner.id);
    await prisma.user.update({ where: { id: b.owner.id }, data: { createdAt: new Date(Date.now() - day * DAY) } });
    // Every page reads the same numbers as checkout.
    expect(await technicianSeatUsage(prisma, b.org.id)).toEqual({
      purchased: 0, free: 0, used: 1, unlimited: false, buy: 1, buyForInvite: 2, locked: "free_ended",
    });
    await expect(
      prisma.$transaction((tx) => assertTechnicianSeatAvailable(tx, b.org.id, { excludeInviteId: "theirs" })),
    ).rejects.toBeInstanceOf(TechnicianSeatLimitReached);
    await technicians(b.org.id, 2);
    await owes(b.org.id, 3);
  });

  it("answers as of one moment, even when staff close the trial in the middle of it", async () => {
    const b = await business();
    await technicians(b.org.id, 3);
    const seen = await view(b.org.id);
    let closes = 0;
    const midway = {
      $transaction: (work: (tx: unknown) => Promise<unknown>, opts: object) =>
        prisma.$transaction(
          (tx) =>
            work(
              new Proxy(tx, {
                get(target, prop) {
                  if (prop !== "featureEntitlement") return Reflect.get(target, prop);
                  return {
                    findUnique: async (args: never) => {
                      const row = await tx.featureEntitlement.findUnique(args);
                      closes++;
                      expect(await applyFounderDecision(prisma, b.org.id, "close", NOW, seen)).toMatchObject({ ok: true });
                      return row;
                    },
                  };
                },
              }),
            ),
          opts,
        ),
    };
    // All of it from before the close, never half of each.
    expect(await technicianSeatUsage(midway as never, b.org.id)).toMatchObject({ purchased: 999, unlimited: true });
    expect(closes).toBe(1);
    expect(await technicianSeatUsage(prisma, b.org.id)).toMatchObject({ purchased: 0, unlimited: false });
  });

  const invited = (b: Awaited<ReturnType<typeof business>>, tag: string) =>
    prisma.userInvite.create({
      data: { email: `${b.org.id}-${tag}@test.local`, token: `${b.org.id}-${tag}`, role: "USER", organizationId: b.org.id, createdById: b.owner.id, expiresAt: new Date(Date.now() + DAY) },
    });

  it("blocks no one over invites nobody has taken up, but sells a seat for each", async () => {
    const b = await business({ endsIn: -1 });
    await invited(b, "one");
    await invited(b, "two");
    expect(await closeNow(b)).toMatchObject({ ok: true });
    await takesPlan(b.owner.id);
    expect(await technicianSeatUsage(prisma, b.org.id)).toMatchObject({ used: 2, buy: 2, locked: null });
    // Nor does the mark an abandoned invite leaves on an ordinary trial.
    await prisma.foundingTrialEnrolment.deleteMany({ where: { organizationId: b.org.id } });
    await prisma.userInvite.deleteMany({ where: { organizationId: b.org.id } });
    await prisma.featureEntitlement.updateMany({
      where: { workspaceId: b.workspace.id, sku: AddonSku.TECHNICIAN_SEATS },
      data: { active: false, seats: 0, stripePriceId: "trial-seat", stripeSubscriptionId: null },
    });
    await prisma.user.update({ where: { id: b.owner.id }, data: { createdAt: new Date(Date.now() - 20 * DAY) } });
    expect(await technicianSeatUsage(prisma, b.org.id)).toMatchObject({ used: 0, locked: null });
    await technicians(b.org.id, 1);
    expect(await technicianSeatUsage(prisma, b.org.id)).toMatchObject({ used: 1, locked: "free_ended" });
  });

  it("does not let one paid seat free a whole team after a close, and says how many are missing", async () => {
    const b = await business({ endsIn: -1 });
    const pays = { active: true, seats: 1, stripePriceId: "price_x", stripeSubscriptionId: `sub_one_${b.owner.id}` };
    await prisma.featureEntitlement.updateMany({ where: { workspaceId: b.workspace.id }, data: pays });
    await technicians(b.org.id, 3);
    expect(await closeNow(b)).toMatchObject({ ok: true });
    // The seat they pay for is left alone.
    expect(await seatsOn(b.workspace.id)).toMatchObject(pays);
    await takesPlan(b.owner.id);
    expect(await technicianSeatUsage(prisma, b.org.id)).toMatchObject({ purchased: 1, used: 3, buy: 2, buyForInvite: 3, locked: "too_few" });
    await prisma.featureEntitlement.updateMany({ where: { workspaceId: b.workspace.id }, data: { seats: 3 } });
    expect(await technicianSeatUsage(prisma, b.org.id)).toMatchObject({ purchased: 3, buy: 1, buyForInvite: 1, locked: null });
    // Their card fails.
    await prisma.featureEntitlement.updateMany({ where: { workspaceId: b.workspace.id }, data: { active: false } });
    expect(await technicianSeatUsage(prisma, b.org.id)).toMatchObject({ buy: 3, buyForInvite: 4, locked: "not_paid" });
  });

  it("sells enough seats for an invite to be let in, on an ordinary plan too", async () => {
    const b = await business({ enrol: false });
    await prisma.featureEntitlement.updateMany({
      where: { workspaceId: b.workspace.id, sku: AddonSku.TECHNICIAN_SEATS },
      data: { active: true, seats: 1, stripePriceId: "price_x", stripeSubscriptionId: `sub_two_${b.owner.id}` },
    });
    await takesPlan(b.owner.id);
    await technicians(b.org.id, 3);
    const admit = () => prisma.$transaction((tx) => assertTechnicianSeatAvailable(tx, b.org.id));
    await expect(admit()).rejects.toBeInstanceOf(TechnicianSeatLimitReached);
    const { purchased, buy, buyForInvite, locked } = await technicianSeatUsage(prisma, b.org.id);
    // The three already working stay as they were, and one more seat is still one.
    expect({ purchased, buy, buyForInvite, locked }).toEqual({ purchased: 1, buy: 1, buyForInvite: 3, locked: null });
    await prisma.featureEntitlement.updateMany({
      where: { workspaceId: b.workspace.id, sku: AddonSku.TECHNICIAN_SEATS },
      data: { seats: purchased + buyForInvite },
    });
    await expect(admit()).resolves.toBeUndefined();
    expect((await technicianSeatUsage(prisma, b.org.id)).buyForInvite).toBe(0);
  });

  it("runs one seat order per owner at a time", async () => {
    const [a, b] = [`${S}-lock-a`, `${S}-lock-b`];
    const ran: string[] = [];
    const first = await oneSeatOrderAtATime(prisma, a, async () => {
      expect(await oneSeatOrderAtATime(prisma, a, async () => ran.push("same owner"))).toBeNull();
      await oneSeatOrderAtATime(prisma, b, async () => ran.push("another owner"));
      return "first";
    });
    expect(first).toBe("first");
    expect(ran).toEqual(["another owner"]);
    // Free again, also after one that failed.
    await expect(oneSeatOrderAtATime(prisma, a, async () => { throw new Error("card refused"); })).rejects.toThrow("card refused");
    expect(await oneSeatOrderAtATime(prisma, a, async () => "next")).toBe("next");
  });

  it("holds the next seat order while Stripe's answer to the last one is unclear", async () => {
    const owner = `${S}-hold`;
    const fails = (type: string) =>
      oneSeatOrderAtATime(prisma, owner, (hold) => hold.charge(async () => { throw Object.assign(new Error(type), { type }); }));
    // Refused: nothing happened at Stripe, so the next order may start.
    await expect(fails("StripeCardError")).rejects.toThrow("StripeCardError");
    await expect(fails("StripeConnectionError")).rejects.toThrow("StripeConnectionError");
    expect(await oneSeatOrderAtATime(prisma, owner, async () => "too soon")).toBeNull();
    const cacheKey = `seat-order:${owner}`;
    await prisma.idempotencyRecord.update({ where: { cacheKey }, data: { expiresAt: new Date(Date.now() - 1) } });
    expect(await oneSeatOrderAtATime(prisma, owner, async () => "next")).toBe("next");
    expect(await prisma.idempotencyRecord.count({ where: { cacheKey } })).toBe(0);
  });

  it("stops an order whose hold another order has taken, and leaves that hold alone", async () => {
    const owner = `${S}-late`;
    const cacheKey = `seat-order:${owner}`;
    const sold: string[] = [];
    let finishLate!: () => void;
    const told = new Promise<void>((resolve) => (finishLate = resolve));
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    const late = oneSeatOrderAtATime(prisma, owner, async (hold) => {
      started();
      await told;
      await hold.charge(async () => sold.push("late"));
    });
    await running;
    await prisma.idempotencyRecord.update({ where: { cacheKey }, data: { expiresAt: new Date(Date.now() - 1) } });
    await oneSeatOrderAtATime(prisma, owner, async (next) => {
      finishLate();
      await expect(late).rejects.toThrow("took too long");
      expect(await prisma.idempotencyRecord.count({ where: { cacheKey } })).toBe(1);
      await next.charge(async () => sold.push("next"));
    });
    expect(sold).toEqual(["next"]);
  });

  it("lets more owners order at once than there are database connections", async () => {
    const owners = Array.from({ length: 12 }, (_, i) => `${S}-pool-${i}`);
    let waiting = 0;
    let open!: () => void;
    const all = new Promise<void>((resolve) => (open = resolve));
    const answers = await Promise.all(owners.map((owner) =>
      oneSeatOrderAtATime(prisma, owner, async () => {
        if ((waiting += 1) === owners.length) open();
        await all; // Stripe is slow for every one of them
        return prisma.idempotencyRecord.count({ where: { cacheKey: `seat-order:${owner}` } });
      })));
    expect(answers).toEqual(owners.map(() => 1));
  }, 30_000);

  it("asks for no seat when the invite already fits, free or paid", async () => {
    const trial = await business({ endsIn: 20 });
    // Seats they pay for stay on the row while a trial gives them every seat.
    await prisma.featureEntitlement.updateMany({
      where: { workspaceId: trial.workspace.id, sku: AddonSku.TECHNICIAN_SEATS },
      data: { active: true, seats: 1, stripePriceId: "price_x", stripeSubscriptionId: `sub_f_${trial.owner.id}` },
    });
    await technicians(trial.org.id, 1);
    expect(await technicianSeatUsage(prisma, trial.org.id)).toMatchObject({ unlimited: true, used: 1, purchased: 1, buyForInvite: 0 });
  });

  it("gives one buyer one Stripe customer, however many purchases start at once", async () => {
    const b = await business({ endsIn: -1 });
    await prisma.user.update({ where: { id: b.owner.id }, data: { stripeCustomerId: null } });
    let made = 0;
    let open!: () => void;
    const all = new Promise<void>((resolve) => (open = resolve));
    createCustomer.mockImplementation(async () => {
      const id = `cus_${S}_${(made += 1)}`;
      if (made === 3) open();
      await all; // none is saved until all three have looked
      return { id };
    });
    const used = await Promise.all([1, 2, 3].map(() => stripeCustomerFor(b.owner.id, { email: "x@test.local" })));
    expect(made).toBe(3);
    expect(new Set(used).size).toBe(1);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: b.owner.id } })).stripeCustomerId).toBe(used[0]);
  });

  it("does not sell one seat twice to an owner of two businesses, even at the same moment", async () => {
    const b = await business({ endsIn: -1 });
    const second = await prisma.organization.create({ data: { name: `${S}-pool`, ownerId: b.owner.id } });
    await technicians(b.org.id, 1);
    await technicians(second.id, 2);
    expect(await closeNow(b)).toMatchObject({ ok: true });
    await takesPlan(b.owner.id);
    await owes(b.org.id, 3);
    // They buy those three and one to spare.
    await prisma.featureEntitlement.updateMany({
      where: { workspaceId: b.workspace.id },
      data: { active: true, seats: 4, stripePriceId: "price_x", stripeSubscriptionId: `sub_p_${b.owner.id}` },
    });
    expect(await technicianSeatUsage(prisma, b.org.id)).toMatchObject({ purchased: 4, used: 3 });
    const invite = (tx: Prisma.TransactionClient, organizationId: string) =>
      tx.userInvite.create({
        data: { email: `${organizationId}@test.local`, token: `${S}-${organizationId}`, role: "USER", organizationId, createdById: b.owner.id, expiresAt: new Date(Date.now() + DAY) },
      });
    let other: Promise<unknown> = Promise.resolve();
    await prisma.$transaction(async (tx) => {
      await assertTechnicianSeatAvailable(tx, b.org.id);
      other = prisma
        .$transaction(async (also) => {
          await assertTechnicianSeatAvailable(also, second.id);
          await invite(also, second.id);
        })
        .catch((err) => err);
      await someoneWaits(tx);
      await invite(tx, b.org.id);
    });
    expect(await other).toBeInstanceOf(TechnicianSeatLimitReached);
  });

  it("does not close a trial that has run out when a payment lands first", async () => {
    const b = await business({ endsIn: -1 });
    const seen = await view(b.org.id, false);
    let closing: Promise<unknown> = Promise.resolve();
    await prisma.$transaction(async (tx) => {
      await lockUser(tx, b.owner.id);
      closing = applyFounderDecision(prisma, b.org.id, "close", NOW, seen);
      await someoneWaits(tx);
      await tx.user.update({ where: { id: b.owner.id }, data: { subscriptionStatus: "ACTIVE", subscriptionId: "sub_race" } });
    });
    expect(await closing).toMatchObject({ ok: false });
    expect((await seatsOn(b.workspace.id)).active).toBe(true);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: b.owner.id } })).subscriptionStatus).toBe("ACTIVE");
  });

  it("keeps technicians on the free seats to be paid for, and asks for a seat for each", async () => {
    const b = await business({ endsIn: -1 });
    await prisma.user.update({ where: { id: b.owner.id }, data: { createdAt: ago(200) } });
    for (const i of [1, 2, 3]) {
      const tech = await prisma.user.create({ data: { email: `${S}-seat${i}@test.local`, role: "USER", organizationId: b.org.id } });
      made.push(tech.id);
    }
    expect(await closeNow(b)).toMatchObject({ ok: true });
    await prisma.user.update({ where: { id: b.owner.id }, data: { subscriptionStatus: "ACTIVE", subscriptionId: "sub_base" } });
    expect(await isTrialSeatLocked(prisma, b.org.id)).toBe(true);
    expect((await technicianSeatUsage(prisma, b.org.id)).buy).toBe(3);
  });

  it("gives technicians their free seats back when the trial is reopened", async () => {
    const b = await business();
    const tech = await prisma.user.create({ data: { email: `${S}-seatback@test.local`, role: "USER", organizationId: b.org.id } });
    made.push(tech.id);
    await applyFounderDecision(prisma, b.org.id, "close", NOW, await view(b.org.id));
    expect((await seatsOn(b.workspace.id)).active).toBe(false);
    expect(await applyFounderDecision(prisma, b.org.id, "reopen", NOW, await view(b.org.id))).toMatchObject({ ok: true });
    expect(await seatsOn(b.workspace.id)).toMatchObject({ active: true, seats: 999, stripePriceId: COMPLIMENTARY_PRICE_ID });
  });

  it("frees an add-on that was already off to be bought, and does not turn it on when reopened", async () => {
    const b = await business();
    await prisma.featureEntitlement.updateMany({ where: { workspaceId: b.workspace.id }, data: { active: false } });
    await applyFounderDecision(prisma, b.org.id, "close", NOW, await view(b.org.id));
    expect(await seatsOn(b.workspace.id)).toMatchObject({ active: false, stripePriceId: null });
    await applyFounderDecision(prisma, b.org.id, "reopen", NOW, await view(b.org.id));
    expect((await seatsOn(b.workspace.id)).active).toBe(false);
  });

  it("does not close a trial that ran out while it waited its turn", async () => {
    const b = await business({ endsIn: 1 });
    const seen = await view(b.org.id);
    let now = NOW;
    let closing: Promise<unknown> = Promise.resolve();
    await prisma.$transaction(async (tx) => {
      await lockBusiness(tx, b.org.id);
      closing = applyFounderDecision(prisma, b.org.id, "close", () => now, seen);
      await someoneWaits(tx);
      now = new Date(NOW.getTime() + 2 * DAY);
    });
    expect(await closing).toMatchObject({ ok: false });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: b.owner.id } })).subscriptionStatus).toBe("TRIAL");
  });

  it("does not close a trial that was extended since the page was opened", async () => {
    const b = await business({ endsIn: 1 });
    const seen = await view(b.org.id);
    const trialEndsAt = new Date(NOW.getTime() + 10 * DAY);
    await prisma.user.update({ where: { id: b.owner.id }, data: { trialEndsAt } });
    expect(await applyFounderDecision(prisma, b.org.id, "close", NOW, seen)).toMatchObject({ ok: false });
    expect(await prisma.user.findUniqueOrThrow({ where: { id: b.owner.id } })).toMatchObject({ subscriptionStatus: "TRIAL", trialEndsAt });
  });

  it("records one reason for a close, and says which trial it closed", async () => {
    const b = await business({ endsIn: -1 });
    expect(
      await applyFounderDecision(prisma, b.org.id, "close", NOW, { ...(await view(b.org.id, true)) }),
    ).toMatchObject({
      ok: true,
      closed: { ownerId: b.owner.id, startedAt: ago(3), closedAt: NOW, trialEndsAt: ago(1), reason: "ended" },
    });
    const event = await prisma.securityEvent.findFirstOrThrow({
      where: { eventType: FOUNDING_TRIAL_DECISION_EVENT, details: { contains: b.org.id } },
    });
    expect(JSON.parse(event.details!)).toMatchObject({ early: false, ended: true });
  });

  it("closes an account whose missing subscription was saved as empty text", async () => {
    const b = await business({ endsIn: -1 });
    await prisma.user.update({ where: { id: b.owner.id }, data: { subscriptionId: "" } });
    expect(await rowOf(b.org.id)).toMatchObject({ canClose: true });
    expect(await closeNow(b)).toMatchObject({ ok: true });
    // So that a new grant, which looks for none, can be made.
    expect((await prisma.user.findUniqueOrThrow({ where: { id: b.owner.id } })).subscriptionId).toBeNull();

    const early = await business();
    await prisma.user.update({ where: { id: early.owner.id }, data: { subscriptionId: "" } });
    expect(await applyFounderDecision(prisma, early.org.id, "close", NOW, await view(early.org.id))).toMatchObject({ ok: true });
    expect(await rowOf(early.org.id)).toMatchObject({ canReopen: true });
    expect(await applyFounderDecision(prisma, early.org.id, "reopen", NOW, await view(early.org.id))).toMatchObject({ ok: true });
  });

  it("starts emails only for the business the grant named", async () => {
    const b = await business({ endsIn: 15, enrol: false });
    const second = await prisma.organization.create({ data: { name: `${S}-other`, ownerId: b.owner.id } });
    await prisma.subscriptionEvent.create({
      data: { userId: b.owner.id, eventType: "FOUNDING_TRIAL_GRANTED", payload: { organizationId: b.org.id } },
    });
    const listed = (await cohort(prisma, NOW)).notStarted.map((n) => n.organizationId);
    expect(listed).toContain(b.org.id);
    expect(listed).not.toContain(second.id);
    expect(await applyFounderDecision(prisma, second.id, "start", NOW)).toMatchObject({ ok: false });
    expect(await applyFounderDecision(prisma, b.org.id, "start", NOW)).toMatchObject({ ok: true });
  });

  it("changes nothing for a business whose trial is over", async () => {
    const b = await business({ endsIn: -1 });
    for (const decision of ["pause_feedback", "resume_feedback", "extra_week"] as const) {
      expect(await applyFounderDecision(prisma, b.org.id, decision, NOW, await view(b.org.id))).toMatchObject({ ok: false });
    }
  });

  it("counts only jobs set up since the trial started, by the owner or their staff", async () => {
    const [early, late] = [await business({ started: 30 }), await business({ started: 3 })];
    const tech = await prisma.user.create({ data: { email: `${S}-jobs@test.local`, organizationId: late.org.id } });
    made.push(tech.id);
    const job = (userId: string, n: number, days: number) =>
      prisma.inspection.create({
        data: { userId, inspectionNumber: `${S}-${n}`, propertyAddress: "1 Test St", propertyPostcode: "4000", createdAt: ago(days) },
      });
    await job(late.owner.id, 1, 10);
    await job(late.owner.id, 2, 1);
    await job(tech.id, 3, 1);
    await job(early.owner.id, 4, 10);
    const jobsOf = async (organizationId: string) =>
      (await trialRecords(prisma, { openOnly: true, organizationId, take: 1 }))[0].jobs;
    expect(await jobsOf(late.org.id)).toBe(2);
    expect(await jobsOf(early.org.id)).toBe(1);
  });

  it("shows the in-app countdown from 15 days for these businesses only", async () => {
    // 15 calendar days off is up to 16 by the clock, and the email has gone.
    const soon = { trialEndsAt: new Date(Date.now() + 15.4 * DAY) };
    const inside = await business();
    const outside = await business({ enrol: false });
    for (const b of [inside, outside]) await prisma.user.update({ where: { id: b.owner.id }, data: soon });
    expect((await getTrialStatus(inside.owner.id))?.showCountdownBanner).toBe(true);
    expect((await getTrialStatus(outside.owner.id))?.showCountdownBanner).toBe(false);
  });
});
