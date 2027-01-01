/**
 * Runs 1,000 made-up trial businesses through the real Founding Trial programme
 * (lib/founding-trial) on a local database, day by day for the whole trial, and
 * counts where people would get stuck.
 *
 *   createdb ft_sim
 *   DATABASE_URL=postgresql://…@localhost:5432/ft_sim npx prisma migrate deploy
 *   DATABASE_URL=postgresql://…@localhost:5432/ft_sim npx tsx scripts/founding-trial/simulate.ts [businesses] [seed]
 *
 * The people are scripted: some answer every week, some are flat out, some go
 * on leave, some reply to the email instead of pressing the button, some never
 * answer, some have an address that bounces. The mail provider times out, goes
 * down for three days, and the daily run is sometimes late or missed. How often
 * each happens is an ASSUMPTION written below, not measured from customers, so
 * the counts show where the process breaks, not what real response rates will be.
 *
 * "literal" is the rule exactly as first stated, every clock running on its own.
 * It is simulated in memory with the same people and the same faults.
 *
 * No email is sent and Linear is never called: both are replaced by recorders.
 * It takes an empty database of its own (simulation-database.ts) and deletes nothing.
 */

import { PrismaClient } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { fileFeedbackById, fileOutstanding, type FileIssue } from "@/lib/founding-trial/planning";
import { recordTrialFeedback, saveAppFeedback } from "@/lib/founding-trial/feedback";
import { addressMark, feedbackToken, readFeedbackToken } from "@/lib/founding-trial/feedback-link";
import { applyFounderDecision } from "@/lib/founding-trial/enrolment";
import { runFoundingTrialProgramme } from "@/lib/founding-trial/programme";
import { NO_FINAL_WEEK_DAYS_LEFT, calendarDays, localDay } from "@/lib/founding-trial/policy";
import { EmailDeliveryRejected } from "@/lib/email-delivery-errors";
import { assertEmpty, assertSimulationUrl, wholeNumber } from "./simulation-database";

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const COUNT = wholeNumber(process.argv[2], 1000, 1);
const SEED = wholeNumber(process.argv[3], 1, 0);
const FIRST_DAY = Date.UTC(2027, 0, 4);
const TRIAL_DAYS = 90;

/** Same seed, same people and same faults, whichever rules are being run. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---- The people. Shares and habits are assumptions. -----------------------
interface Persona {
  name: string;
  share: number;
  /** Chance of acting on one feedback request they have read. */
  answers: number;
  /** Longest they leave an email before reading it, in days. */
  slow: number;
  via: "button" | "reply" | "app";
  subscribes: number;
}
const PERSONAS: Persona[] = [
  { name: "keen", share: 0.25, answers: 0.85, slow: 1, via: "button", subscribes: 0.6 },
  { name: "flat out", share: 0.28, answers: 0.3, slow: 4, via: "button", subscribes: 0.4 },
  { name: "replies by email", share: 0.1, answers: 0.6, slow: 2, via: "reply", subscribes: 0.45 },
  { name: "uses the app form", share: 0.07, answers: 0.7, slow: 2, via: "app", subscribes: 0.5 },
  { name: "on leave for a month", share: 0.05, answers: 0.7, slow: 2, via: "button", subscribes: 0.4 },
  { name: "works, never answers", share: 0.12, answers: 0, slow: 3, via: "button", subscribes: 0.35 },
  { name: "gone", share: 0.1, answers: 0, slow: 3, via: "button", subscribes: 0 },
  { name: "address bounces", share: 0.03, answers: 0.6, slow: 1, via: "button", subscribes: 0.2 },
];
const ZONES = ["Australia/Brisbane", "Australia/Sydney", "Australia/Perth", "Australia/Adelaide", "Pacific/Auckland"];

interface Business {
  i: number;
  persona: Persona;
  zone: string;
  startedAt: number;
  endsAt: number;
  leaveFrom: number;
  random: () => number;
  /** What they do later, soonest first. */
  plans: Array<{ at: number; act: "answer" | "founder_adds" | "app" | "subscribe" }>;
  mails: Array<{ at: number; arrived: boolean; type: string; daysLeft: number }>;
  answersAt: number[];
  subscribedAt: number | null;
  closedAt: number | null;
  readyAt: number | null;
}

function people(): Business[] {
  const out: Business[] = [];
  for (let i = 0; i < COUNT; i++) {
    const random = rng(SEED * 100_003 + i);
    let pick = random();
    const persona = PERSONAS.find((p) => (pick -= p.share) < 0) ?? PERSONAS[0];
    const startedAt = FIRST_DAY + Math.floor(random() * 7) * DAY + Math.floor(random() * 24 * 60) * 60_000;
    out.push({
      i,
      persona,
      zone: ZONES[i % ZONES.length],
      startedAt,
      endsAt: startedAt + TRIAL_DAYS * DAY,
      leaveFrom: persona.name.startsWith("on leave") ? startedAt + (5 + random() * 45) * DAY : Infinity,
      random,
      plans: [],
      mails: [],
      answersAt: [],
      subscribedAt: null,
      closedAt: null,
      readyAt: null,
    });
  }
  return out;
}

const onLeave = (b: Business, at: number) => at >= b.leaveFrom && at < b.leaveFrom + 30 * DAY;

/** An email landed: decide what this person does about it, and when. */
function read(b: Business, at: number, type: string, daysLeft: number) {
  // Same draws for every email, so both rule sets meet the same person.
  const [willAct, delay, wantsToSubscribe] = [b.random(), b.random(), b.random()];
  let when = at + (0.05 + delay * b.persona.slow) * DAY;
  if (onLeave(b, when)) when = b.leaveFrom + 30 * DAY + delay * DAY;
  if (type.startsWith("end_")) {
    // Their appetite to pay is spread over the six notices, later ones stronger.
    const pull = { 15: 0.1, 10: 0.12, 5: 0.18, 3: 0.2, 2: 0.2, 1: 0.35 }[Number(type.slice(4))] ?? 0;
    if (wantsToSubscribe < b.persona.subscribes * pull) b.plans.push({ at: when, act: "subscribe" });
    return;
  }
  // The harder asks get a little more attention; nobody answers twice at once.
  const push = type === "final_week" || type === "final_nudge" ? 1.25 : type === "reminder" ? 1.1 : 1;
  if (willAct >= b.persona.answers * push || b.plans.some((p) => p.act !== "subscribe")) return;
  b.plans.push({
    at: b.persona.via === "reply" ? when + DAY : when,
    act: b.persona.via === "reply" ? "founder_adds" : b.persona.via === "app" ? "app" : "answer",
  });
  void daysLeft;
}

// ---- The faults. ----------------------------------------------------------
type Outcome = "ok" | "timeout_lost" | "timeout_arrived" | "refused";
interface Weather {
  runs: number[];
  mail(b: Business, at: number): Outcome;
}
function weather(): Weather {
  const random = rng(SEED * 7 + 11);
  const outageFrom = FIRST_DAY + 40 * DAY;
  const runs: number[] = [];
  for (let d = 0; d < TRIAL_DAYS + 9; d++) {
    const slot = FIRST_DAY + d * DAY + 22 * HOUR;
    const luck = random();
    if (luck < 0.02) continue; // The run never happened.
    runs.push(slot + (luck < 0.1 ? 11 * 60_000 + random() * 2.5 * HOUR : 11 * 60_000));
  }
  return {
    runs,
    mail(b, at) {
      if (b.persona.name === "address bounces") return "refused";
      if (at >= outageFrom && at < outageFrom + 3 * DAY) return "refused";
      const luck = rng(SEED * 31 + b.i * 7919 + Math.floor(at / DAY) * 13 + b.mails.length)();
      return luck < 0.004 ? "timeout_lost" : luck < 0.008 ? "timeout_arrived" : "ok";
    },
  };
}

// ---- The two sets of rules. -----------------------------------------------
interface System {
  setUp(all: Business[]): Promise<void>;
  /** One daily run. Sends through `post`, which tells it what happened. */
  run(now: number, all: Business[], post: Post): Promise<void>;
  answer(b: Business, at: number, how: Business["plans"][number]["act"]): Promise<void>;
  subscribe(b: Business, at: number): Promise<void>;
  filed(): Promise<{ given: number; filed: number }>;
}
type Post = (b: Business, at: number, type: string, daysLeft: number) => Outcome;

/** Every rule on its own clock from the day the trial started, as first stated. */
class Literal implements System {
  private asked = new Map<number, Set<string>>();
  async setUp(all: Business[]) {
    for (const b of all) this.asked.set(b.i, new Set());
  }
  async run(now: number, all: Business[], post: Post) {
    for (const b of all) {
      if (b.subscribedAt || b.closedAt || now < b.startedAt || now >= b.endsAt) continue;
      const done = this.asked.get(b.i)!;
      const once = (key: string, type: string, left = 0) => {
        if (done.has(key)) return;
        done.add(key);
        post(b, now, type, left);
      };
      const left = Math.ceil((b.endsAt - now) / DAY);
      for (const n of [15, 10, 5, 3, 2, 1]) if (left === n) once(`end${n}`, `end_${n}`, left);
      const day = Math.floor((now - b.startedAt) / DAY);
      if (day > 0 && day % 7 === 0) once(`week${day}`, "weekly");
      const last = b.answersAt.at(-1) ?? b.startedAt;
      const silent = Math.floor((now - last) / DAY);
      if (silent >= 14) once(`remind${last}`, "reminder");
      if (silent >= 28) {
        once(`final${last}`, "final_week");
        if (silent >= 35) {
          b.readyAt = now;
          b.closedAt = now;
        }
      }
    }
  }
  async answer() {}
  async subscribe() {}
  async filed() {
    return { given: 0, filed: 0 };
  }
}

class Real implements System {
  private ids = new Map<number, { org: string; owner: string; enrolment: string }>();
  private byEmail = new Map<string, Business>();
  private filedIds = new Set<string>();
  private linearDown = false;
  private readonly file: FileIssue = async ({ id }) => {
    if (this.linearDown) throw new Error("Linear API 503");
    if (this.filedIds.has(id)) throw new Error("duplicate issue");
    this.filedIds.add(id);
    return { id, identifier: `RA-${this.filedIds.size}`, url: `https://linear.example/${id}` };
  };

  async setUp(all: Business[]) {
    const tag = (b: Business) => `sim-${b.i}`;
    await prisma.user.createMany({
      data: all.map((b) => ({
        id: `${tag(b)}-u`,
        email: `${tag(b)}@sim.test`,
        name: `Person ${b.i}`,
        role: "ADMIN" as const,
        subscriptionStatus: "TRIAL" as const,
        trialEndsAt: new Date(b.endsAt),
        creditsRemaining: 999,
      })),
    });
    await prisma.organization.createMany({
      data: all.map((b) => ({ id: `${tag(b)}-o`, name: `Made-up Restoration ${b.i}`, ownerId: `${tag(b)}-u`, timezone: b.zone })),
    });
    await prisma.foundingTrialEnrolment.createMany({
      data: all.map((b) => ({ id: `${tag(b)}-e`, organizationId: `${tag(b)}-o`, startedAt: new Date(b.startedAt) })),
    });
    for (const b of all) {
      this.ids.set(b.i, { org: `${tag(b)}-o`, owner: `${tag(b)}-u`, enrolment: `${tag(b)}-e` });
      this.byEmail.set(`${tag(b)}@sim.test`, b);
    }
  }

  async run(now: number, _all: Business[], post: Post) {
    const at = new Date(now);
    const programme = async (at: Date, owedSince?: Date) => {
      const wallClock = new Date();
      await runFoundingTrialProgramme({
        db: prisma as PrismaClient,
        now: at,
        owedSince,
        send: async (mail) => {
          const b = this.byEmail.get(mail.to)!;
          const outcome = post(b, at.getTime(), typeOf(mail.subject), calendarDays(at, new Date(b.endsAt), b.zone));
          if (outcome === "refused") throw new EmailDeliveryRejected("550 refused");
          if (outcome !== "ok") throw new Error("socket timeout");
          return { data: { id: `m-${at.getTime()}-${b.i}` } };
        },
      });
      // The ledger stamps the wall clock; put its rows on the simulated day.
      await prisma.$executeRaw`UPDATE "OutboundEmailDelivery" SET "updatedAt" = ${at} WHERE "updatedAt" BETWEEN ${wallClock} AND ${new Date()}`;
    };
    await programme(at);
    // The hourly job, which tries a last chance that did not go. One hour stands for all.
    await programme(new Date(now + HOUR), at);
    this.linearDown = Math.floor((now - FIRST_DAY) / DAY) % 30 < 2;
    await fileOutstanding(prisma as PrismaClient, this.file);
    const ready = await prisma.foundingTrialEnrolment.findMany({
      where: { readyToCloseAt: { not: null }, closedAt: null },
      select: { id: true, updatedAt: true },
    });
    const waiting = new Map(ready.map((r) => [r.id, r.updatedAt]));
    for (const [i, { enrolment, org }] of this.ids) {
      const b = _all[i];
      const seen = waiting.get(enrolment);
      if (!seen || b.subscribedAt) continue;
      b.readyAt ??= now;
      // The founder looks two days later and closes, having rung first.
      if (now - b.readyAt >= 2 * DAY) {
        const closed = await applyFounderDecision(prisma as PrismaClient, org, "close", at, {
          early: false,
          ended: false,
          seenEndsAt: new Date(b.endsAt).toISOString(),
          seenFeedbackAt: b.answersAt.length ? new Date(b.answersAt.at(-1)!).toISOString() : null,
          seenUpdatedAt: seen.toISOString(),
          seenOwnerEmail: `sim-${b.i}@sim.test`,
        });
        if (closed.ok) b.closedAt = now;
      }
    }
  }

  async answer(b: Business, at: number, how: Business["plans"][number]["act"]) {
    const { enrolment, owner, org } = this.ids.get(b.i)!;
    const text = b.random() < 0.5 ? `Made-up request ${b.i}-${at}` : "";
    let id: string;
    if (how === "app") {
      const made = await saveAppFeedback(prisma as PrismaClient, {
        userId: owner,
        organizationIds: [org],
        rating: 4,
        whatDoing: null,
        whatHappened: text,
        page: null,
        now: new Date(at),
      });
      id = made.id;
    } else {
      const recorded = await recordTrialFeedback(prisma as PrismaClient, {
        ...readFeedbackToken(feedbackToken({ enrolmentId: enrolment, startedAt: new Date(b.startedAt), sentTo: addressMark(`sim-${b.i}@sim.test`) }))!,
        answer: b.random() < 0.2 ? "bad" : "ok",
        text,
        now: new Date(at),
      });
      if (!recorded.ok) throw new Error(`feedback refused: ${recorded.reason}`);
      id = recorded.feedbackId;
    }
    const error = console.error;
    console.error = () => {};
    await fileFeedbackById(prisma as PrismaClient, id, this.file);
    console.error = error;
  }

  async subscribe(b: Business) {
    await prisma.user.update({
      where: { id: this.ids.get(b.i)!.owner },
      data: { subscriptionStatus: "ACTIVE", subscriptionId: `sub_sim_${b.i}` },
    });
  }

  async filed() {
    const given = await prisma.feedback.count({
      where: { OR: [{ whatHappened: { not: null } }, { rating: { lte: 2 } }] },
    });
    return { given, filed: this.filedIds.size };
  }
}

function typeOf(subject: string): string {
  if (/trial ends (today|tomorrow)/.test(subject)) return "end_1";
  const days = /trial ends in (\d+) days/.exec(subject);
  if (days) return `end_${[2, 3, 5, 10, 15].find((n) => n >= Number(days[1]))}`;
  if (subject.startsWith("How did")) return "weekly";
  if (subject.startsWith("We have not")) return "reminder";
  if (subject.startsWith("Is something")) return "weekly_after_reminder";
  if (subject.startsWith("Do you want")) return "final_week";
  if (subject.startsWith("Your extra week")) return "final_nudge";
  throw new Error(`Unknown subject: ${subject}`);
}

// ---- One whole trial for everyone. ----------------------------------------
async function simulate(system: System): Promise<Business[]> {
  const all = people();
  const sky = weather();
  await system.setUp(all);
  let from = FIRST_DAY;
  for (const now of sky.runs) {
    // Everything people did since the last run, in the order they did it.
    const acts = all
      .flatMap((b) => b.plans.filter((p) => p.at >= from && p.at < now).map((p) => ({ b, p })))
      .sort((x, y) => x.p.at - y.p.at);
    for (const { b, p } of acts) {
      b.plans = b.plans.filter((q) => q !== p);
      if (b.subscribedAt || b.closedAt || p.at >= b.endsAt) continue;
      if (p.act === "subscribe") {
        b.subscribedAt = p.at;
        await system.subscribe(b, p.at);
      } else {
        await system.answer(b, p.at, p.act);
        b.answersAt.push(p.at);
        b.readyAt = null;
      }
    }
    from = now;
    await system.run(now, all, (b, at, type, daysLeft) => {
      const outcome = sky.mail(b, at);
      const arrived = outcome === "ok" || outcome === "timeout_arrived";
      b.mails.push({ at, arrived, type, daysLeft });
      if (arrived) read(b, at, type, daysLeft);
      return outcome;
    });
  }
  return all;
}

// ---- Where people would get stuck. ----------------------------------------
function stickingPoints(all: Business[]) {
  const count: Record<string, number> = {
    "two or more emails on one day": 0,
    "asked for feedback at the weekend": 0,
    "asked again within 3 days of giving feedback": 0,
    "two emails within 2 days, one a feedback request": 0,
    "queued to close without ever getting the extra-week email": 0,
    "queued to close though feedback came in the 14 days before": 0,
    "reached the end without a last-chance email": 0,
    "last chance arrived under 12 hours before the end": 0,
    "missed the 15-day notice altogether": 0,
    "missed the 10, 5, 3 or 2-day notice altogether": 0,
    "chased for feedback in the last 3 days": 0,
    "extra week running into the end-of-trial countdown": 0,
    "closed as due within two weeks of the reminder": 0,
  };
  const add = (k: keyof typeof count) => void count[k]++;
  for (const b of all) {
    const got = b.mails.filter((m) => m.arrived);
    const asks = got.filter((m) => !m.type.startsWith("end_"));
    const day = (at: number) => localDay(new Date(at), b.zone);
    const perDay = new Map<number, number>();
    for (const m of got) perDay.set(day(m.at), (perDay.get(day(m.at)) ?? 0) + 1);
    for (const n of perDay.values()) if (n > 1) add("two or more emails on one day");
    for (const m of asks) {
      if ([0, 6].includes((day(m.at) + 4) % 7)) add("asked for feedback at the weekend");
      if (b.answersAt.some((a) => a < m.at && m.at - a < 3 * DAY)) add("asked again within 3 days of giving feedback");
      if (got.some((o) => o !== m && day(m.at) - day(o.at) === 1)) add("two emails within 2 days, one a feedback request");
      const left = calendarDays(new Date(m.at), new Date(b.endsAt), b.zone);
      if (left <= 3) add("chased for feedback in the last 3 days");
      if (m.type === "final_week" && left <= 22) add("extra week running into the end-of-trial countdown");
    }
    if (b.readyAt) {
      const lastAnswer = b.answersAt.filter((a) => a < b.readyAt!).at(-1) ?? 0;
      // Too near the end for an extra week, the founder is asked to decide instead.
      const roomForExtraWeek = calendarDays(new Date(b.readyAt), new Date(b.endsAt), b.zone) > NO_FINAL_WEEK_DAYS_LEFT;
      if (roomForExtraWeek && !got.some((m) => m.type === "final_week" && m.at > lastAnswer && m.at < b.readyAt!)) {
        add("queued to close without ever getting the extra-week email");
      }
      if (b.readyAt - lastAnswer < 14 * DAY) add("queued to close though feedback came in the 14 days before");
    }
    const reminded = got.filter((m) => m.type === "reminder").at(-1);
    if (b.closedAt && reminded && day(b.closedAt) - day(reminded.at) < 14) {
      add("closed as due within two weeks of the reminder");
    }
    const stayed = !b.subscribedAt && !b.closedAt;
    // A bouncing address cannot be emailed by anyone; the founder page flags it.
    if (stayed && b.persona.name !== "address bounces") {
      const last = got.find((m) => m.type === "end_1");
      if (!last) add("reached the end without a last-chance email");
      else if (b.endsAt - last.at < 12 * HOUR) add("last chance arrived under 12 hours before the end");
      if (!got.some((m) => m.type.startsWith("end_") && m.daysLeft >= 11)) add("missed the 15-day notice altogether");
      // A day the run was missed is made up the next, inside the same window.
      for (const [from, to] of [[10, 6], [5, 4], [3, 3], [2, 2]]) {
        if (!got.some((m) => m.type.startsWith("end_") && m.daysLeft <= from && m.daysLeft >= to)) {
          add("missed the 10, 5, 3 or 2-day notice altogether");
        }
      }
    }
  }
  return count;
}

function summary(all: Business[]) {
  const mails = all.reduce((n, b) => n + b.mails.filter((m) => m.arrived).length, 0);
  const closed = all.filter((b) => b.closedAt).length;
  return {
    businesses: all.length,
    "emails per business": +(mails / all.length).toFixed(1),
    "businesses that gave feedback": all.filter((b) => b.answersAt.length).length,
    "pieces of feedback": all.reduce((n, b) => n + b.answersAt.length, 0),
    subscribed: all.filter((b) => b.subscribedAt).length,
    "queued for a close decision": all.filter((b) => b.readyAt).length,
    closed,
  };
}

async function main() {
  assertSimulationUrl(process.env.DATABASE_URL);
  await assertEmpty(prisma as PrismaClient);
  const literal = await simulate(new Literal());
  const real = new Real();
  const started = Date.now();
  const built = await simulate(real);
  const [a, b] = [stickingPoints(literal), stickingPoints(built)];
  console.table(Object.fromEntries(Object.keys(a).map((k) => [k, { literal: a[k], built: b[k] }])));
  const total = (c: Record<string, number>) => Object.values(c).reduce((x, y) => x + y, 0);
  console.log(`TOTAL sticking points: literal ${total(a)}, built ${total(b)}`);
  const [sa, sb] = [summary(literal), summary(built)] as Array<Record<string, number>>;
  console.table(Object.fromEntries(Object.keys(sa).map((k) => [k, { literal: sa[k], built: sb[k] }])));
  const funnel = await real.filed();
  console.log("Planning funnel:", funnel);
  // One line for adding up shards that ran side by side on their own databases.
  console.log(`SHARD ${JSON.stringify({ points: { literal: a, built: b }, summary: { literal: sa, built: sb }, funnel })}`);
  const worst = built.filter((x) => stickingPoints([x]) && total(stickingPoints([x])) > 0).slice(0, 6);
  for (const x of worst) {
    console.log(
      `#${x.i} ${x.persona.name} ${x.zone}:`,
      Object.entries(stickingPoints([x])).filter(([, n]) => n).map(([k]) => k).join("; "),
      "|", x.mails.map((m) => `d${Math.floor((m.at - x.startedAt) / DAY)} ${m.type}${m.arrived ? "" : " LOST"}`).join(", "),
    );
  }
  console.log(`${Math.round((Date.now() - started) / 1000)}s`);
  await prisma.$disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
