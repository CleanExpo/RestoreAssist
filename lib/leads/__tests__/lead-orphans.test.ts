/**
 * RA-8011 Slice C: the "Needs attention" report against real Postgres
 * (PGlite, both lead migrations from disk). Reach comes from the shared WHO
 * table (helpers/who-reach.ts). Every kind is checked with its paired
 * negative in the same seed, so a filter that reported everything, or
 * nothing, fails a case.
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

vi.mock("@/lib/auth/assert-tenancy", async (orig) =>
  (await import("./helpers/who-reach")).withWhoReach(await orig()),
);

import { reachCalls } from "./helpers/who-reach";
import { findLeadOrphans, LEAD_ORPHAN_KINDS, type LeadOrphanKind } from "../lead-orphans";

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
  reachCalls.length = 0;
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function report(actor: string, options: { window?: number } = {}) {
  const out = await findLeadOrphans(as(actor), options);
  if (!out.ok) throw new Error(`report failed: ${out.status} ${out.stage}`);
  return out.data.kinds;
}

const ids = (kinds: Awaited<ReturnType<typeof report>>, kind: LeadOrphanKind) =>
  kinds[kind].items.map((i) => i.leadId);

const exec = (sql: string) => db.sql.exec(sql);

describe("RA-8011 orphans: each kind with its paired negative", () => {
  it("CLIENT_ARCHIVED: an open lead on an archived client, not a won one or an active client's", async () => {
    await seedLead(db, "l-open");
    await seedLead(db, "l-won", { stage: "WON" });
    await seedLead(db, "l-lost", { stage: "LOST", lostReason: "Went elsewhere" });
    await seedLead(db, "l-m", { clientId: "c-m", createdByUserId: "manager-a" });
    await exec(`UPDATE "Client" SET "status" = 'ARCHIVED' WHERE "id" = 'c-a'`);
    const kinds = await report("admin-a");
    expect(ids(kinds, "CLIENT_ARCHIVED")).toEqual(["l-open"]);
    expect(kinds.CLIENT_ARCHIVED).toMatchObject({ count: 1, truncated: false });
  });

  it("CLIENT_OWNER_LEFT: the owner left and no active member can pick it up", async () => {
    await seedLead(db, "l-t", { clientId: "c-t", createdByUserId: "tech-a" });
    await seedLead(db, "l-a");
    // tech-a owns c-t, which has no workspace; admin-a owns c-a, which is in
    // w-a where manager-a is still an ACTIVE member.
    await exec(`UPDATE "User" SET "organizationLeftAt" = '2026-12-06T00:00:00Z' WHERE "id" IN ('tech-a', 'admin-a')`);
    expect(ids(await report("admin-a"), "CLIENT_OWNER_LEFT")).toEqual(["l-t"]);

    await exec(`UPDATE "WorkspaceMember" SET "status" = 'REMOVED' WHERE "id" = 'wm-manager-a'`);
    // Same creation time, so newest-first falls back to id, descending.
    const kinds = await report("admin-a");
    expect(ids(kinds, "CLIENT_OWNER_LEFT")).toEqual(["l-t", "l-a"]);
    expect(kinds.CLIENT_OWNER_LEFT.count).toBe(2);
  });

  it("CLIENT_OWNER_LEFT: an owner who has not left is never reported", async () => {
    await seedLead(db, "l-t", { clientId: "c-t", createdByUserId: "tech-a" });
    expect((await report("admin-a")).CLIENT_OWNER_LEFT).toEqual({ items: [], count: 0, truncated: false });
  });

  it("WON_JOB_GONE: a won lead with no job, not one with its job", async () => {
    await seedLead(db, "l-gone", { stage: "WON" });
    await seedLead(db, "l-kept", { stage: "WON", inspectionId: "j-a" });
    expect(ids(await report("admin-a"), "WON_JOB_GONE")).toEqual(["l-gone"]);
  });

  it("WON_JOB_DETACHED: a job moved to another client or to none, not a job still on the lead's client", async () => {
    await seedLead(db, "l-same", { stage: "WON", inspectionId: "j-a" });
    await seedLead(db, "l-moved", { stage: "WON", inspectionId: "j-a2", createdAt: "2026-12-07T02:00:00Z" });
    await seedLead(db, "l-none", { clientId: "c-m", createdByUserId: "manager-a", stage: "WON", inspectionId: "j-m" });
    await exec(`UPDATE "Inspection" SET "clientId" = 'c-m' WHERE "id" = 'j-a2'`);
    await exec(`UPDATE "Inspection" SET "clientId" = NULL WHERE "id" = 'j-m'`);
    const kinds = await report("admin-a");
    expect(ids(kinds, "WON_JOB_DETACHED")).toEqual(["l-moved", "l-none"]);
    expect(kinds.WON_JOB_DETACHED).toMatchObject({ count: 2, truncated: false });
  });

  it("JOB_WITHOUT_LEAD: a job created since the client's earliest open lead, not older jobs or a won-into job", async () => {
    await seedLead(db, "l-open", { createdAt: "2026-12-05T00:00:00Z" });
    await seedLead(db, "l-later", { createdAt: "2026-12-06T00:00:00Z" });
    await exec(
      `INSERT INTO "Inspection" ("id", "clientId", "userId", "inspectionNumber", "propertyAddress", "createdAt") VALUES ('j-new', 'c-a', 'admin-a', 'NIR-A3', '5 Example St', '2026-12-06T09:00:00Z'), ('j-won', 'c-a', 'admin-a', 'NIR-A4', '6 Example St', '2026-12-06T10:00:00Z')`,
    );
    await seedLead(db, "l-won", { stage: "WON", inspectionId: "j-won" });
    const kinds = await report("admin-a");
    // j-a and j-a2 (1 December) predate the open lead; j-won is linked.
    expect(kinds.JOB_WITHOUT_LEAD.items).toEqual([
      { leadId: "l-open", stage: "NEW", clientId: "c-a", inspectionId: "j-new" },
    ]);
  });

  it("JOB_WITHOUT_LEAD: a client with no open lead reports none of its jobs", async () => {
    await seedLead(db, "l-won", { stage: "WON", inspectionId: "j-a" });
    expect((await report("admin-a")).JOB_WITHOUT_LEAD).toEqual({ items: [], count: 0, truncated: false });
  });
});

describe("RA-8011 orphans: windows and truncation come from the caller's own rows", () => {
  it("a full window says the kind may be incomplete", async () => {
    for (const n of [1, 2, 3]) {
      await seedLead(db, `l-w${n}`, { stage: "WON", inspectionId: null });
    }
    // WON_JOB_GONE is exact; WON_JOB_DETACHED reads a window of won leads with a job.
    await seedLead(db, "l-j1", { stage: "WON", inspectionId: "j-a" });
    await seedLead(db, "l-j2", { stage: "WON", inspectionId: "j-a2" });
    expect((await report("admin-a", { window: 2 })).WON_JOB_DETACHED.truncated).toBe(true);
    expect((await report("admin-a", { window: 3 })).WON_JOB_DETACHED.truncated).toBe(false);
  });

  it("another business's rows never fill the caller's window", async () => {
    await seedLead(db, "l-a", { stage: "WON", inspectionId: "j-a" });
    await exec(
      `INSERT INTO "Inspection" ("id", "clientId", "userId", "inspectionNumber", "propertyAddress", "createdAt") VALUES ('j-b2', 'c-b', 'admin-b', 'NIR-B2', '7 Example St', '2026-12-01T00:00:00Z'), ('j-b3', 'c-b', 'admin-b', 'NIR-B3', '8 Example St', '2026-12-01T00:00:00Z')`,
    );
    for (const [id, job] of [["l-b1", "j-b"], ["l-b2", "j-b2"], ["l-b3", "j-b3"]]) {
      await seedLead(db, id, { clientId: "c-b", createdByUserId: "admin-b", stage: "WON", inspectionId: job, createdAt: "2026-12-08T00:00:00Z" });
    }
    expect((await report("admin-a", { window: 2 })).WON_JOB_DETACHED).toEqual({
      items: [],
      count: 0,
      truncated: false,
    });
  });
});

describe("RA-8011 orphans: tenancy and payload", () => {
  async function seedEveryKind() {
    await seedLead(db, "l-arch");
    await exec(`UPDATE "Client" SET "status" = 'ARCHIVED' WHERE "id" = 'c-a'`);
    await seedLead(db, "l-gone", { stage: "WON" });
  }

  it("another business's admin sees none of business A's ids", async () => {
    await seedEveryKind();
    const kinds = await report("admin-b");
    for (const kind of LEAD_ORPHAN_KINDS) expect(kinds[kind].items).toEqual([]);
  });

  it("is single-tenant: a platform operator gets its own organisation, and no operator line", async () => {
    await seedEveryKind();
    const kinds = await report("operator");
    for (const kind of LEAD_ORPHAN_KINDS) expect(kinds[kind].items).toEqual([]);
    expect(reachCalls).toEqual([{ kind: "read", userId: "operator", singleTenant: true }]);
    expect(warn.mock.calls.filter(([tag]) => String(tag).startsWith("[tenancy.lead_operator"))).toEqual([]);
  });

  it("every row carries exactly the lead's id, stage, client and job, nothing else", async () => {
    await seedEveryKind();
    const kinds = await report("admin-a");
    const rows = LEAD_ORPHAN_KINDS.flatMap((k) => kinds[k].items);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual(["clientId", "inspectionId", "leadId", "stage"]);
    }
    expect(JSON.stringify(kinds)).not.toContain("Burst pipe");
  });

  it("every kind is present, with items, count and truncated", async () => {
    const kinds = await report("admin-a");
    expect(Object.keys(kinds).sort()).toEqual([...LEAD_ORPHAN_KINDS].sort());
    for (const kind of LEAD_ORPHAN_KINDS) {
      expect(Object.keys(kinds[kind]).sort()).toEqual(["count", "items", "truncated"]);
    }
  });

  it("no session is 401", async () => {
    expect(await findLeadOrphans(null)).toMatchObject({ ok: false, status: 401 });
  });
});

describe("RA-8011 orphans: all or nothing, bounded", () => {
  it("one failing read fails the whole report, never a partial one", async () => {
    await seedLead(db, "l-open");
    await exec(`ALTER TABLE "Inspection" RENAME TO "Inspection_hidden"`);
    try {
      expect(await findLeadOrphans(as("admin-a"))).toMatchObject({
        ok: false,
        status: 500,
        stage: "orphans-read",
      });
    } finally {
      await exec(`ALTER TABLE "Inspection_hidden" RENAME TO "Inspection"`);
    }
  });

  it("sets a 3 s statement timeout as the transaction's first statement", async () => {
    // PGlite cannot be made to run a read for 3 s, so the statement is pinned.
    const statements: string[] = [];
    const real = db.prisma.$transaction.bind(db.prisma);
    vi.spyOn(db.prisma, "$transaction").mockImplementation(((fn: (tx: unknown) => unknown) =>
      (real as (f: (tx: unknown) => unknown) => unknown)(async (tx: unknown) => {
        const target = tx as Record<string | symbol, unknown>;
        return fn(
          new Proxy(target, {
            get(obj, prop) {
              const value = Reflect.get(obj, prop);
              if (prop !== "$queryRaw" || typeof value !== "function") return value;
              return (q: readonly string[], ...rest: unknown[]) => {
                statements.push(q.join("?"));
                return (value as (...x: unknown[]) => unknown).call(obj, q, ...rest);
              };
            },
          }),
        );
      })) as typeof db.prisma.$transaction);
    await report("admin-a");
    expect(statements[0]).toBe("SELECT set_config('statement_timeout', '3s', true)");
  });
});
