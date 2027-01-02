/**
 * J-09 / D-006 — Field Technician Seat enforcement.
 *
 * Founder ruling (26/09/2026): the $99 base plan includes 0 technician seats.
 * Every technician (role USER, labelled "Technician" in the invite flow) needs
 * a purchased TECHNICIAN_SEATS seat. A seat is taken by a technician member of
 * the organisation or by a live (unused, unexpired) technician invite, so a
 * business cannot send more invites than it has seats.
 *
 * Purchased seats come from the organisation owner's oldest READY workspace —
 * the same workspace `/api/addons/checkout` stamps on the seat subscription.
 *
 * Founder ruling (02/11/2026): "trail seat is free..After 15 days the seat needs
 * to be paid". A business on a current trial gets one free seat, for 15 days from
 * the owner's signup, so swapping technicians cannot restart it. Taking it writes
 * an inactive marker row; a paid checkout overwrites that row. Only a business
 * holding the marker, or whose Founding Trial was closed (below), can ever be
 * locked, so technicians already working in a live
 * business without a seat are untouched. A paid plan includes no free seat.
 *
 * Founder ruling (30/11/2026, lib/billing/trial-full-plan.ts): a business on a
 * current trial has UNLIMITED technician seats until the trial ends, whatever
 * it has bought. A business with no seat row that takes a technician gets the
 * marker, so it locks once the trial ends until seats are bought. The free
 * window is therefore the longer of the 15 days from signup and the trial
 * itself (a 90-day Founding Trial keeps its technicians to day 90).
 *
 * Every business one person owns shares the one pool of seats, so technicians are
 * counted across all of them wherever a seat is counted, taken or sold.
 *
 * Once a Founding Trial is closed (lib/founding-trial/enrolment.ts) its technicians
 * lock while no seats are being paid for: an unpaid checkout or a cancelled seat
 * does not free them. That is read from the closed trial itself, which belongs to
 * the person who had it, and not from a mark on a workspace, which can change hands.
 * The free seat belongs to a current trial, so a close ends it even within 15 days of
 * signup; reopening the trial gives it back.
 *
 * Having one paid seat does not free the rest: after a close, more technicians than
 * paid seats lock until there are enough.
 *
 * Known limit (founder ruling 04/12/2026, "Yes, fix it next"; RA-8895): on an
 * ordinary trial, a business holding a bought seat row gets no marker for technicians
 * added beyond it, and is not locked when the trial ends.
 */

import { Prisma, type PrismaClient } from "@prisma/client";
import { TECHNICIAN_SEATS_SKU } from "./technician-seats-addon";
import { hasTrialFullPlan } from "./trial-full-plan";

type SeatDb = PrismaClient | Prisma.TransactionClient;

export const TRIAL_SEAT_PRICE_ID = "trial-seat";
const TRIAL_SEAT_MS = 15 * 24 * 60 * 60 * 1000;

export const TECHNICIAN_SEAT_REQUIRED_MESSAGE =
  "Every field technician needs a Field Technician Seat, and all of this business's seats are in use. Add a seat on the Add-ons page, then try again.";

export class TechnicianSeatLimitReached extends Error {
  constructor() {
    super(TECHNICIAN_SEAT_REQUIRED_MESSAGE);
    this.name = "TechnicianSeatLimitReached";
  }
}

/** The free seats ended; seats bought on this account are off; or there are too few. */
export type SeatLock = "free_ended" | "not_paid" | "too_few";

export interface TechnicianSeatUsage {
  /** Seats on an ACTIVE TECHNICIAN_SEATS entitlement; 0 when none. */
  purchased: number;
  /** The free trial seat: 1 while it is open to this business, otherwise 0. */
  free: number;
  /** Technician members plus live technician invites, in all of the owner's businesses. */
  used: number;
  /**
   * True while the business owner is on a current trial: every technician
   * fits, whatever `purchased + free` says (lib/billing/trial-full-plan.ts).
   */
  unlimited: boolean;
  /**
   * How many seats the next order is for: the number every button shows. Checkout
   * works it out again and refuses an order that no longer matches.
   */
  buy: number;
  /** How many make room for a technician about to be invited; 0 when one fits already. */
  buyForInvite: number;
  /** Why technicians can't work, or null when they can. */
  locked: SeatLock | null;
}

/**
 * The one workspace a business's seats live on. Seats being paid for come first, so
 * another workspace cannot hide them; then free ones that are on; then a seat
 * subscription that is off, which checkout must settle (a failed card) before it
 * sells another; then the owner's oldest READY workspace. Of several, the oldest.
 * Seat counting and seat checkout both read it, so a paid seat always lands
 * where the count looks. Never a workspace the owner is merely a member of.
 */
export async function seatWorkspaceFor(db: SeatDb, ownerId: string) {
  const held = { stripeSubscriptionId: { not: null } };
  for (const seats of [{ active: true, ...held }, { active: true }, held, null]) {
    const workspace = await db.workspace.findFirst({
      where: {
        ownerId,
        status: "READY",
        ...(seats ? { featureEntitlements: { some: { sku: TECHNICIAN_SEATS_SKU, ...seats } } } : {}),
      },
      orderBy: { createdAt: "asc" },
      select: { id: true },
    });
    if (workspace) return workspace;
  }
  return null;
}

/** Whether this person had a Founding Trial that staff closed. */
async function hadClosedTrial(db: SeatDb, ownerId: string): Promise<boolean> {
  const closed = await db.foundingTrialEnrolment.findFirst({
    where: { closedAt: { not: null }, closedPrior: { path: ["ownerId"], equals: ownerId } },
    select: { id: true },
  });
  return closed !== null;
}

/** How a seat count is paid for: what the seat card says the business holds. */
export interface SeatHolding {
  stripePriceId: string | null;
  stripeSubscriptionId: string | null;
}

/**
 * Everything about a business's seats, so that the lock, the pages and checkout can
 * never answer by different rules.
 */
async function readSeats(
  db: SeatDb,
  organizationId: string,
  opts: { excludeInviteId?: string } = {},
) {
  const org = await db.organization.findUnique({
    where: { id: organizationId },
    select: { ownerId: true },
  });
  // Nobody, for a business that no longer exists.
  if (!org) return null;

  const workspace = await seatWorkspaceFor(db, org.ownerId);
  const row = workspace
    ? await db.featureEntitlement.findUnique({
        where: {
          workspaceId_sku: {
            workspaceId: workspace.id,
            sku: TECHNICIAN_SEATS_SKU,
          },
        },
        select: { active: true, seats: true, stripePriceId: true, stripeSubscriptionId: true },
      })
    : null;
  // The owner's plan is read even when seats were bought: on a current trial
  // the business has unlimited seats whatever it bought.
  const owner = await db.user.findUnique({
    where: { id: org.ownerId },
    select: { subscriptionStatus: true, trialEndsAt: true, createdAt: true },
  });
  const organization = { ownerId: org.ownerId };
  const [members, invites] = await Promise.all([
    db.user.count({ where: { organization, role: "USER" } }),
    db.userInvite.count({
      where: {
        organization,
        role: "USER",
        usedAt: null,
        expiresAt: { gt: new Date() },
        ...(opts.excludeInviteId ? { id: { not: opts.excludeInviteId } } : {}),
      },
    }),
  ]);

  const trialRuns = hasTrialFullPlan(owner);
  // With no workspace there is nowhere for the trial's seats to be.
  const unlimited = trialRuns && !!workspace;
  const windowOpen =
    trialRuns || (!!owner && Date.now() < owner.createdAt.getTime() + TRIAL_SEAT_MS);
  // The free trial seat was taken here and no seat was bought since.
  const marked = row?.stripePriceId === TRIAL_SEAT_PRICE_ID;
  // Their Founding Trial was closed, so every technician waits on a paid seat.
  const closed = !marked && !trialRuns && (await hadClosedTrial(db, org.ownerId));

  const purchased = row?.active ? (row.seats ?? 0) : 0;
  const used = members + invites;
  // A taken seat lasts to day 15 even if the owner buys the plan on day 5. A row
  // of any other kind means seats were bought, and bought seats replace it.
  const free = workspace && windowOpen && (marked || (!row && unlimited)) ? 1 : 0;

  // An invite nobody has taken up yet is not a technician who can't work.
  let locked: SeatLock | null = null;
  if (marked && !windowOpen && members > 0) locked = "free_ended";
  else if (closed && members > purchased) {
    if (purchased > 0) locked = "too_few";
    else locked = row?.stripeSubscriptionId ? "not_paid" : "free_ended";
  }

  /** How many seats an order is for. `requested` is how many more the owner wants. */
  const order = (requested: number, addingTechnician: boolean): number => {
    // For an invite, enough that the invite is then let in, whoever was here without
    // a seat before; none when it already fits.
    if (addingTechnician) return Math.max(0, used + requested - purchased);
    // Seats are being paid for: top up to everyone here, or one more.
    if (row?.active) {
      return Math.max(requested, closed ? used - purchased : 0);
    }
    // A first purchase covers everyone here, because no seat is paid for. The free
    // seat goes when one is bought, so that purchase adds to it.
    if (!marked && !closed) return requested;
    return Math.max(requested, used + (free > 0 ? requested : 0));
  };

  const holding: SeatHolding | null = row?.active
    ? { stripePriceId: row.stripePriceId, stripeSubscriptionId: row.stripeSubscriptionId }
    : null;
  return { workspaceId: workspace?.id ?? null, purchased, free, used, unlimited, locked, order, holding };
}

/**
 * The same, as of one moment. Without it a payment, a close or an accepted invite
 * landing between two of the reads gives an answer that was never true.
 */
async function readSeatsAtOnce(db: SeatDb, organizationId: string) {
  if (!("$transaction" in db)) return readSeats(db, organizationId);
  return db.$transaction((tx) => readSeats(tx, organizationId), {
    isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
  });
}

/** What the pages show and sell from, and the payment those seats come from. */
export async function technicianSeats(
  db: SeatDb,
  organizationId: string,
): Promise<{ usage: TechnicianSeatUsage; holding: SeatHolding | null }> {
  const seats = await readSeatsAtOnce(db, organizationId);
  if (!seats) {
    return {
      usage: { purchased: 0, free: 0, used: 0, unlimited: false, buy: 1, buyForInvite: 1, locked: null },
      holding: null,
    };
  }
  const { purchased, free, used, unlimited, locked, order, holding } = seats;
  return {
    usage: { purchased, free, used, unlimited, buy: order(1, false), buyForInvite: order(1, true), locked },
    holding,
  };
}

export async function technicianSeatUsage(
  db: SeatDb,
  organizationId: string,
): Promise<TechnicianSeatUsage> {
  return (await technicianSeats(db, organizationId)).usage;
}

/**
 * Throws TechnicianSeatLimitReached when one more technician would not fit.
 *
 * Call it inside the transaction that writes the technician. It locks the
 * organisation row first and then its owner, in the order a grant and a close do,
 * so two seat-taking writes for one pool of seats run one after the other: without
 * it, two concurrent role switches each saw the last free seat and both committed.
 *
 * The owner is locked by writing their row unchanged. A Serializable caller that
 * waited for the lock counted from before the other write, and only a changed row
 * makes Postgres refuse it, so that it starts again (retryClash).
 */
export async function assertTechnicianSeatAvailable(
  db: SeatDb,
  organizationId: string,
  opts: { excludeInviteId?: string } = {},
): Promise<void> {
  await db.$queryRaw(
    Prisma.sql`SELECT "id" FROM "Organization" WHERE "id" = ${organizationId} FOR UPDATE`,
  );
  await db.$queryRaw(
    Prisma.sql`UPDATE "User" u SET "role" = u."role" FROM "Organization" o
      WHERE o."ownerId" = u."id" AND o."id" = ${organizationId} RETURNING u."id"`,
  );
  const seats = await readSeats(db, organizationId, opts);
  if (!seats) throw new TechnicianSeatLimitReached();
  const { purchased, free, used, unlimited, workspaceId } = seats;
  if (!unlimited && used + 1 > purchased + free) throw new TechnicianSeatLimitReached();
  if (workspaceId && used + 1 > purchased) await stampTrialSeat(db, workspaceId);
}

async function stampTrialSeat(db: SeatDb, workspaceId: string) {
  await db.featureEntitlement.upsert({
    where: {
      workspaceId_sku: { workspaceId, sku: TECHNICIAN_SEATS_SKU },
    },
    create: {
      workspaceId,
      sku: TECHNICIAN_SEATS_SKU,
      active: false,
      seats: 0,
      stripePriceId: TRIAL_SEAT_PRICE_ID,
    },
    update: {},
  });
}

/** True while technicians can't work until their seats are paid for. */
export async function isTrialSeatLocked(
  db: SeatDb,
  organizationId: string,
): Promise<boolean> {
  return ((await readSeatsAtOnce(db, organizationId))?.locked ?? null) !== null;
}

/**
 * How many seats a first purchase must be for. It covers whoever the free seat was
 * covering, or an owner who pays for one more technician would be refused, because
 * the paid seat only replaced the free one. Once the free seat is gone, paying only to
 * unlock covers the technicians already here, while `addingTechnician` also buys for
 * the new one being invited. The answer can pass the 100 a buyer may ask for at once:
 * that limit is on what is typed in, and a large team still needs a seat each.
 */
export async function seatsNeededToBuy(
  db: SeatDb,
  organizationId: string,
  requested: number,
  opts: { addingTechnician?: boolean } = {},
): Promise<number> {
  const seats = await readSeatsAtOnce(db, organizationId);
  return seats ? seats.order(requested, opts.addingTechnician === true) : requested;
}
