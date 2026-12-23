/**
 * The Founding Trial programme on a migrated Postgres: what is sent, what a
 * failed send may not cause, the founder's decisions, and the way to Linear.
 * Runs only when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AddonSku } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { COMPLIMENTARY_PRICE_ID } from "@/lib/billing/founding-trial-grant";
import { EmailDeliveryNotAttempted, EmailDeliveryRejected } from "@/lib/email-delivery-errors";
import { getTrialStatus } from "@/lib/trial-handling";
import { cohort } from "../cohort";
import { mailKind, type OutgoingMail } from "../delivery";
import { applyFounderDecision, enrolWithGrant } from "../enrolment";
import { UNUSED_TEXT } from "../answers";
import { recordTrialFeedback, setTrialEmails } from "../feedback";
import { feedbackKey } from "../policy";
import { fileFeedbackById, fileOutstanding } from "../planning";
import { runFoundingTrialProgramme, saveIfStillSilent } from "../programme";
import { lockBusiness, trialRecords } from "../records";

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
async function run(to: string, now = NOW, reply?: () => { data: { id: string } }) {
  const sent: OutgoingMail[] = [];
  const result = await runFoundingTrialProgramme({
    db: prisma,
    now,
    send: async (mail) => {
      if (mail.to === to) {
        sent.push(mail);
        if (reply) return reply();
      }
      return { data: { id: `m-${Math.random()}` } };
    },
  });
  return { sent, result };
}

/** What the founder would see now, closing before every reminder has gone. */
async function view(organizationId: string, early = true) {
  const row = (await cohort(prisma, NOW)).trials.find((t) => t.organizationId === organizationId)!;
  return { early, seenFeedbackAt: row.lastFeedbackAt, seenStartedAt: row.startedAt };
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
    await prisma.outboundEmailDelivery.deleteMany({ where: { kind: { in: enrolments.map((e) => mailKind(e.id)) } } });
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
    await prisma.feedback.create({ data: { userId: tech.id, organizationId: b.org.id, whatHappened: "", createdAt: ago(1) } });
    expect((await run(b.owner.email)).sent[0]?.subject).toBe("How did RestoreAssist go this week?");
    const c = await business({ started: 9 });
    await prisma.user.update({ where: { id: tech.id }, data: { organizationId: c.org.id } });
    await prisma.feedback.create({ data: { userId: tech.id, organizationId: c.org.id, rating: 4, createdAt: ago(1) } });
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
    expect(await applyFounderDecision(prisma, b.org.id, "reopen", later)).toMatchObject({ ok: true });
    expect(await owner()).toMatchObject({
      subscriptionStatus: "TRIAL",
      creditsRemaining: 700,
      trialEndsAt: new Date(NOW.getTime() + 42 * DAY),
    });
    expect(await addon()).toMatchObject({ active: true, stripePriceId: COMPLIMENTARY_PRICE_ID });
  });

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
    const seenStartedAt = ago(40).toISOString();
    const close = (seen: { early: boolean; seenFeedbackAt: string | null }) =>
      applyFounderDecision(prisma, b.org.id, "close", NOW, { ...seen, seenStartedAt });
    expect(await applyFounderDecision(prisma, b.org.id, "close", NOW)).toMatchObject({ ok: false });
    expect(await close({ early: false, seenFeedbackAt: null })).toMatchObject({ ok: false });

    await prisma.foundingTrialEnrolment.update({ where: { id: b.enrolmentId }, data: { readyToCloseAt: ago(1) } });
    // Given inside the app, which leaves the mark until the next daily run.
    await prisma.feedback.create({ data: { userId: b.owner.id, organizationId: b.org.id, whatHappened: "Going well", createdAt: ago(0.1) } });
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
    await prisma.foundingTrialEnrolment.update({ where: { id: b.enrolmentId }, data: { readyToCloseAt: ago(1) } });
    expect(
      await applyFounderDecision(prisma, b.org.id, "close", NOW, await view(b.org.id, false)),
    ).toMatchObject({ ok: true });
  });

  it("does not reopen over lifetime access given since", async () => {
    const b = await business();
    await applyFounderDecision(prisma, b.org.id, "close", NOW, await view(b.org.id));
    await prisma.user.update({ where: { id: b.owner.id }, data: { lifetimeAccess: true } });
    expect(await applyFounderDecision(prisma, b.org.id, "reopen", NOW)).toMatchObject({ ok: false });
    expect(await prisma.user.findUniqueOrThrow({ where: { id: b.owner.id } })).toMatchObject({
      subscriptionStatus: "EXPIRED",
      lifetimeAccess: true,
    });
  });

  it("files the rest when Linear refuses one request", async () => {
    const b = await business();
    const at = (hours: number) => new Date(NOW.getTime() - hours * 60 * 60 * 1000);
    for (const [text, hours] of [["Refused by Linear", 3], ["Second request", 2], ["Third request", 1]] as const) {
      await prisma.feedback.create({ data: { userId: b.owner.id, organizationId: b.org.id, whatHappened: text, createdAt: at(hours) } });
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
    await prisma.feedback.create({
      data: { userId: tech.id, organizationId: was.org.id, whatHappened: "Before the move", createdAt: ago(1) },
    });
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
    expect(await applyFounderDecision(prisma, b.org.id, "reopen", NOW)).toMatchObject({ ok: true });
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
    await setTrialEmails(prisma, b.enrolmentId, false, NOW);
    expect((await run(b.owner.email)).sent).toEqual([]);
    expect(await enrolmentOf(b.enrolmentId)).toMatchObject({ emailsStoppedAt: NOW, readyToCloseAt: null });
    expect((await cohort(prisma, NOW)).trials.find((t) => t.organizationId === b.org.id)?.state).toBe("emails_off");
    // A new grant does not undo what they asked for.
    await prisma.$transaction((tx) => enrolWithGrant(tx, b.org.id, { outcome: "extended" }, NOW));
    expect((await run(b.owner.email)).sent).toEqual([]);

    await setTrialEmails(prisma, b.enrolmentId, true, NOW);
    expect(await enrolmentOf(b.enrolmentId)).toMatchObject({ emailsStoppedAt: null, silenceResetAt: NOW });
    expect((await run(b.owner.email)).sent).toHaveLength(1);
  });

  it("lets staff give the extra week when we cannot say its email arrived", async () => {
    const b = await business({ started: 40 });
    const key = feedbackKey(ago(40), "final_week");
    for (const k of [key, `${key}#2`]) await mailedEarlier(b.enrolmentId, k, ago(5));
    await prisma.outboundEmailDelivery.updateMany({ where: { kind: mailKind(b.enrolmentId) }, data: { status: "AMBIGUOUS" } });
    await run(b.owner.email);
    expect(await enrolmentOf(b.enrolmentId)).toMatchObject({ finalWeekUntil: null, readyToCloseAt: null });
    expect((await cohort(prisma, NOW)).trials.find((t) => t.organizationId === b.org.id)).toMatchObject({
      state: "email_problem",
      mayGiveExtraWeek: true,
    });
    expect(await applyFounderDecision(prisma, b.org.id, "extra_week", NOW)).toMatchObject({ ok: true });
    const later = new Date(NOW.getTime() + 8 * DAY);
    await run(b.owner.email, later);
    expect((await enrolmentOf(b.enrolmentId)).readyToCloseAt).toEqual(later);
    const fresh = await business();
    expect(await applyFounderDecision(prisma, fresh.org.id, "extra_week", NOW)).toMatchObject({ ok: false });
  });

  it("files a request however many 'haven't used it' answers came first", async () => {
    const b = await business({ started: 60 });
    await prisma.feedback.createMany({
      data: Array.from({ length: 210 }, () => ({
        userId: b.owner.id, organizationId: b.org.id, whatDoing: UNUSED_TEXT, whatHappened: " ", createdAt: ago(50),
      })),
    });
    const asked = await prisma.feedback.create({
      // Older than a month, and still owed.
      data: { userId: b.owner.id, organizationId: b.org.id, whatHappened: "Add a map", createdAt: ago(45) },
    });
    const titles: string[] = [];
    await fileOutstanding(prisma, async ({ id, title }) => {
      titles.push(title);
      return { id, identifier: "RA-5", url: "https://linear.example/RA-5" };
    });
    expect(titles.filter((t) => t.includes("Add a map"))).toHaveLength(1);
    expect(await prisma.feedbackPlanningTicket.findUniqueOrThrow({ where: { feedbackId: asked.id } })).toMatchObject({ linearIdentifier: "RA-5" });
    expect(await prisma.feedbackPlanningTicket.count({ where: { organizationId: b.org.id } })).toBe(1);
  });

  it("files only what was said about the trial, not before it or long after", async () => {
    const b = await business({ started: 80 });
    await prisma.user.update({ where: { id: b.owner.id }, data: { subscriptionStatus: "ACTIVE", trialEndsAt: ago(40) } });
    const say = (whatHappened: string, createdAt: Date) =>
      prisma.feedback.create({ data: { userId: b.owner.id, organizationId: b.org.id, whatHappened, createdAt } });
    const [before, during, after] = [await say("Before", ago(81)), await say("During", ago(50)), await say("Long after", ago(5))];
    const file = async ({ id }: { id: string }) => ({ id, identifier: "RA-6", url: "https://linear.example/RA-6" });
    for (const f of [before, during, after]) await fileFeedbackById(prisma, f.id, file);
    await fileOutstanding(prisma, file);
    const filed = await prisma.feedbackPlanningTicket.findMany({ where: { organizationId: b.org.id }, select: { feedbackId: true } });
    expect(filed.map((t) => t.feedbackId)).toEqual([during.id]);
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
      await new Promise((r) => setTimeout(r, 300));
      await tx.feedback.create({ data: { userId: b.owner.id, organizationId: b.org.id, whatHappened: "Wait", createdAt: ago(0.01) } });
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
      expect(await applyFounderDecision(prisma, b.org.id, decision, NOW)).toMatchObject({ ok: false });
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
