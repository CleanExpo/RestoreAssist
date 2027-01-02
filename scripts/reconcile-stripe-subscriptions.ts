/**
 * scripts/reconcile-stripe-subscriptions.ts — RA-1801 follow-up
 *
 * Backfills User.subscriptionStatus / subscriptionId / subscriptionPlan /
 * subscriptionEndsAt / nextBillingDate / creditsRemaining from Stripe truth
 * after the period when STRIPE_WEBHOOK_SECRET was missing in prod and every
 * Stripe webhook delivery bounced with HTTP 500.
 *
 * Mirrors the canonical mapping in app/api/webhooks/stripe/route.ts so the
 * reconciliation produces the same DB state the live webhook handler would have.
 *
 * Usage
 *   # Dry-run (default) — reports drift, writes no changes
 *   pnpm tsx scripts/reconcile-stripe-subscriptions.ts
 *
 *   # Apply fixes
 *   pnpm tsx scripts/reconcile-stripe-subscriptions.ts --apply
 *
 *   # Limit scope (useful for spot checks)
 *   pnpm tsx scripts/reconcile-stripe-subscriptions.ts --customer cus_ABC123
 *   pnpm tsx scripts/reconcile-stripe-subscriptions.ts --max 10
 *
 * Environment
 *   DATABASE_URL          required
 *   DIRECT_URL            required (used by Prisma for non-pgbouncer queries)
 *   STRIPE_SECRET_KEY     required
 *
 * Output
 *   /tmp/stripe-reconciliation-{timestamp}.json — full per-user diff
 *   stdout — summary table
 *
 * Safety
 *   - lifetimeAccess users are NEVER downgraded — they keep ACTIVE/lifetime state
 *     regardless of Stripe subscription presence (lifetime is a one-time purchase
 *     held outside the subscription lifecycle).
 *   - Users with no stripeCustomerId are skipped (TRIAL / fresh signups).
 *   - An add-on is never taken for the plan, and an account with no plan in Stripe
 *     is left alone.
 *   - --apply writes one account at a time, and only while nothing else has
 *     written to it since it was read.
 */

// Load env from .env.local first (Next.js convention), then .env (fallback).
// Without this the script bails with "STRIPE_SECRET_KEY is required" because
// it's not run via Next.js so env files aren't auto-injected.
import { config as loadEnv } from "dotenv";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
// .env.production.local first so prod DATABASE_URL + STRIPE_SECRET_KEY win
// over any dev values in .env.local.
for (const f of [".env.production.local", ".env.local", ".env"]) {
  const p = resolve(process.cwd(), f);
  if (existsSync(p)) loadEnv({ path: p, override: false });
}

import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient, type SubscriptionStatus } from "@prisma/client";
import { Pool } from "pg";
import Stripe from "stripe";
// One owner for the API version. This file used to pin its own literal and
// drifted four versions behind lib/stripe.ts without anything noticing.
import { STRIPE_API_VERSION } from "../lib/stripe";
import { accountFromStripe } from "../lib/billing/account-from-stripe";
import { hasLifetime } from "../lib/billing/lifetime";
import { recordChange } from "../lib/billing/subscription-history";
import { planAsItWas } from "../lib/billing/billing-period";
import { reconcileArgs } from "../lib/billing/reconcile-args";
import { PG_POOL_CONNECTION_TIMEOUT_MS, pgPoolTls } from "../lib/prisma-pool-config";
import { writeFileSync } from "node:fs";

// ── CLI flags ────────────────────────────────────────────────────────────────
const { apply: APPLY, customer: ONLY_CUSTOMER, max: MAX_USERS } = reconcileArgs(process.argv.slice(2));

// ── Env ──────────────────────────────────────────────────────────────────────
if (!process.env.STRIPE_SECRET_KEY)
  throw new Error("STRIPE_SECRET_KEY is required");
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");

// This pinned 2026-05-27.dahlia -- three versions behind lib/stripe.ts -- and
// nothing objected, because `scripts/**` is excluded from tsconfig.json and tsc
// never opened the file. It was a genuine type error sitting in the tree,
// invisible to the gate. A reconciler reading Stripe on a different API version
// than the writer can see differently shaped objects, which is precisely the
// class of silent disagreement this script exists to detect.
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, {
  apiVersion: STRIPE_API_VERSION,
  typescript: true,
});
const pool = new Pool({
  ...pgPoolTls(process.env.DATABASE_URL),
  max: 2,
  connectionTimeoutMillis: PG_POOL_CONNECTION_TIMEOUT_MS,
});
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

// ── Diff producer ────────────────────────────────────────────────────────────

interface UserSnapshot {
  id: string;
  email: string;
  stripeCustomerId: string;
  lifetimeAccess: boolean;
  subscriptionStatus: SubscriptionStatus | null;
  subscriptionId: string | null;
  subscriptionPlan: string | null;
  subscriptionEndsAt: Date | null;
  nextBillingDate: Date | null;
  lastBillingDate: Date | null;
  creditsRemaining: number | null;
  monthlyReportsUsed: number | null;
  monthlyResetDate: Date | null;
  updatedAt: Date;
}

interface FieldDiff {
  field: string;
  current: unknown;
  desired: unknown;
}

interface UserDrift {
  userId: string;
  email: string;
  stripeCustomerId: string;
  lifetimeAccess: boolean;
  source: string;
  diffs: FieldDiff[];
  /** True if --apply would actually write changes for this user. */
  willApply: boolean;
}

/** Two dates are the same when they are within a minute of each other. */
function dateEq(a: Date | null, b: Date | null): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return Math.abs(a.getTime() - b.getTime()) < 60_000;
}

/** What would change. A field Stripe says nothing about is left as it is. */
function computeDiff(current: UserSnapshot, desired: Record<string, unknown>): FieldDiff[] {
  return Object.entries(desired).flatMap(([field, wanted]) => {
    if (wanted === undefined) return [];
    const now = current[field as keyof UserSnapshot];
    const same =
      now instanceof Date || wanted instanceof Date
        ? dateEq(now as Date | null, wanted as Date | null)
        : now === wanted;
    return same ? [] : [{ field, current: now, desired: wanted }];
  });
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  const startedAt = new Date();
  console.log(
    `[reconcile-stripe-subscriptions] mode=${APPLY ? "APPLY" : "DRY-RUN"} ` +
      `customer=${ONLY_CUSTOMER ?? "*"} max=${MAX_USERS ?? "all"}`,
  );

  // 1. Users with stripeCustomerId. Each one is read again just before Stripe
  // is asked about it, so that nothing is decided on an old copy.
  const SNAPSHOT = {
    id: true,
    email: true,
    stripeCustomerId: true,
    lifetimeAccess: true,
    subscriptionStatus: true,
    subscriptionId: true,
    subscriptionPlan: true,
    subscriptionEndsAt: true,
    nextBillingDate: true,
    lastBillingDate: true,
    creditsRemaining: true,
    monthlyReportsUsed: true,
    monthlyResetDate: true,
    updatedAt: true,
  } as const;
  const users = await prisma.user.findMany({
    where: ONLY_CUSTOMER
      ? { stripeCustomerId: ONLY_CUSTOMER }
      : { stripeCustomerId: { not: null } },
    select: { id: true },
    take: MAX_USERS ?? undefined,
    orderBy: { createdAt: "asc" },
  });
  console.log(`Found ${users.length} users with stripeCustomerId`);

  const drifts: UserDrift[] = [];
  let cleanCount = 0;
  let lifetimeSkipCount = 0;
  let noPlanCount = 0;
  let changedMeanwhile = 0;
  let stripeErrors = 0;

  for (const { id } of users) {
    const user = await prisma.user.findUnique({ where: { id }, select: SNAPSHOT });
    if (!user?.stripeCustomerId) continue;
    // It can have moved to another customer since it was listed.
    if (ONLY_CUSTOMER && user.stripeCustomerId !== ONLY_CUSTOMER) continue;
    // Lifetime safeguard
    if (hasLifetime(user)) {
      lifetimeSkipCount++;
      continue;
    }
    const current: UserSnapshot = {
      ...user,
      stripeCustomerId: user.stripeCustomerId,
      lifetimeAccess: false,
    };

    let desired: Awaited<ReturnType<typeof accountFromStripe>>;
    try {
      desired = await accountFromStripe(current, stripe);
    } catch (err) {
      stripeErrors++;
      console.error(
        `  ✗ stripe error for ${user.email} (${user.stripeCustomerId}):`,
        err instanceof Error ? err.message : err,
      );
      continue;
    }
    // No plan to go by (add-ons only, or nothing at all): leave the account.
    if (!desired) {
      noPlanCount++;
      continue;
    }

    const diffs = computeDiff(current, desired.data);
    if (diffs.length === 0) {
      cleanCount++;
      continue;
    }

    const drift: UserDrift = {
      userId: user.id,
      email: user.email,
      stripeCustomerId: user.stripeCustomerId,
      lifetimeAccess: false,
      source: desired.source,
      diffs,
      willApply: APPLY,
    };
    drifts.push(drift);

    if (APPLY) {
      const { plan, status } = desired;
      const count = await prisma.$transaction(async (tx) => {
        const written = await tx.user.updateMany({
          where: { id: user.id, ...planAsItWas(user) },
          // What was listed above, and nothing else.
          data: Object.fromEntries(diffs.map(({ field, desired: wanted }) => [field, wanted])),
        });
        // When it began or ended goes on record with it, as everywhere else.
        const sameSubscription = plan.id === user.subscriptionId;
        if (written.count > 0 && !(status === user.subscriptionStatus && sameSubscription)) {
          await recordChange(tx, {
            userId: user.id,
            from: user.subscriptionStatus,
            to: status,
            subscription: plan,
            sameSubscription,
          });
        }
        return written.count;
      });
      if (count === 0) {
        changedMeanwhile++;
        drift.willApply = false;
        console.log(`  ~ ${user.email} changed while Stripe was being read: run again`);
        continue;
      }
      console.log(
        `  ✓ updated ${user.email} (${diffs.length} field${diffs.length === 1 ? "" : "s"})`,
      );
    } else {
      console.log(
        `  ~ drift ${user.email}: ${diffs.map((d) => d.field).join(", ")}`,
      );
    }
  }

  // 2. Summary
  const summary = {
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    mode: APPLY ? "APPLY" : "DRY-RUN",
    onlyCustomer: ONLY_CUSTOMER,
    maxUsers: MAX_USERS,
    totals: {
      usersScanned: users.length,
      cleanNoChange: cleanCount,
      lifetimeSkipped: lifetimeSkipCount,
      noPlanInStripe: noPlanCount,
      changedMeanwhile,
      driftFound: drifts.length,
      stripeErrors,
    },
    drifts,
  };

  const outPath = `/tmp/stripe-reconciliation-${Date.now()}.json`;
  writeFileSync(outPath, JSON.stringify(summary, null, 2));

  console.log("\n──────────────────────────────────────────────────────────");
  console.log(`Mode:                 ${summary.mode}`);
  console.log(`Users scanned:        ${summary.totals.usersScanned}`);
  console.log(`Clean (no change):    ${summary.totals.cleanNoChange}`);
  console.log(`Lifetime skipped:     ${summary.totals.lifetimeSkipped}`);
  console.log(`No plan in Stripe:    ${summary.totals.noPlanInStripe}`);
  console.log(`Changed meanwhile:    ${summary.totals.changedMeanwhile}`);
  console.log(`Drift found:          ${summary.totals.driftFound}`);
  console.log(`Stripe errors:        ${summary.totals.stripeErrors}`);
  console.log(`Full report:          ${outPath}`);
  console.log("──────────────────────────────────────────────────────────");
  if (!APPLY && drifts.length > 0) {
    console.log("Re-run with --apply to write the changes.");
  }

  await prisma.$disconnect();
  await pool.end();
}

main().catch(async (err) => {
  console.error(err);
  await prisma.$disconnect();
  await pool.end();
  process.exit(1);
});
