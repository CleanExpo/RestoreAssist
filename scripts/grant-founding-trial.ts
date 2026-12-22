/**
 * RA-7721 — give one Founding Trial business every technician seat and every
 * add-on, uncharged (founder ruling 27/09/2026), and the base plan free for 60
 * days from the grant (founder ruling 28/09/2026). Only for a business whose
 * ABN the Australian Business Register confirmed at signup.
 *
 * Operators without database access use /dashboard/admin/founding-trial,
 * which calls the same grant.
 *
 * Dry run by default; nothing is written without --apply. --apply must repeat
 * the ABN and ABR business name the dry run printed, and is refused if the
 * business no longer matches them:
 *   DATABASE_URL=... STRIPE_SECRET_KEY=... npx tsx scripts/grant-founding-trial.ts <organizationId>
 *   DATABASE_URL=... STRIPE_SECRET_KEY=... npx tsx scripts/grant-founding-trial.ts <organizationId> --apply --abn=<ABN> --name="<ABR name>"
 *
 * Or: npm run script:grant-founding-trial -- <organizationId> [--apply --abn=... --name=...]
 *
 * It asks Stripe (read-only), across the whole account, for add-on billing
 * stamped with this business's workspace, before writing and again five
 * minutes after. Any add-on checkout still open, or any live add-on
 * subscription the database does not know about yet, would leave the
 * business paying for something now free: before writing, the script refuses;
 * after, it puts the grant back as it was. Either way it names what it found.
 * It never expires, cancels or refunds anything in Stripe.
 *
 * RA-8664b: if Stripe refuses the API key itself, the check falls back to
 * RestoreAssist's own records and goes ahead only when no Stripe billing is
 * on record for the business; otherwise it refuses and names what it found.
 * The output says which check was used.
 */
import Stripe from "stripe";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { pgPoolTls } from "../lib/prisma-pool-config";
import { STRIPE_API_VERSION } from "../lib/stripe";
import {
  FoundingTrialGrantError,
  runFoundingTrialGrant,
  type BillingConflict,
} from "../lib/billing/founding-trial-grant";

// Prisma 7 needs the pg driver adapter at construction; a bare
// `new PrismaClient()` throws before the first query (RA-7576).
const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error("DATABASE_URL is required.");
// The open-checkout check is not optional. Stripe is asked first; the
// records fallback (RA-8664b) is used only when Stripe refuses the key.
const stripeKey = process.env.STRIPE_SECRET_KEY;
if (!stripeKey) throw new Error("STRIPE_SECRET_KEY is required.");

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const organizationId = args.find((a) => !a.startsWith("--"));
const flag = (name: string) =>
  args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const confirmedAbn = flag("abn")?.replace(/\s/g, "");
const confirmedName = flag("name");
if (!organizationId || (apply && (!confirmedAbn || !confirmedName))) {
  console.error(
    "Usage: npx tsx scripts/grant-founding-trial.ts <organizationId> " +
      '[--apply --abn=<ABN from the dry run> --name="<ABR name from the dry run>"]',
  );
  process.exit(2);
}

const prisma = new PrismaClient({
  adapter: new PrismaPg(new Pool({ ...pgPoolTls(connectionString), max: 2 })),
});
const stripe = new Stripe(stripeKey, {
  apiVersion: STRIPE_API_VERSION,
  typescript: true,
});

function listConflicts(conflicts: BillingConflict[]) {
  for (const c of conflicts) {
    const what = c.kind === "open_checkout" ? "open checkout" : "live subscription";
    console.error(`  ${what} ${c.id}  customer=${c.customer}  ${c.sku ?? "(no sku)"}`);
  }
}

async function main() {
  const out = await runFoundingTrialGrant({
    db: prisma,
    stripe,
    organizationId: organizationId!,
    apply,
    ...(apply
      ? {
          confirmed: {
            organizationId: organizationId!,
            abn: confirmedAbn!,
            legalName: confirmedName!,
          },
        }
      : {}),
  });
  if (out.status === "identity_changed") {
    console.error(`REFUSED, nothing written: ${out.reason}`);
    process.exit(6);
  }
  if (out.status === "in_progress") {
    console.error(`REFUSED, nothing written: ${out.reason}`);
    process.exit(7);
  }
  if (out.status === "unverified_abn") {
    console.error(`REFUSED, nothing written: ${out.reason}`);
    process.exit(5);
  }
  if (out.status === "refused") {
    console.error(
      "REFUSED, nothing written: this business has add-on billing in Stripe that " +
        "the grant would clash with. Once each checkout has expired or been " +
        "abandoned, and each subscription is resolved by the owner, run this again:",
    );
    listConflicts(out.conflicts);
    process.exit(3);
  }
  if (out.status === "reverted") {
    console.error(
      "REVERTED: an add-on checkout or subscription appeared while the grant was " +
        "being applied, so the grant has been put back as it was. Resolve these, " +
        "then run this again:",
    );
    listConflicts(out.conflicts);
    process.exit(4);
  }
  const res = out.result;
  console.log(
    `${res.applied ? "GRANTED" : "DRY RUN (nothing written; add --apply)"} ` +
      `workspace=${res.workspaceId}`,
  );
  console.log(
    `  business (ABR): ${out.entity.legalName}  ABN ${out.entity.abn}` +
      (out.entity.tradingNames.length ? `  trading as ${out.entity.tradingNames.join(", ")}` : ""),
  );
  console.log(
    out.billingCheckedBy === "database"
      ? "  add-on billing: Stripe refused the API key, so it was checked against " +
          "RestoreAssist's own records: no Stripe billing on record"
      : "  add-on billing: checked with Stripe",
  );
  const bp = out.basePlan;
  console.log(
    `  base plan: ${bp.outcome}` +
      (bp.trialEndsAt ? `, free until ${bp.trialEndsAt.toISOString()}` : ""),
  );
  console.log(`  add-ons on, uncharged: ${res.granted.join(", ") || "none"}`);
  if (res.skippedPaid.length) {
    console.log(
      `  left alone (already paid through Stripe): ${res.skippedPaid.join(", ")}`,
    );
  }
}

main()
  .catch((e) => {
    console.error(e instanceof FoundingTrialGrantError ? e.message : e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
