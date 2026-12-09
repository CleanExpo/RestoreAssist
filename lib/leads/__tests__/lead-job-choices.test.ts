/**
 * RA-8011 Slice C (D5): the jobs the board offers when a lead is won, against
 * real Postgres (PGlite, both lead migrations). The rule is PATCH's own: the
 * job's client is the lead's client and the job is in job reach. The last
 * case saves a choice through the real updateLead, so an offered job that
 * the save would refuse fails here.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { seedLead, startLeadDb, type LeadDb } from "./helpers/lead-db";

const holder = vi.hoisted(() => ({ prisma: null as unknown }));

vi.mock("@/lib/prisma", () => ({
  prisma: new Proxy(
    {},
    { get: (_t, prop) => (holder.prisma as Record<string | symbol, unknown>)[prop] },
  ),
}));

vi.mock("@/lib/idempotency", () => ({
  completeIdempotentSuccessInTransaction: vi.fn().mockResolvedValue(true),
}));

vi.mock("@/lib/auth/assert-tenancy", async (orig) =>
  (await import("./helpers/who-reach")).withWhoReach(await orig()),
);

import { listLeadJobChoices } from "../lead-job-choices";
import { updateLead } from "../lead-service";

const as = (id: string) => ({ user: { id } });

let db: LeadDb;
let warn: ReturnType<typeof vi.spyOn>;

beforeAll(async () => {
  db = await startLeadDb();
  holder.prisma = db.prisma;
});
afterAll(async () => {
  await db?.stop();
});
beforeEach(async () => {
  await db.reset();
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function choices(actor: string, leadId: string) {
  const out = await listLeadJobChoices(as(actor), leadId);
  if (!out.ok) throw new Error(`choices failed: ${out.status} ${out.stage}`);
  return out.data.jobs.map((j) => j.id);
}

const job = (id: string, clientId: string | null, userId: string, createdAt = "2026-12-02T00:00:00Z") =>
  db.sql.query(
    `INSERT INTO "Inspection" ("id", "clientId", "userId", "inspectionNumber", "propertyAddress", "createdAt") VALUES ($1, $2, $3, $4, '9 Example St', $5)`,
    [id, clientId, userId, `NIR-${id}`, createdAt],
  );

describe("RA-8011 job choices: the jobs a won lead may link", () => {
  it("offers the lead's client's jobs, newest first, and no other client's", async () => {
    await seedLead(db, "l-a");
    await job("j-a3", "c-a", "admin-a", "2026-12-03T00:00:00Z");
    // j-a and j-a2 share a creation time: id breaks the tie, descending.
    expect(await choices("admin-a", "l-a")).toEqual(["j-a3", "j-a2", "j-a"]);
  });

  it("leaves out a job whose report-only link gives it no client", async () => {
    await seedLead(db, "l-a");
    await job("j-report", null, "admin-a");
    expect(await choices("admin-a", "l-a")).not.toContain("j-report");
  });

  it("leaves out a job already won into another lead, keeps one won into this lead", async () => {
    await seedLead(db, "l-other", { stage: "WON", inspectionId: "j-a" });
    await seedLead(db, "l-self", { stage: "WON", inspectionId: "j-a2" });
    expect(await choices("admin-a", "l-self")).toEqual(["j-a2"]);
  });

  it("each row is the job's id, number, address and date, nothing else", async () => {
    await seedLead(db, "l-a");
    const out = await listLeadJobChoices(as("admin-a"), "l-a");
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.data.jobs[0]).toEqual({
      id: "j-a2",
      inspectionNumber: "NIR-A2",
      propertyAddress: "2 Example St",
      createdAt: "2026-12-01T00:00:00.000Z",
    });
  });

  it("every job offered is one the save accepts", async () => {
    await seedLead(db, "l-m", { clientId: "c-m", createdByUserId: "manager-a" });
    const offered = await choices("admin-a", "l-m");
    expect(offered).toEqual(["j-m"]);
    const lead = await db.prisma.lead.findUnique({ where: { id: "l-m" } });
    const saved = await updateLead(
      as("admin-a"),
      "l-m",
      { stage: "WON", inspectionId: offered[0] } as never,
      lead!.updatedAt,
    );
    expect(saved.ok).toBe(true);
  });
});

describe("RA-8011 job choices: refusals and support reads", () => {
  it("a lead the caller cannot reach is 404, the same as a missing one", async () => {
    await seedLead(db, "l-a");
    expect(await listLeadJobChoices(as("tech-a"), "l-a")).toMatchObject({ ok: false, status: 404 });
    expect(await listLeadJobChoices(as("admin-b"), "l-a")).toMatchObject({ ok: false, status: 404 });
    expect(await listLeadJobChoices(as("admin-b"), "l-nope")).toMatchObject({ ok: false, status: 404 });
  });

  it("an id with a NUL byte is 404 without a database read", async () => {
    const findFirst = vi.spyOn(db.prisma.lead, "findFirst");
    expect(await listLeadJobChoices(as("admin-a"), "l-a\u0000")).toMatchObject({ ok: false, status: 404 });
    expect(findFirst).not.toHaveBeenCalled();
  });

  it("no session is 401", async () => {
    expect(await listLeadJobChoices(null, "l-a")).toMatchObject({ ok: false, status: 401 });
  });

  it("a support operator's read is logged with the lead id; a tenant's is not", async () => {
    await seedLead(db, "l-b", { clientId: "c-b", createdByUserId: "admin-b" });
    expect(await choices("operator", "l-b")).toEqual(["j-b"]);
    expect(await choices("admin-b", "l-b")).toEqual(["j-b"]);
    expect(
      warn.mock.calls.filter(([tag]) => String(tag).startsWith("[tenancy.lead_operator")),
    ).toEqual([["[tenancy.lead_operator_read]", { userId: "operator", leadId: "l-b", action: "jobs" }]]);
  });
});
