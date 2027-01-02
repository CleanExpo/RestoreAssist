/**
 * RA-7721 review r2 — runFoundingTrialGrant end to end on a migrated Postgres.
 *
 * The unit suites model Prisma; this runs it, through the whole orchestration
 * (ABR check, Stripe checks, locked write transaction, add-ons + base plan):
 *   - an ABR-verified business gets every add-on free and a 90-day TRIAL;
 *   - a second transaction that swaps the ABN and fails the ABR lookup while
 *     the grant is running makes it write nothing. That transaction holds its
 *     row locks, uncommitted, before the grant starts and commits while the
 *     grant waits on them: only the grant's SELECT ... FOR UPDATE makes the
 *     grant see the change. Without it the grant reads the old committed ABN
 *     and commits the grant to a business ABR no longer confirms;
 *   - a longer trial is not shortened;
 *   - a firm paying for the base plan through Stripe keeps its row untouched.
 *
 * Runs only when DATABASE_URL is set (CI Unit Tests against a migrated
 * database, or locally against a migrated local Postgres).
 */
import { afterAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { AddonSku } from "@prisma/client";
import {
  COMPLIMENTARY_PRICE_ID,
  FoundingTrialGrantError,
  FOUNDING_TRIAL_REPORT_CREDITS,
  foundingTrialAddonBlock,
  foundingTrialCurrentState,
  foundingTrialGrantInProgress,
  ownerHasFoundingTrial,
  runFoundingTrialGrant,
  type BillingReader,
} from "../founding-trial-grant";

if (process.env.RELEASE_DB_PROFILE === "1" && !process.env.DATABASE_URL) {
  throw new Error("RELEASE_DB_PROFILE requires DATABASE_URL; founding trial may not skip");
}

const HAS_DB = !!process.env.DATABASE_URL;
const S = `ra7721r-${Date.now().toString(36)}`;
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-09-28T00:00:00.000Z");
const TRIAL_END = new Date(NOW.getTime() + 90 * DAY);

/** Stripe with no add-on billing anywhere. */
const noBilling = {
  checkout: { sessions: { list: () => (async function* () {})() } },
  subscriptions: {
    list: () => (async function* () {})(),
    retrieve: async () => ({ status: "active" }),
  },
} as unknown as BillingReader;

let seq = 0;
/** A distinct 11-digit ABN per business (Organization.abn is unique). */
function abnFor(): string {
  seq += 1;
  const n = (Date.now() % 1_000_000_000) * 100 + seq;
  return `9${String(n).padStart(10, "0").slice(-10)}`;
}

const created: Array<{ ownerId: string; organizationId: string; workspaceId: string }> = [];

async function business(owner: Record<string, unknown> = {}) {
  const tag = `${S}-${created.length}`;
  const abn = abnFor();
  const u = await prisma.user.create({
    data: {
      email: `${tag}-owner@test.local`,
      role: "ADMIN",
      subscriptionStatus: "EXPIRED",
      trialEndsAt: new Date(NOW.getTime() - 13 * DAY),
      creditsRemaining: 0,
      ...owner,
    },
  });
  const org = await prisma.organization.create({
    data: { name: `${tag}-org`, ownerId: u.id, abn },
  });
  await prisma.hydrationJob.create({
    data: {
      organizationId: org.id,
      kind: "ABR",
      status: "READY",
      payload: { abn, status: "ACTIVE", legalName: `${tag} PTY LTD`, tradingNames: [] },
      completedAt: new Date(),
    },
  });
  const ws = await prisma.workspace.create({
    data: { name: `${tag}-ws`, slug: `${tag}-ws`, ownerId: u.id, status: "READY" },
  });
  const b = { ownerId: u.id, organizationId: org.id, workspaceId: ws.id, abn };
  created.push(b);
  return b;
}

const grant = (organizationId: string) =>
  runFoundingTrialGrant({
    db: prisma as unknown as PrismaClient,
    stripe: noBilling,
    organizationId,
    apply: true,
    now: NOW,
    sleep: async () => {},
  });

const ownerRow = (id: string) =>
  prisma.user.findUniqueOrThrow({
    where: { id },
    select: { subscriptionStatus: true, trialEndsAt: true, creditsRemaining: true, subscriptionId: true },
  });

describe.skipIf(!HAS_DB)("runFoundingTrialGrant on a real database (RA-7721 r2)", () => {
  afterAll(async () => {
    for (const b of created) {
      await prisma.featureEntitlement.deleteMany({ where: { workspaceId: b.workspaceId } }).catch(() => {});
      await prisma.workspace.delete({ where: { id: b.workspaceId } }).catch(() => {});
      await prisma.hydrationJob.deleteMany({ where: { organizationId: b.organizationId } }).catch(() => {});
      await prisma.organization.delete({ where: { id: b.organizationId } }).catch(() => {});
      await prisma.user.delete({ where: { id: b.ownerId } }).catch(() => {});
    }
  });

  it("an ABR-verified business gets every add-on free and the base plan to 90 days", async () => {
    const b = await business();
    const out = await grant(b.organizationId);
    expect(out.status).toBe("granted");
    const rows = await prisma.featureEntitlement.findMany({ where: { workspaceId: b.workspaceId } });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.active && r.stripePriceId === COMPLIMENTARY_PRICE_ID)).toBe(true);
    expect(await ownerRow(b.ownerId)).toEqual({
      subscriptionStatus: "TRIAL",
      trialEndsAt: TRIAL_END,
      creditsRemaining: FOUNDING_TRIAL_REPORT_CREDITS,
      subscriptionId: null,
    });
  });

  /**
   * Run the grant while another connection holds `change` uncommitted, then
   * commit it once the grant has reached its write transaction.
   */
  async function grantDuring(
    change: (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0], orgId: string) => Promise<void>,
    owner: Record<string, unknown> = {},
  ) {
    const b = await business(owner);
    const before = await ownerRow(b.ownerId);
    let releaseWriter!: () => void;
    const writerMayCommit = new Promise<void>((r) => (releaseWriter = r));
    let writerLocked!: () => void;
    const writerHoldsLocks = new Promise<void>((r) => (writerLocked = r));
    const writer = prisma.$transaction(
      async (tx) => {
        await change(tx, b.organizationId);
        writerLocked();
        await writerMayCommit;
      },
      { timeout: 20_000 },
    );
    await writerHoldsLocks;
    let settled = false;
    const running = grant(b.organizationId).finally(() => (settled = true));
    // Commit the writer only once the grant's backend is actually waiting on
    // a row lock (review r3 P2: a fixed delay could pass with the two running
    // one after the other). If the grant finishes without ever waiting, which
    // is what happens when it takes no lock, stop polling and let the
    // assertions below judge it.
    const waitedOnLock = await (async () => {
      const deadline = Date.now() + 10_000;
      while (!settled && Date.now() < deadline) {
        const [{ n }] = await prisma.$queryRaw<Array<{ n: number }>>`
          SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database()
            AND wait_event_type = 'Lock'
            AND query LIKE '%FOR UPDATE%'`;
        if (n > 0) return true;
        await new Promise((r) => setTimeout(r, 25));
      }
      return false;
    })();
    releaseWriter();
    await writer;
    // A refused grant throws; hand the error back with what was seen.
    const out = await running.catch((err: unknown) => err as never);
    return { b, before, out, waitedOnLock };
  }

  const swapAbn = (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0], orgId: string) =>
    tx.organization.update({ where: { id: orgId }, data: { abn: abnFor() } }).then(() => {});
  const failLookup = (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0], orgId: string) =>
    tx.hydrationJob
      .update({
        where: { organizationId_kind: { organizationId: orgId, kind: "ABR" } },
        data: { status: "ERROR", errorMessage: "UPSTREAM_ERROR" },
      })
      .then(() => {});

  for (const [name, change] of [
    ["ABN swapped and ABR lookup failed", async (tx: never, id: string) => { await swapAbn(tx, id); await failLookup(tx, id); }],
    ["ABN swapped (organisation row only)", swapAbn],
    ["ABR lookup failed (lookup row only)", failLookup],
  ] as const) {
    it(`a concurrent transaction commits "${name}" during the grant: nothing is written`, async () => {
      const { b, before, out, waitedOnLock } = await grantDuring(change as never);
      expect(waitedOnLock).toBe(true);
      expect(out.status).toBe("unverified_abn");
      expect(await prisma.featureEntitlement.count({ where: { workspaceId: b.workspaceId } })).toBe(0);
      expect(await ownerRow(b.ownerId)).toEqual(before);
    }, 30_000);
  }

  for (const [name, change] of [
    ["the trial expires", { subscriptionStatus: "EXPIRED", creditsRemaining: 0 }],
    ["a report is charged", { creditsRemaining: { decrement: 1 } }],
    ["the trial is extended", { trialEndsAt: new Date(NOW.getTime() + 20 * DAY) }],
  ] as const) {
    it(`the owner's row changes during the grant (${name}): the grant waits, then gives the whole trial`, async () => {
      const { b, out, waitedOnLock } = await grantDuring(
        (async (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0], orgId: string) => {
          const { ownerId } = await tx.organization.findUniqueOrThrow({ where: { id: orgId } });
          await tx.user.update({ where: { id: ownerId }, data: change });
        }) as never,
        { subscriptionStatus: "TRIAL", trialEndsAt: new Date(NOW.getTime() + DAY), creditsRemaining: 2 },
      );
      expect(waitedOnLock).toBe(true);
      expect(out).toMatchObject({ status: "granted", basePlan: { outcome: "extended" } });
      expect(await ownerRow(b.ownerId)).toEqual({
        subscriptionStatus: "TRIAL",
        trialEndsAt: TRIAL_END,
        creditsRemaining: FOUNDING_TRIAL_REPORT_CREDITS,
        subscriptionId: null,
      });
    }, 30_000);
  }

  for (const kind of ["open checkout", "unrecorded subscription"] as const) {
    it(`the owner's monthly plan has an ${kind} at the second check: nothing is written`, async () => {
      const b = await business();
      const before = await ownerRow(b.ownerId);
      let waited = false;
      const metadata = { userId: b.ownerId };
      const stripe = {
        checkout: {
          sessions: {
            list: async function* () {
              if (waited && kind === "open checkout")
                yield { id: "cs_plan", mode: "subscription", customer: null, metadata };
            },
          },
        },
        subscriptions: {
          list: async function* () {
            if (waited && kind === "unrecorded subscription")
              yield { id: "sub_plan", status: "active", customer: "cus_1", metadata };
          },
        },
      } as unknown as BillingReader;
      const out = await runFoundingTrialGrant({
        db: prisma as unknown as PrismaClient,
        stripe,
        organizationId: b.organizationId,
        apply: true,
        now: NOW,
        sleep: async () => {
          expect(await foundingTrialGrantInProgress(prisma as unknown as PrismaClient, b.ownerId)).toBe(true);
          waited = true;
        },
      });
      expect(out.status).toBe("refused");
      expect(await ownerRow(b.ownerId)).toEqual(before);
      expect(await prisma.featureEntitlement.count({ where: { workspaceId: b.workspaceId } })).toBe(0);
      expect(await foundingTrialGrantInProgress(prisma as unknown as PrismaClient, b.ownerId)).toBe(false);
    });
  }

  it("the business changes owner during the wait: neither owner is given anything", async () => {
    const b = await business();
    const other = await business();
    const before = await ownerRow(b.ownerId);
    const out = await runFoundingTrialGrant({
      db: prisma as unknown as PrismaClient,
      stripe: noBilling,
      organizationId: b.organizationId,
      apply: true,
      now: NOW,
      sleep: async () => {
        await prisma.organization.update({ where: { id: b.organizationId }, data: { ownerId: other.ownerId } });
        await prisma.workspace.update({ where: { id: b.workspaceId }, data: { ownerId: other.ownerId } });
      },
    });
    expect(out.status).toBe("identity_changed");
    expect(await ownerRow(b.ownerId)).toEqual(before);
    expect(await ownerRow(other.ownerId)).toEqual(before);
    expect(await prisma.featureEntitlement.count({ where: { workspaceId: b.workspaceId } })).toBe(0);
  });

  it("the workspace changes owner in another transaction during the write: nothing is written", async () => {
    const other = await business();
    const { b, before, out, waitedOnLock } = await grantDuring(
      (async (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0], orgId: string) => {
        const { ownerId } = await tx.organization.findUniqueOrThrow({ where: { id: orgId } });
        await tx.workspace.updateMany({ where: { ownerId }, data: { ownerId: other.ownerId } });
      }) as never,
    );
    // The grant finds no workspace of this owner's any more and stops.
    expect(waitedOnLock).toBe(true);
    expect(out).toBeInstanceOf(FoundingTrialGrantError);
    expect(await ownerRow(b.ownerId)).toEqual(before);
    expect(await prisma.featureEntitlement.count({ where: { workspaceId: b.workspaceId } })).toBe(0);
  }, 30_000);

  it("a cancelled add-on is given free, even before its cancellation notice lands; an unpaid, active or unknown one is left alone", async () => {
    const b = await business();
    const id = (sku: string) => `sub_${b.workspaceId}_${sku}`;
    const row = (sku: AddonSku, active: boolean) => ({
      workspaceId: b.workspaceId,
      sku,
      active,
      stripeSubscriptionId: id(sku),
    });
    await prisma.featureEntitlement.createMany({
      data: [row("VOICE", false), row("PAYMENTS", false), row("BOOKKEEPING", true), row("SERVICE_CRM", true), row("TECHNICIAN_SEATS", true), row("AI_COPILOT", false)],
    });
    // Stripe lists every subscription that is not cancelled, so not VOICE's or
    // SERVICE_CRM's; asked by name it says those two are cancelled. It does not
    // know the other two, and switched off is no proof that one has ended.
    const stripe = {
      ...noBilling,
      subscriptions: {
        list: async function* () {
          yield { id: id("PAYMENTS"), status: "past_due", customer: "cus_1", metadata: {} };
          yield { id: id("BOOKKEEPING"), status: "active", customer: "cus_1", metadata: {} };
        },
        retrieve: async (asked: string) => {
          if ([id("VOICE"), id("SERVICE_CRM")].includes(asked)) return { status: "canceled" };
          throw Object.assign(new Error("No such subscription"), { code: "resource_missing" });
        },
      },
    } as unknown as BillingReader;
    const run = (apply: boolean) =>
      runFoundingTrialGrant({
        db: prisma as unknown as PrismaClient,
        stripe,
        organizationId: b.organizationId,
        apply,
        now: NOW,
        sleep: async () => {},
      });
    const paid = { skippedPaid: expect.arrayContaining(["PAYMENTS", "BOOKKEEPING", "TECHNICIAN_SEATS", "AI_COPILOT"]) };
    for (const out of [await run(false), await run(true)]) {
      expect(out).toMatchObject({ result: paid });
      expect("result" in out && out.result.skippedPaid).toHaveLength(4);
    }
    const rows = await prisma.featureEntitlement.findMany({ where: { workspaceId: b.workspaceId } });
    const by = (sku: string) => rows.find((r) => r.sku === sku);
    for (const sku of ["VOICE", "SERVICE_CRM"]) {
      expect(by(sku)).toMatchObject({
        active: true,
        stripeSubscriptionId: null,
        stripePriceId: COMPLIMENTARY_PRICE_ID,
      });
    }
    expect(by("AI_COPILOT")).toMatchObject({ active: false, stripeSubscriptionId: id("AI_COPILOT") });
    expect(by("PAYMENTS")).toMatchObject({ active: false, stripeSubscriptionId: id("PAYMENTS") });
    expect(by("BOOKKEEPING")).toMatchObject({ active: true, stripeSubscriptionId: id("BOOKKEEPING") });
  });

  it("a business paying for every add-on is still known as a Founding Trial", async () => {
    const b = await business();
    await prisma.featureEntitlement.createMany({
      data: Object.values(AddonSku).map((sku) => ({
        workspaceId: b.workspaceId,
        sku,
        active: true,
        stripeSubscriptionId: `sub_${b.workspaceId}_${sku}`,
      })),
    });
    expect(await ownerHasFoundingTrial(prisma as unknown as PrismaClient, b.ownerId)).toBe(false);
    const out = await grant(b.organizationId);
    expect(out).toMatchObject({ status: "granted", result: { granted: [] }, basePlan: { outcome: "extended" } });
    expect(await ownerHasFoundingTrial(prisma as unknown as PrismaClient, b.ownerId)).toBe(true);
    await prisma.user.update({ where: { id: b.ownerId }, data: { trialEndsAt: new Date(Date.now() + DAY) } });
    expect(
      await foundingTrialCurrentState(prisma as unknown as PrismaClient, b.organizationId),
    ).toMatchObject({ foundingTrialAddons: [], onFoundingTrial: true });
    await prisma.user.update({ where: { id: b.ownerId }, data: { trialEndsAt: new Date(Date.now() - DAY) } });
    expect(
      await foundingTrialCurrentState(prisma as unknown as PrismaClient, b.organizationId),
    ).toMatchObject({ onFoundingTrial: false });
  });

  it("P1-PREVIEW-IDENTITY-NOT-BOUND: re-verified as another business between Preview and Apply — Apply writes nothing", async () => {
    const b = await business();
    const before = await ownerRow(b.ownerId);
    const preview = await runFoundingTrialGrant({
      db: prisma as unknown as PrismaClient,
      stripe: noBilling,
      organizationId: b.organizationId,
      apply: false,
      now: NOW,
    });
    if (preview.status !== "dry_run") throw new Error(`preview was ${preview.status}`);
    const confirmed = {
      organizationId: b.organizationId,
      abn: preview.entity.abn,
      legalName: preview.entity.legalName,
    };
    // setup/hydrate completes again for a different, ABR-confirmed business.
    const other = abnFor();
    await prisma.organization.update({ where: { id: b.organizationId }, data: { abn: other } });
    await prisma.hydrationJob.update({
      where: { organizationId_kind: { organizationId: b.organizationId, kind: "ABR" } },
      data: { payload: { abn: other, status: "ACTIVE", legalName: "OTHER PTY LTD", tradingNames: [] } },
    });
    const out = await runFoundingTrialGrant({
      db: prisma as unknown as PrismaClient,
      stripe: noBilling,
      organizationId: b.organizationId,
      apply: true,
      confirmed,
      now: NOW,
      sleep: async () => {},
    });
    expect(out.status).toBe("identity_changed");
    expect(await prisma.featureEntitlement.count({ where: { workspaceId: b.workspaceId } })).toBe(0);
    expect(await ownerRow(b.ownerId)).toEqual(before);
  });

  it("a trial already running past 90 days keeps its end date and gets the reports", async () => {
    const longer = new Date(NOW.getTime() + 120 * DAY);
    const b = await business({ subscriptionStatus: "TRIAL", trialEndsAt: longer, creditsRemaining: 7 });
    const out = await grant(b.organizationId);
    expect(out).toMatchObject({ status: "granted", basePlan: { outcome: "kept_longer" } });
    expect(await ownerRow(b.ownerId)).toMatchObject({
      trialEndsAt: longer,
      creditsRemaining: FOUNDING_TRIAL_REPORT_CREDITS,
    });
  });

  /** Stripe with nothing in flight at first; after `fail()`, the second check fails. */
  const failingLater = (workspaceId: string, settle: "finds a conflict" | "cannot finish") => {
    let waited = false;
    const stripe = {
      ...noBilling,
      checkout: {
        sessions: {
          list: async function* () {
            if (!waited) return;
            if (settle === "cannot finish") throw new Error("Stripe unavailable");
            yield {
              id: `cs_${S}`,
              customer: null,
              metadata: { type: "addon_subscription", workspaceId },
            };
          },
        },
      },
    } as unknown as BillingReader;
    return { stripe, fail: () => (waited = true) };
  };

  const holds = (workspaceId: string) =>
    prisma.idempotencyRecord.count({ where: { cacheKey: `founding-trial-grant:${workspaceId}` } });
  const entitlements = (workspaceId: string) =>
    prisma.featureEntitlement.count({ where: { workspaceId } });
  const block = (workspaceId: string) =>
    foundingTrialAddonBlock(prisma as unknown as PrismaClient, workspaceId, "VOICE");

  it("nothing is granted during the wait, checkout is held, and a second grant writes nothing", async () => {
    const b = await business();
    const before = await ownerRow(b.ownerId);
    expect(await block(b.workspaceId)).toBeNull();
    const first = await runFoundingTrialGrant({
      db: prisma as unknown as PrismaClient,
      stripe: noBilling,
      organizationId: b.organizationId,
      apply: true,
      now: NOW,
      sleep: async () => {
        expect(await ownerRow(b.ownerId)).toEqual(before);
        expect(await entitlements(b.workspaceId)).toBe(0);
        expect(await block(b.workspaceId)).toBe("grant_in_progress");
        expect((await grant(b.organizationId)).status).toBe("in_progress");
        expect(await block(b.workspaceId)).toBe("grant_in_progress");
      },
    });
    expect(first.status).toBe("granted");
    expect(await block(b.workspaceId)).toBe("held_free");
    expect(await holds(b.workspaceId)).toBe(0);
  });

  it("a stalled run whose hold a later grant took over writes nothing and undoes nothing", async () => {
    const b = await business();
    const stalled = await runFoundingTrialGrant({
      db: prisma as unknown as PrismaClient,
      stripe: noBilling,
      organizationId: b.organizationId,
      apply: true,
      now: NOW,
      sleep: async () => {
        await prisma.idempotencyRecord.updateMany({
          where: { cacheKey: `founding-trial-grant:${b.workspaceId}` },
          data: { expiresAt: new Date(Date.now() - 1_000) },
        });
        expect((await grant(b.organizationId)).status).toBe("granted");
        await prisma.user.update({
          where: { id: b.ownerId },
          data: { creditsRemaining: { decrement: 1 } },
        });
      },
    });
    expect(stalled.status).toBe("in_progress");
    expect(await ownerRow(b.ownerId)).toMatchObject({
      subscriptionStatus: "TRIAL",
      creditsRemaining: FOUNDING_TRIAL_REPORT_CREDITS - 1,
    });
    expect(await block(b.workspaceId)).toBe("held_free");
  });

  it("a run whose hold is about to end writes nothing, because checkout may be selling again", async () => {
    const b = await business();
    const before = await ownerRow(b.ownerId);
    const out = await runFoundingTrialGrant({
      db: prisma as unknown as PrismaClient,
      stripe: noBilling,
      organizationId: b.organizationId,
      apply: true,
      now: NOW,
      sleep: async () => {
        await prisma.idempotencyRecord.updateMany({
          where: { cacheKey: `founding-trial-grant:${b.workspaceId}` },
          data: { expiresAt: new Date(Date.now() + 30_000) },
        });
      },
    });
    expect(out.status).toBe("in_progress");
    expect(await ownerRow(b.ownerId)).toEqual(before);
    expect(await entitlements(b.workspaceId)).toBe(0);
  });

  it("another business of the same owner waits too, because they share the workspace and base plan", async () => {
    const b = await business();
    const abn = abnFor();
    const other = await prisma.organization.create({
      data: { name: `${S}-second-org`, ownerId: b.ownerId, abn },
    });
    try {
      await prisma.hydrationJob.create({
        data: {
          organizationId: other.id,
          kind: "ABR",
          status: "READY",
          payload: { abn, status: "ACTIVE", legalName: "SECOND PTY LTD", tradingNames: [] },
          completedAt: new Date(),
        },
      });
      let during: string | undefined;
      const first = await runFoundingTrialGrant({
        db: prisma as unknown as PrismaClient,
        stripe: noBilling,
        organizationId: b.organizationId,
        apply: true,
        now: NOW,
        sleep: async () => {
          during = (await grant(other.id)).status;
        },
      });
      expect(during).toBe("in_progress");
      expect(first.status).toBe("granted");
    } finally {
      await prisma.hydrationJob.deleteMany({ where: { organizationId: other.id } });
      await prisma.organization.delete({ where: { id: other.id } });
    }
  });

  it("two grants started together: one is granted, the other writes nothing", async () => {
    const b = await business();
    const run = () =>
      runFoundingTrialGrant({
        db: prisma as unknown as PrismaClient,
        stripe: noBilling,
        organizationId: b.organizationId,
        apply: true,
        now: NOW,
        sleep: () => new Promise((r) => setTimeout(r, 500)),
      });
    const out = await Promise.all([run(), run()]);
    expect(out.map((o) => o.status).sort()).toEqual(["granted", "in_progress"]);
    expect(await holds(b.workspaceId)).toBe(0);
    expect((await grant(b.organizationId)).status).toBe("granted");
  });

  it("a run that died granted nothing, and its hold stops grants only until it ends", async () => {
    const b = await business();
    const leave = (expiresAt: Date) =>
      prisma.idempotencyRecord.upsert({
        where: { cacheKey: `founding-trial-grant:${b.workspaceId}` },
        update: { expiresAt },
        create: {
          cacheKey: `founding-trial-grant:${b.workspaceId}`,
          scope: "founding-trial-grant",
          key: b.workspaceId,
          fingerprint: "a-run-that-died",
          expiresAt,
        },
      });
    const before = await ownerRow(b.ownerId);
    await leave(new Date(Date.now() + 60_000));
    expect((await grant(b.organizationId)).status).toBe("in_progress");
    expect(await ownerRow(b.ownerId)).toEqual(before);
    await leave(new Date(Date.now() - 1_000));
    expect((await grant(b.organizationId)).status).toBe("granted");
  });

  for (const settle of ["finds a conflict", "cannot finish"] as const) {
    it(`nothing is granted when the second check ${settle}, and a report made meanwhile still counts`, async () => {
      const b = await business({ creditsRemaining: 50 });
      const { stripe, fail } = failingLater(b.workspaceId, settle);
      const run = runFoundingTrialGrant({
        db: prisma as unknown as PrismaClient,
        stripe,
        organizationId: b.organizationId,
        apply: true,
        now: NOW,
        sleep: async () => {
          await prisma.user.update({
            where: { id: b.ownerId },
            data: { creditsRemaining: { decrement: 1 } },
          });
          fail();
        },
      });
      if (settle === "cannot finish") await expect(run).rejects.toThrow("Stripe unavailable");
      else expect((await run).status).toBe("refused");
      expect(await ownerRow(b.ownerId)).toMatchObject({
        subscriptionStatus: "EXPIRED",
        creditsRemaining: 49,
      });
      expect(await entitlements(b.workspaceId)).toBe(0);
      expect(await holds(b.workspaceId)).toBe(0);
    });
  }

  it("a firm paying for the base plan through Stripe keeps its row exactly as it was", async () => {
    const b = await business({
      subscriptionStatus: "ACTIVE",
      subscriptionId: `${S}-base-sub`,
      trialEndsAt: null,
      creditsRemaining: 12,
    });
    const before = await ownerRow(b.ownerId);
    const out = await grant(b.organizationId);
    expect(out).toMatchObject({ status: "granted", basePlan: { outcome: "skipped_paying" } });
    expect(await ownerRow(b.ownerId)).toEqual(before);
    // On record as theirs all the same, so an earlier owner's trial cannot end them.
    const events = await prisma.subscriptionEvent.findMany({ where: { userId: b.ownerId } });
    expect(events.map((e) => [e.eventType, e.payload])).toEqual([
      ["FOUNDING_TRIAL_ADDONS_GRANTED", { organizationId: b.organizationId, workspaceId: b.workspaceId }],
    ]);
  });
  it("current state, ABN unconfirmed: a founder-override grant reads as in place before the ABN check", async () => {
    const b = await business();
    await prisma.hydrationJob.update({
      where: { organizationId_kind: { organizationId: b.organizationId, kind: "ABR" } },
      data: { status: "ERROR", errorMessage: "UPSTREAM_ERROR" },
    });
    const before = await foundingTrialCurrentState(prisma, b.organizationId);
    expect(before.foundingTrialAddons).toEqual([]);
    expect(before.founderOverride).toBeNull();

    const out = await runFoundingTrialGrant({
      db: prisma as unknown as PrismaClient,
      stripe: noBilling,
      organizationId: b.organizationId,
      apply: true,
      now: NOW,
      sleep: async () => {},
      abnOverride: { reason: "Founder approved: ABR lookup failed at signup.", operatorUserId: b.ownerId },
    });
    expect(out.status).toBe("granted");

    // What Preview now reads first, while the dry run itself still stops at the ABN.
    const preview = await runFoundingTrialGrant({
      db: prisma as unknown as PrismaClient,
      stripe: noBilling,
      organizationId: b.organizationId,
      apply: false,
      now: NOW,
    });
    expect(preview.status).toBe("unverified_abn");
    const state = await foundingTrialCurrentState(prisma, b.organizationId);
    expect(state.workspaceId).toBe(b.workspaceId);
    expect([...state.foundingTrialAddons].sort()).toEqual([...Object.values(AddonSku)].sort());
    expect(state.paidAddons).toEqual([]);
    expect(state.owner).toEqual({ subscriptionStatus: "TRIAL", trialEndsAt: TRIAL_END, lifetimeAccess: false });
    expect(state.founderOverride).not.toBeNull();
  });

  it("current state: Postgres filters override events to this business (another business's put-back does not count)", async () => {
    const b = await business();
    const at = (m: number) => new Date(NOW.getTime() + m * 60_000);
    await prisma.subscriptionEvent.createMany({
      data: [
        { userId: b.ownerId, eventType: "FOUNDING_TRIAL_ABN_OVERRIDE", payload: { organizationId: b.organizationId }, createdAt: at(1) },
        { userId: b.ownerId, eventType: "FOUNDING_TRIAL_ABN_OVERRIDE_REVERTED", payload: { organizationId: "org_someone_else" }, createdAt: at(2) },
      ],
    });
    const state = await foundingTrialCurrentState(prisma, b.organizationId);
    expect(state.founderOverride).toEqual({ recordedAt: at(1) });
  });

  it("current state, ABN confirmed: a granted business reads as in place, with no override", async () => {
    const b = await business();
    expect((await grant(b.organizationId)).status).toBe("granted");
    const state = await foundingTrialCurrentState(prisma, b.organizationId);
    expect(state.foundingTrialAddons).toHaveLength(Object.values(AddonSku).length);
    expect(state.owner).toEqual({ subscriptionStatus: "TRIAL", trialEndsAt: TRIAL_END, lifetimeAccess: false });
    expect(state.founderOverride).toBeNull();
  });
});
