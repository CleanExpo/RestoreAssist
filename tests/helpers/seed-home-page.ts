/**
 * RA-9200: invented data for looking at, measuring and testing the dashboard
 * home page on a THROWAWAY database (`npm run test:db`). Every name, address and
 * number is made up.
 *
 * One business with an owner, a manager and a technician, jobs in several
 * statuses, one job with missing details, a finished visit and a later visit
 * today, and one overdue invoice. The owner holds one add-on pack, and the
 * others are on offer.
 */
import type { PrismaClient } from "@prisma/client";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/** The job whose visit is still to come today. */
export const HOME_SEED_VISIT_ADDRESS = "12 Wattle Street, Toowong QLD 4066";
/** The only job with missing details. */
export const HOME_SEED_ATTENTION_ADDRESS =
  "27 Jacaranda Avenue, Indooroopilly QLD 4068";
/** The job whose visit today is already finished. */
export const HOME_SEED_DONE_VISIT_ADDRESS =
  "4/88 Boundary Street, West End QLD 4101";

const JOBS = [
  { address: HOME_SEED_VISIT_ADDRESS, status: "DRAFT", report: "DRAFT", ready: true },
  { address: HOME_SEED_DONE_VISIT_ADDRESS, status: "SCOPED", report: "DRAFT", ready: true },
  { address: HOME_SEED_ATTENTION_ADDRESS, status: "CLASSIFIED", report: "PENDING", ready: false },
  { address: "9 Harbour Road, Hamilton QLD 4007", status: "IN_BILLING", report: "APPROVED", ready: true },
  { address: "150 Old Cleveland Road, Coorparoo QLD 4151", status: "SUBMITTED", report: "PENDING", ready: true },
  { address: "33 Kedron Brook Road, Wilston QLD 4051", status: "CLOSED", report: "COMPLETED", ready: true },
] as const;

export type HomeSeed = {
  organizationId: string;
  owner: { id: string; email: string };
  manager: { id: string; email: string };
  staff: { id: string; email: string };
  clientId: string;
  visitJobId: string;
  attentionJobId: string;
};

/**
 * Give a job everything the completeness pack blocks on, apart from the date of
 * loss, which lives on its report. The facts are written here; whether they are
 * enough is decided by lib/completeness, never by this helper.
 */
export async function addJobFacts(
  db: PrismaClient,
  job: { inspectionId: string; clientId: string },
): Promise<void> {
  await db.inspection.update({
    where: { id: job.inspectionId },
    data: { clientId: job.clientId },
  });
  await db.waterDamageClassification.create({
    data: {
      inspectionId: job.inspectionId,
      waterCategory: "CAT_2",
      damageClass: "CLASS_2",
    },
  });
  await db.moistureReading.create({
    data: {
      inspectionId: job.inspectionId,
      location: "Spare room",
      surfaceType: "timber",
      moistureLevel: 11,
      depth: "Surface",
      isBaseline: true,
    },
  });
}

/** `tag` keeps two seeds in one database apart. `now` decides what "today" is. */
export async function seedHomePage(
  db: PrismaClient,
  { tag, now }: { tag: string; now: Date },
): Promise<HomeSeed> {
  const person = async (
    name: string,
    key: string,
    role: "ADMIN" | "MANAGER" | "USER",
  ) => {
    const email = `${tag}-${key}@home-seed.test`;
    const { id } = await db.user.create({
      data: {
        name,
        email,
        role,
        subscriptionStatus: "ACTIVE",
        emailVerified: now,
        productTourDismissedAt: now,
      },
      select: { id: true },
    });
    return { id, email };
  };
  const owner = await person("Robin Example", "owner", "ADMIN");
  const manager = await person("Alex Example", "manager", "MANAGER");
  const staff = await person("Sam Example", "staff", "USER");

  const { id: organizationId } = await db.organization.create({
    data: {
      name: "Example Restoration",
      ownerId: owner.id,
      setupCompletedAt: now,
    },
    select: { id: true },
  });
  await db.user.updateMany({
    where: { id: { in: [owner.id, manager.id, staff.id] } },
    data: { organizationId },
  });

  const workspace = await db.workspace.create({
    data: {
      name: "Example Restoration",
      slug: `${tag}-home-seed`,
      ownerId: owner.id,
      status: "READY",
    },
    select: { id: true },
  });
  await db.featureEntitlement.create({
    data: { workspaceId: workspace.id, sku: "PAYMENTS", active: true },
  });

  const { id: clientId } = await db.client.create({
    data: {
      name: "Jordan Example",
      email: `${tag}-client@home-seed.test`,
      phone: "0400 000 000",
      userId: owner.id,
    },
    select: { id: true },
  });

  const jobIds: string[] = [];
  for (const [i, job] of JOBS.entries()) {
    const createdAt = new Date(now.getTime() - (i + 1) * DAY);
    const report = await db.report.create({
      data: {
        userId: owner.id,
        title: `Water damage, ${job.address}`,
        clientName: "Jordan Example",
        propertyAddress: job.address,
        hazardType: "water",
        insuranceType: "home",
        status: job.report,
        incidentDate: new Date(createdAt.getTime() - DAY),
        createdAt,
      },
      select: { id: true },
    });
    const { id: inspectionId } = await db.inspection.create({
      data: {
        inspectionNumber: `${tag}-00${i + 1}`,
        propertyAddress: job.address,
        propertyPostcode: job.address.slice(-4),
        claimType: "WATER",
        userId: owner.id,
        technicianId: staff.id,
        reportId: report.id,
        status: job.status,
        createdAt,
      },
      select: { id: true },
    });
    if (job.ready) await addJobFacts(db, { inspectionId, clientId });
    jobIds.push(inspectionId);
  }

  // Inside the local day whatever the hour, so "today" stays true near midnight.
  const startOfDay = new Date(now);
  startOfDay.setHours(0, 0, 0, 0);
  const lastStart = new Date(startOfDay);
  lastStart.setHours(23, 0, 0, 0);
  const laterStart = new Date(
    Math.min(now.getTime() + 2 * HOUR, lastStart.getTime()),
  );
  await db.jobAppointment.createMany({
    data: [
      {
        inspectionId: jobIds[1],
        title: "Collect equipment",
        startsAt: startOfDay,
        endsAt: new Date(startOfDay.getTime() + HOUR / 2),
        status: "COMPLETED",
        assignedUserId: staff.id,
        createdByUserId: manager.id,
      },
      {
        inspectionId: jobIds[0],
        title: "Monitoring visit",
        startsAt: laterStart,
        endsAt: new Date(laterStart.getTime() + HOUR),
        assignedUserId: staff.id,
        createdByUserId: manager.id,
      },
    ],
  });

  await db.invoice.create({
    data: {
      invoiceNumber: `${tag}-INV-1`,
      status: "OVERDUE",
      invoiceDate: new Date(now.getTime() - 30 * DAY),
      dueDate: new Date(now.getTime() - 9 * DAY),
      customerName: "Jordan Example",
      customerEmail: `${tag}-client@home-seed.test`,
      subtotalExGST: 200000,
      gstAmount: 20000,
      totalIncGST: 220000,
      amountDue: 220000,
      userId: owner.id,
      clientId,
    },
  });

  return {
    organizationId,
    owner,
    manager,
    staff,
    clientId,
    visitJobId: jobIds[0],
    attentionJobId: jobIds[2],
  };
}
