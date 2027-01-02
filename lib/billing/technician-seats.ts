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
 * Inside the 15 days from signup, one technician already there keeps the free seat;
 * it is not offered to anyone new.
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
  /** How many seats the first purchase is for, when it is for one or for whoever waits. */
  buy: number;
  /** After a closed trial: technicians and invites beyond the seats already paid for. */
  short: number;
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

/**
 * Everything about a business's seats, from one read, so that the lock, the pages and
 * checkout can never answer from different moments or by different rules.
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
  // of any other kind means seats were bought, and bought seats replace it. After a
  // close it covers the one technician there, or whose invite is being accepted.
  const holders = used + (opts.excludeInviteId ? 1 : 0);
  const open = marked || (!row && unlimited) || (closed && !row?.active && members <= 1 && holders > 0);
  const free = workspace && windowOpen && open ? 1 : 0;

  let locked: SeatLock | null = null;
  if (marked && !windowOpen) locked = "free_ended";
  // An invite nobody has taken up yet is not a technician who can't work.
  else if (closed && members > purchased + free) {
    if (purchased > 0) locked = "too_few";
    else locked = row?.stripeSubscriptionId ? "not_paid" : "free_ended";
  }

  return {
    workspaceId: workspace?.id ?? null,
    purchased,
    free,
    used,
    unlimited,
    locked,
    short: closed && row?.active ? Math.max(0, used - purchased) : 0,
    /** The first purchase must cover everyone here, because no seat is paid for. */
    coversAll: marked || (closed && !row?.active),
    // The free seat goes when one is bought, so that purchase adds to it. After a
    // close, whoever is beyond the free seat is who it is for.
    keepsFree: free > 0 && (marked || used <= free),
  };
}

type Seats = NonNullable<Awaited<ReturnType<typeof readSeats>>>;

function firstPurchase(seats: Seats, requested: number, addingTechnician = false): number {
  if (!seats.coversAll) return requested;
  const adding = seats.keepsFree || addingTechnician;
  return Math.max(requested, seats.used - seats.purchased + (adding ? requested : 0));
}

export async function technicianSeatUsage(
  db: SeatDb,
  organizationId: string,
  opts: { excludeInviteId?: string } = {},
): Promise<TechnicianSeatUsage> {
  const seats = await readSeats(db, organizationId, opts);
  if (!seats) return { purchased: 0, free: 0, used: 0, unlimited: false, buy: 1, short: 0, locked: null };
  const { purchased, free, used, unlimited, short, locked } = seats;
  return { purchased, free, used, unlimited, buy: firstPurchase(seats, 1), short, locked };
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
  return ((await readSeats(db, organizationId))?.locked ?? null) !== null;
}

/**
 * How many seats a first purchase must be for. It covers whoever the free seat was
 * covering, or an owner who pays for one more technician would be refused, because
 * the paid seat only replaced the free one. Once the free seat is gone, paying only to
 * unlock covers the technicians already here, while `addingTechnician` also buys for
 * the new one being invited.
 */
export async function seatsNeededToBuy(
  db: SeatDb,
  organizationId: string,
  requested: number,
  opts: { addingTechnician?: boolean } = {},
): Promise<number> {
  const seats = await readSeats(db, organizationId);
  return seats ? firstPurchase(seats, requested, opts.addingTechnician) : requested;
}
