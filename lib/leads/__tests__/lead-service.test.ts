/**
 * RA-8011 Slice B: the lead service against real Postgres.
 *
 * The database is PGlite (see helpers/lead-db.ts), reached through the repo's
 * own pg pool and Prisma adapter, with the lead table from the real migration.
 * That is what lets these tests see the database answer for itself: the unique
 * job link (P2002), the guarded `updateMany` count, and the row checks.
 *
 * Reach is the one thing replaced. The real reach helpers need the whole user
 * and organisation schema and have their own suite (lib/auth/__tests__/
 * lead-reach.test.ts, which runs the real filters). Here a small table gives
 * each fixture user a read filter and a write filter of the same shape the
 * helpers return, so a service that read with the wrong reach, or wrote
 * without one, changes an outcome and fails a case. The platform flag is read
 * through the REAL `isPlatformReach`.
 *
 * Fixture: business A has admin-a (owner), manager-a and tech-a, each with one
 * client (c-a, c-m, c-t). Business B has admin-b with c-b. "operator" is an
 * allowlisted support operator whose reach spans everyone.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { startLeadDb, type LeadDb } from "./helpers/lead-db";

const holder = vi.hoisted(() => ({ prisma: null as unknown }));
const complete = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: new Proxy(
    {},
    { get: (_t, prop) => (holder.prisma as Record<string | symbol, unknown>)[prop] },
  ),
}));

vi.mock("@/lib/idempotency", () => ({
  completeIdempotentSuccessInTransaction: complete,
}));

type Who = { read: string[] | null; write: string[] | null; platform?: boolean };
const ORG_A = ["admin-a", "manager-a", "tech-a"];
const WHO: Record<string, Who> = {
  "admin-a": { read: ORG_A, write: ORG_A },
  "manager-a": { read: ORG_A, write: ["manager-a"] },
  "tech-a": { read: ["tech-a"], write: ["tech-a"] },
  "admin-b": { read: ["admin-b"], write: ["admin-b"] },
  operator: { read: null, write: null, platform: true },
};

function ownersWhere(owners: string[] | null): Prisma.ClientWhereInput {
  return owners === null ? {} : { userId: { in: owners } };
}

vi.mock("@/lib/auth/assert-tenancy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/assert-tenancy")>();
  const reach = (kind: "read" | "write") => async (session: { user?: { id?: string | null } | null } | null) => {
    const who = session?.user?.id ? WHO[session.user.id] : undefined;
    if (!who) return { ok: false as const, status: 401 as const, reason: "Unauthorized" };
    return {
      ok: true as const,
      data: { client: ownersWhere(who[kind]) },
      platform: who.platform === true,
    };
  };
  return {
    ...actual,
    resolveLeadReach: reach("read"),
    resolveLeadWriteReach: reach("write"),
    resolveInspectionReach: async (session: { user?: { id?: string | null } | null } | null) => {
      const who = session?.user?.id ? WHO[session.user.id] : undefined;
      if (!who) return { ok: false as const, status: 401 as const, reason: "Unauthorized" };
      return {
        ok: true as const,
        data: who.read === null ? {} : { userId: { in: who.read } },
      };
    },
  };
});

import {
  checkLeadClientWritable,
  createLead,
  deleteLead,
  getLead,
  listLeads,
  noteLeadReplay,
  updateLead,
} from "../lead-service";

const as = (id: string) => ({ user: { id } });
const NOW = new Date("2026-12-08T01:00:00.000Z");
const T0 = new Date("2026-12-07T01:00:00.000Z");

let db: LeadDb;
let info: ReturnType<typeof vi.spyOn>;
let warn: ReturnType<typeof vi.spyOn>;
let error: ReturnType<typeof vi.spyOn>;

beforeAll(async () => {
  db = await startLeadDb();
  holder.prisma = db.prisma;
});
afterAll(async () => {
  await db?.stop();
});

beforeEach(async () => {
  await db.reset();
  complete.mockReset();
  complete.mockResolvedValue(true);
  info = vi.spyOn(console, "info").mockImplementation(() => undefined);
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  error = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function seed(
  id: string,
  fields: Record<string, string | null> = {},
): Promise<void> {
  const row: Record<string, string | null> = {
    id,
    clientId: "c-a",
    createdByUserId: "admin-a",
    source: "PHONE",
    summary: "Burst pipe in the kitchen",
    createdAt: T0.toISOString(),
    updatedAt: T0.toISOString(),
    stageChangedAt: T0.toISOString(),
    ...fields,
  };
  const cols = Object.keys(row);
  await db.sql.query(
    `INSERT INTO "Lead" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols
      .map((_, i) => `$${i + 1}`)
      .join(", ")})`,
    Object.values(row),
  );
}

async function stored(id: string) {
  // Read through Prisma, as the service does, so timestamps come back the way
  // the service and the caller see them.
  return db.prisma.lead.findUnique({ where: { id } });
}

async function leadCount(): Promise<number> {
  const { rows } = await db.sql.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM "Lead"`,
  );
  return rows[0].n;
}

const tenancyLines = () =>
  warn.mock.calls.filter(([tag]) => String(tag).startsWith("[tenancy.lead_operator"));

/** The If-Match a caller holds for a seeded lead. */
const etagOf = async (id: string): Promise<Date> =>
  (await stored(id))!.updatedAt;

const CREATE = { source: "WEB" as const, summary: "Roof leak", notes: null };

describe("createLead", () => {
  it("files the lead against a client in write reach and returns only the created shape", async () => {
    const out = await createLead(as("admin-a"), { clientId: "c-a", ...CREATE });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(Object.keys(out.data).sort()).toEqual(
      ["clientId", "createdAt", "id", "source", "stage", "updatedAt"].sort(),
    );
    const row = await stored(out.data.id);
    expect(row).toMatchObject({
      clientId: "c-a",
      createdByUserId: "admin-a",
      stage: "NEW",
      summary: "Roof leak",
    });
  });

  it("answers 404 with a field error for a client the caller may read but not write for", async () => {
    // manager-a reads c-a through the organisation, but may write only c-m.
    const refused = await createLead(as("manager-a"), { clientId: "c-a", ...CREATE });
    expect(refused).toMatchObject({
      ok: false,
      status: 404,
      stage: "client-out-of-reach",
      fields: { clientId: expect.any(String) },
    });
    expect(await leadCount()).toBe(0);
    // Positive control: the same request from the owner of that client lands.
    expect((await createLead(as("admin-a"), { clientId: "c-a", ...CREATE })).ok).toBe(true);
    expect(await leadCount()).toBe(1);
  });

  it("answers 404 for another business's client", async () => {
    const out = await createLead(as("admin-a"), { clientId: "c-b", ...CREATE });
    expect(out).toMatchObject({ ok: false, status: 404, stage: "client-out-of-reach" });
    expect(await leadCount()).toBe(0);
  });

  it("completes the idempotency record inside the same transaction as the insert", async () => {
    complete.mockImplementation(async ({ tx, responseBody }) => {
      // The insert is visible to this transaction only, not yet to the pool.
      const seen = await tx.lead.count();
      expect(seen).toBe(1);
      expect(JSON.parse(responseBody).lead.clientId).toBe("c-a");
      return true;
    });
    const out = await createLead(
      as("admin-a"),
      { clientId: "c-a", ...CREATE },
      { scope: "admin-a", key: "key-0001", path: "/api/leads", rawBody: "{}" },
    );
    expect(out.ok).toBe(true);
    expect(complete).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: "admin-a",
        key: "key-0001",
        method: "POST",
        path: "/api/leads",
        rawBody: "{}",
        responseStatus: 201,
      }),
    );
  });

  it("rolls the lead back and reports an uncertain result when the reservation was lost", async () => {
    complete.mockResolvedValue(false);
    const out = await createLead(
      as("admin-a"),
      { clientId: "c-a", ...CREATE },
      { scope: "admin-a", key: "key-0001", path: "/api/leads", rawBody: "{}" },
    );
    expect(out).toMatchObject({ ok: false, status: 409, uncertain: true });
    expect(await leadCount()).toBe(0);
    expect(info).not.toHaveBeenCalledWith("[lead.created]", expect.anything());
  });

  it("leaves exactly one lead when the completion step throws and the client retries", async () => {
    complete.mockRejectedValueOnce(new Error("connection reset"));
    const idem = { scope: "admin-a", key: "key-0001", path: "/api/leads", rawBody: "{}" };
    const first = await createLead(as("admin-a"), { clientId: "c-a", ...CREATE }, idem);
    expect(first).toMatchObject({ ok: false, status: 500 });
    expect(await leadCount()).toBe(0);
    const retry = await createLead(as("admin-a"), { clientId: "c-a", ...CREATE }, idem);
    expect(retry.ok).toBe(true);
    expect(await leadCount()).toBe(1);
  });

  it("logs the creation once, with ids and a time and nothing typed by the caller", async () => {
    const out = await createLead(as("admin-a"), {
      clientId: "c-a",
      source: "WEB",
      summary: "SUMMARY-MARKER",
      notes: "NOTES-MARKER",
    });
    if (!out.ok) throw new Error("create failed");
    const lines = info.mock.calls.filter(([tag]) => tag === "[lead.created]");
    expect(lines).toHaveLength(1);
    const payload = lines[0][1] as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual(["at", "byUserId", "leadId"]);
    expect(payload).toMatchObject({ leadId: out.data.id, byUserId: "admin-a" });
    expect(JSON.stringify(info.mock.calls)).not.toMatch(/MARKER/);
  });

  it("emits one operator write line for an operator and none for a tenant admin", async () => {
    await createLead(as("admin-a"), { clientId: "c-a", ...CREATE });
    expect(tenancyLines()).toHaveLength(0);
    const out = await createLead(as("operator"), { clientId: "c-b", ...CREATE });
    if (!out.ok) throw new Error("operator create failed");
    expect(tenancyLines()).toEqual([
      [
        "[tenancy.lead_operator_write]",
        { userId: "operator", leadId: out.data.id, action: "create" },
      ],
    ]);
  });

  it("refuses a missing session", async () => {
    expect(await createLead(null, { clientId: "c-a", ...CREATE })).toMatchObject({
      ok: false,
      status: 401,
    });
  });
});

describe("listLeads", () => {
  it("orders by createdAt then id, newest first, so a page does not drift", async () => {
    await seed("l-1", { createdAt: "2026-12-06T00:00:00Z" });
    await seed("l-2", { createdAt: "2026-12-07T00:00:00Z" });
    await seed("l-3", { createdAt: "2026-12-07T00:00:00Z" });
    // An edit moves updatedAt only; it must not move the lead in the list.
    await db.sql.query(`UPDATE "Lead" SET "updatedAt" = now() WHERE "id" = 'l-1'`);
    const out = await listLeads(as("admin-a"), { page: 1, limit: 20 });
    if (!out.ok) throw new Error("list failed");
    expect(out.data.leads.map((l) => l.id)).toEqual(["l-3", "l-2", "l-1"]);
  });

  it("pages without repeating or skipping a row", async () => {
    for (const n of [1, 2, 3, 4, 5]) await seed(`l-${n}`, { createdAt: `2026-12-0${n}T00:00:00Z` });
    const one = await listLeads(as("admin-a"), { page: 1, limit: 2 });
    const two = await listLeads(as("admin-a"), { page: 2, limit: 2 });
    const three = await listLeads(as("admin-a"), { page: 3, limit: 2 });
    if (!one.ok || !two.ok || !three.ok) throw new Error("list failed");
    expect(
      [...one.data.leads, ...two.data.leads, ...three.data.leads].map((l) => l.id),
    ).toEqual(["l-5", "l-4", "l-3", "l-2", "l-1"]);
    expect(one.data.pagination).toEqual({ page: 1, limit: 2, total: 5, pages: 3 });
  });

  it("clamps limit to 1..100", async () => {
    await seed("l-1");
    const big = await listLeads(as("admin-a"), { page: 1, limit: 5000 });
    const none = await listLeads(as("admin-a"), { page: 1, limit: 0 });
    if (!big.ok || !none.ok) throw new Error("list failed");
    expect(big.data.pagination.limit).toBe(100);
    expect(none.data.pagination.limit).toBe(1);
  });

  it("returns exactly the list shape: no notes and no lostReason", async () => {
    await seed("l-1", { notes: "NOTES-MARKER" });
    await seed("l-2", { stage: "LOST", lostReason: "REASON-MARKER" });
    const out = await listLeads(as("admin-a"), { page: 1, limit: 20 });
    if (!out.ok) throw new Error("list failed");
    for (const item of out.data.leads) {
      expect(Object.keys(item).sort()).toEqual(
        [
          "clientId", "createdAt", "id", "inspectionId", "source", "stage",
          "stageChangedAt", "summary", "updatedAt",
        ],
      );
    }
    expect(JSON.stringify(out.data)).not.toMatch(/MARKER/);
  });

  it("follows read reach: a manager sees the business, a technician only their own, B sees none of A", async () => {
    await seed("l-a", { clientId: "c-a" });
    await seed("l-m", { clientId: "c-m" });
    await seed("l-t", { clientId: "c-t" });
    await seed("l-b", { clientId: "c-b" });
    const idsFor = async (user: string) => {
      const out = await listLeads(as(user), { page: 1, limit: 20 });
      if (!out.ok) throw new Error("list failed");
      return out.data.leads.map((l) => l.id).sort();
    };
    expect(await idsFor("manager-a")).toEqual(["l-a", "l-m", "l-t"]);
    expect(await idsFor("tech-a")).toEqual(["l-t"]);
    expect(await idsFor("admin-b")).toEqual(["l-b"]);
  });

  it("filters by stage and by client inside the caller's reach", async () => {
    await seed("l-new", { clientId: "c-a" });
    await seed("l-won", { clientId: "c-a", stage: "WON", inspectionId: "j-a" });
    await seed("l-m", { clientId: "c-m" });
    const won = await listLeads(as("admin-a"), { page: 1, limit: 20, stage: "WON" });
    const mine = await listLeads(as("admin-a"), { page: 1, limit: 20, clientId: "c-m" });
    // A filter naming another business's client reveals nothing.
    const foreign = await listLeads(as("admin-a"), { page: 1, limit: 20, clientId: "c-b" });
    if (!won.ok || !mine.ok || !foreign.ok) throw new Error("list failed");
    expect(won.data.leads.map((l) => l.id)).toEqual(["l-won"]);
    expect(mine.data.leads.map((l) => l.id)).toEqual(["l-m"]);
    expect(foreign.data.leads).toEqual([]);
  });

  it("emits one operator read line for an operator and none for a tenant admin", async () => {
    await seed("l-a");
    await seed("l-b", { clientId: "c-b" });
    await listLeads(as("admin-a"), { page: 1, limit: 20 });
    expect(tenancyLines()).toHaveLength(0);
    const out = await listLeads(as("operator"), { page: 1, limit: 20 });
    if (!out.ok) throw new Error("list failed");
    expect(out.data.leads).toHaveLength(2);
    expect(tenancyLines()).toEqual([
      ["[tenancy.lead_operator_read]", { userId: "operator", count: 2, action: "list" }],
    ]);
  });
});

describe("getLead", () => {
  it("returns the whole lead to a caller in reach and 404 to another business", async () => {
    await seed("l-a", { notes: "NOTES-MARKER" });
    const mine = await getLead(as("admin-a"), "l-a");
    if (!mine.ok) throw new Error("get failed");
    expect(Object.keys(mine.data).sort()).toEqual(
      [
        "clientId", "createdAt", "id", "inspectionId", "lostReason", "notes",
        "source", "stage", "stageChangedAt", "summary", "updatedAt",
      ],
    );
    expect(mine.data.notes).toBe("NOTES-MARKER");
    expect(await getLead(as("admin-b"), "l-a")).toMatchObject({
      ok: false,
      status: 404,
      stage: "lead-not-found",
    });
    // Same answer for an id that does not exist.
    expect(await getLead(as("admin-a"), "nope")).toMatchObject({ ok: false, status: 404 });
  });

  it("emits one operator read line for an operator and none for a tenant admin", async () => {
    await seed("l-b", { clientId: "c-b" });
    await getLead(as("admin-b"), "l-b");
    expect(tenancyLines()).toHaveLength(0);
    await getLead(as("operator"), "l-b");
    expect(tenancyLines()).toEqual([
      ["[tenancy.lead_operator_read]", { userId: "operator", leadId: "l-b", action: "get" }],
    ]);
  });
});

describe("updateLead", () => {
  it("two writers with one If-Match: the first wins, the second gets 409, the stored stage is the first's", async () => {
    await seed("l-a");
    const ifMatch = await etagOf("l-a");
    const first = await updateLead(as("admin-a"), "l-a", { stage: "CONTACTED" }, ifMatch);
    const second = await updateLead(
      as("admin-a"),
      "l-a",
      { stage: "LOST", lostReason: "Went elsewhere", inspectionId: null },
      ifMatch,
    );
    expect(first.ok).toBe(true);
    expect(second).toMatchObject({ ok: false, status: 409, code: "CONFLICT", stage: "cas-stale" });
    expect((await stored("l-a"))!.stage).toBe("CONTACTED");
    expect((await stored("l-a"))!.lostReason).toBeNull();
  });

  it("a manager cannot change a colleague's lead: 403 read-only, never 409, and nothing is logged", async () => {
    await seed("l-a", { clientId: "c-a" });
    const ifMatch = await etagOf("l-a");
    const out = await updateLead(as("manager-a"), "l-a", { summary: "Edited" }, ifMatch);
    expect(out).toMatchObject({ ok: false, status: 403, code: "LEAD_READ_ONLY", stage: "lead-read-only" });
    expect((await stored("l-a"))!.summary).toBe("Burst pipe in the kitchen");
    expect(info.mock.calls.filter(([tag]) => tag === "[lead.changed]")).toHaveLength(0);
    // Positive control: the owner of that client edits the same lead.
    const owner = await updateLead(as("admin-a"), "l-a", { summary: "Edited" }, ifMatch);
    expect(owner.ok).toBe(true);
  });

  it("answers 404 for another business's lead, with a reachable control", async () => {
    await seed("l-a");
    const ifMatch = await etagOf("l-a");
    expect(await updateLead(as("admin-b"), "l-a", { summary: "Edited" }, ifMatch)).toMatchObject({
      ok: false,
      status: 404,
      stage: "lead-not-found",
    });
    expect((await stored("l-a"))!.summary).toBe("Burst pipe in the kitchen");
    expect((await updateLead(as("admin-a"), "l-a", { summary: "Edited" }, ifMatch)).ok).toBe(true);
  });

  it("a technician cannot move a colleague's lead", async () => {
    await seed("l-m", { clientId: "c-m" });
    const out = await updateLead(as("tech-a"), "l-m", { summary: "Edited" }, await etagOf("l-m"));
    expect(out).toMatchObject({ ok: false, status: 404 });
  });

  it("links a job of the same client when the lead is won", async () => {
    await seed("l-a");
    const out = await updateLead(
      as("admin-a"),
      "l-a",
      { stage: "WON", inspectionId: "j-a", lostReason: null },
      await etagOf("l-a"),
    );
    expect(out).toMatchObject({ ok: true, data: { stage: "WON", inspectionId: "j-a" } });
  });

  it("refuses a job of another client in the same business with 404", async () => {
    await seed("l-a", { clientId: "c-a" });
    const ifMatch = await etagOf("l-a");
    // j-m belongs to manager-a's client c-m: readable by admin-a, wrong client.
    const out = await updateLead(
      as("admin-a"),
      "l-a",
      { stage: "WON", inspectionId: "j-m", lostReason: null },
      ifMatch,
    );
    expect(out).toMatchObject({
      ok: false,
      status: 404,
      stage: "inspection-out-of-reach",
      fields: { inspectionId: expect.any(String) },
    });
    expect((await stored("l-a"))!.stage).toBe("NEW");
    // Positive control: the lead's own client's job links.
    const ok = await updateLead(
      as("admin-a"),
      "l-a",
      { stage: "WON", inspectionId: "j-a", lostReason: null },
      ifMatch,
    );
    expect(ok.ok).toBe(true);
  });

  it("refuses a job outside the caller's inspection reach with 404", async () => {
    // tech-a owns c-t and reads only their own jobs; j-a is admin-a's job on c-a.
    await seed("l-t", { clientId: "c-t" });
    await db.sql.query(`INSERT INTO "Inspection" VALUES ('j-t-other', 'c-t', 'admin-a')`);
    const out = await updateLead(
      as("tech-a"),
      "l-t",
      { stage: "WON", inspectionId: "j-t-other", lostReason: null },
      await etagOf("l-t"),
    );
    expect(out).toMatchObject({ ok: false, status: 404, stage: "inspection-out-of-reach" });
  });

  it("answers 409 INSPECTION_ALREADY_WON from the database's own unique violation", async () => {
    await seed("l-1", { stage: "WON", inspectionId: "j-a" });
    await seed("l-2", { clientId: "c-a" });
    const out = await updateLead(
      as("admin-a"),
      "l-2",
      { stage: "WON", inspectionId: "j-a", lostReason: null },
      await etagOf("l-2"),
    );
    expect(out).toMatchObject({
      ok: false,
      status: 409,
      code: "INSPECTION_ALREADY_WON",
      stage: "won-link-taken",
    });
    expect(out).not.toHaveProperty("err");
    expect((await stored("l-2"))!.stage).toBe("NEW");
    expect((await stored("l-2"))!.inspectionId).toBeNull();
  });

  it("refuses to move a won lead to another stage, 409 LEAD_WON_FINAL", async () => {
    await seed("l-a", { stage: "WON", inspectionId: "j-a" });
    const out = await updateLead(
      as("admin-a"),
      "l-a",
      { stage: "QUOTED", lostReason: null, inspectionId: null },
      await etagOf("l-a"),
    );
    expect(out).toMatchObject({ ok: false, status: 409, code: "LEAD_WON_FINAL", stage: "won-final" });
    const row = await stored("l-a");
    expect(row!.stage).toBe("WON");
    expect(row!.inspectionId).toBe("j-a");
  });

  it("refuses to move a won lead to another job of the same client, 409 LEAD_WON_FINAL", async () => {
    await seed("l-a", { stage: "WON", inspectionId: "j-a" });
    const out = await updateLead(
      as("admin-a"),
      "l-a",
      { stage: "WON", inspectionId: "j-a2", lostReason: null },
      await etagOf("l-a"),
    );
    expect(out).toMatchObject({ ok: false, status: 409, code: "LEAD_WON_FINAL", stage: "won-final" });
    const row = await stored("l-a");
    expect(row!.stage).toBe("WON");
    expect(row!.inspectionId).toBe("j-a");
  });

  it("answers a repeat of a landed WON write with the stored lead, whatever the If-Match", async () => {
    await seed("l-a", { stage: "WON", inspectionId: "j-a" });
    const before = await stored("l-a");
    const out = await updateLead(
      as("admin-a"),
      "l-a",
      { stage: "WON", inspectionId: "j-a", lostReason: null },
      new Date("2020-01-01T00:00:00.000Z"),
    );
    expect(out).toMatchObject({ ok: true, data: { id: "l-a", stage: "WON", inspectionId: "j-a" } });
    expect(await stored("l-a")).toEqual(before);
    expect(info.mock.calls.filter(([tag]) => tag === "[lead.changed]")).toHaveLength(0);
  });

  it("does not treat a WON write that also edits text as a retry", async () => {
    await seed("l-a", { stage: "WON", inspectionId: "j-a" });
    const out = await updateLead(
      as("admin-a"),
      "l-a",
      { stage: "WON", inspectionId: "j-a", lostReason: null, summary: "Edited" },
      new Date("2020-01-01T00:00:00.000Z"),
    );
    expect(out).toMatchObject({ ok: false, status: 409, stage: "cas-stale" });
  });

  it("sets stageChangedAt only on a real stage change, and always bumps updatedAt", async () => {
    await seed("l-a");
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    const sameStage = await updateLead(
      as("admin-a"),
      "l-a",
      { summary: "New summary", stage: "NEW", lostReason: null, inspectionId: null },
      await etagOf("l-a"),
    );
    expect(sameStage.ok).toBe(true);
    let row = await stored("l-a");
    expect(row!.stageChangedAt.toISOString()).toBe(T0.toISOString());
    expect(row!.updatedAt.toISOString()).toBe(NOW.toISOString());

    vi.setSystemTime(new Date("2026-12-08T02:00:00.000Z"));
    const moved = await updateLead(
      as("admin-a"),
      "l-a",
      { stage: "QUOTED", lostReason: null, inspectionId: null },
      await etagOf("l-a"),
    );
    expect(moved.ok).toBe(true);
    row = await stored("l-a");
    expect(row!.stageChangedAt.toISOString()).toBe("2026-12-08T02:00:00.000Z");
    expect(row!.updatedAt.toISOString()).toBe("2026-12-08T02:00:00.000Z");
  });

  it("logs field names and stages, never values, and only after a committed write", async () => {
    await seed("l-a");
    const out = await updateLead(
      as("admin-a"),
      "l-a",
      { summary: "SUMMARY-MARKER", notes: "NOTES-MARKER" },
      await etagOf("l-a"),
    );
    expect(out.ok).toBe(true);
    const lines = info.mock.calls.filter(([tag]) => tag === "[lead.changed]");
    expect(lines).toHaveLength(1);
    const payload = lines[0][1] as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual(
      ["at", "byUserId", "fields", "fromStage", "leadId", "toStage"],
    );
    expect(payload).toMatchObject({
      leadId: "l-a",
      byUserId: "admin-a",
      fields: ["summary", "notes"],
      fromStage: "NEW",
      toStage: "NEW",
    });
    expect(JSON.stringify(info.mock.calls)).not.toMatch(/MARKER/);

    info.mockClear();
    const stale = await updateLead(as("admin-a"), "l-a", { summary: "Again" }, T0);
    expect(stale.ok).toBe(false);
    expect(info.mock.calls.filter(([tag]) => tag === "[lead.changed]")).toHaveLength(0);
  });

  it("emits one operator write line for an operator and none for a tenant admin", async () => {
    await seed("l-a");
    await seed("l-b", { clientId: "c-b" });
    await updateLead(as("admin-a"), "l-a", { summary: "Edited" }, await etagOf("l-a"));
    expect(tenancyLines()).toHaveLength(0);
    await updateLead(as("operator"), "l-b", { summary: "Edited" }, await etagOf("l-b"));
    expect(tenancyLines()).toEqual([
      ["[tenancy.lead_operator_write]", { userId: "operator", leadId: "l-b", action: "update" }],
    ]);
  });

  it("keeps a database error's quoted arguments out of the logs and the failure (A14)", async () => {
    await seed("l-a");
    const marker = "LEAKMARK-";
    // A real Prisma error that quotes its call's arguments: a column that does
    // not exist makes Prisma name the whole call, notes included. The service
    // now refuses such a patch before the store (kind A), so the store is made
    // to fail with this error instead.
    const raw = await db.prisma.lead
      .update({ where: { id: "l-a" }, data: { notes: marker, nonsense: 1 } as never })
      .catch((err: Error) => err);
    // Control: the error does quote the notes, so the assertions below can fail.
    expect(raw).toBeInstanceOf(Error);
    expect(String((raw as Error).message)).toContain(marker);
    vi.spyOn(db.prisma, "$transaction").mockRejectedValue(raw);

    const out = await updateLead(as("admin-a"), "l-a", { notes: marker }, await etagOf("l-a"));
    expect(out).toMatchObject({ ok: false, status: 500, code: "INTERNAL" });
    expect(JSON.stringify(out)).not.toContain(marker);
    expect(String((out as { err?: Error }).err?.message)).not.toContain(marker);
    expect(JSON.stringify(error.mock.calls)).not.toContain(marker);
    expect((await stored("l-a"))!.notes).toBeNull();
  });
});

describe("deleteLead", () => {
  it("removes a lead in write reach and logs the id only", async () => {
    await seed("l-a");
    const out = await deleteLead(as("admin-a"), "l-a");
    expect(out).toEqual({ ok: true, data: null });
    expect(await stored("l-a")).toBeNull();
    const lines = info.mock.calls.filter(([tag]) => tag === "[lead.deleted]");
    expect(lines).toHaveLength(1);
    expect(Object.keys(lines[0][1] as object).sort()).toEqual(["at", "byUserId", "leadId"]);
  });

  it("is 403 read-only for a manager on a colleague's lead and 404 across businesses", async () => {
    await seed("l-a");
    expect(await deleteLead(as("manager-a"), "l-a")).toMatchObject({
      ok: false,
      status: 403,
      code: "LEAD_READ_ONLY",
    });
    expect(await deleteLead(as("admin-b"), "l-a")).toMatchObject({ ok: false, status: 404 });
    expect(await stored("l-a")).not.toBeNull();
    expect(info.mock.calls.filter(([tag]) => tag === "[lead.deleted]")).toHaveLength(0);
    // Positive control.
    expect((await deleteLead(as("admin-a"), "l-a")).ok).toBe(true);
  });

  it("emits one operator write line for an operator and none for a tenant admin", async () => {
    await seed("l-a");
    await seed("l-b", { clientId: "c-b" });
    await deleteLead(as("admin-a"), "l-a");
    expect(tenancyLines()).toHaveLength(0);
    await deleteLead(as("operator"), "l-b");
    expect(tenancyLines()).toEqual([
      ["[tenancy.lead_operator_write]", { userId: "operator", leadId: "l-b", action: "delete" }],
    ]);
  });
});

describe("every export resolves reach itself (A2)", () => {
  it("answers a foreign-tenant session as not found, and a missing session as 401", async () => {
    await seed("l-a");
    const ifMatch = await etagOf("l-a");
    const foreign = as("admin-b");
    expect(await getLead(foreign, "l-a")).toMatchObject({ ok: false, status: 404 });
    expect(await updateLead(foreign, "l-a", { summary: "x" }, ifMatch)).toMatchObject({
      ok: false,
      status: 404,
    });
    expect(await deleteLead(foreign, "l-a")).toMatchObject({ ok: false, status: 404 });
    expect(await createLead(foreign, { clientId: "c-a", ...CREATE })).toMatchObject({
      ok: false,
      status: 404,
    });
    const list = await listLeads(foreign, { page: 1, limit: 20 });
    expect(list.ok && list.data.leads).toEqual([]);

    expect(await getLead(null, "l-a")).toMatchObject({ ok: false, status: 401 });
    expect(await listLeads(null, { page: 1, limit: 20 })).toMatchObject({ ok: false, status: 401 });
    expect(await updateLead(null, "l-a", { summary: "x" }, ifMatch)).toMatchObject({
      ok: false,
      status: 401,
    });
    expect(await deleteLead(null, "l-a")).toMatchObject({ ok: false, status: 401 });
    expect(await stored("l-a")).not.toBeNull();
  });
});

/**
 * RA-8011 discovery sweep (Codex, head 14c217f): one guard per kind.
 * Kind A: a rule checked only on the patch's shape or only in the route.
 * Kind B: an access decision not in force when the effect happens. The seam
 * is the moment between resolving reach and opening the transaction: the
 * caller loses write reach there, as a demotion committed mid-request would.
 */
describe("discovery kind A: the service enforces its own rules", () => {
  it("refuses a job change on a won lead that names no stage, and links nothing", async () => {
    await seed("l-a", { stage: "WON", inspectionId: "j-a" });
    for (const job of ["j-a2", "j-b"]) {
      const out = await updateLead(
        as("admin-a"),
        "l-a",
        { inspectionId: job },
        await etagOf("l-a"),
      );
      expect(out.ok).toBe(false);
      expect(out).not.toMatchObject({ status: 500 });
      expect((await stored("l-a"))!.inspectionId).toBe("j-a");
    }
  });

  it("answers a patch the parser refuses with 400, not a database error", async () => {
    await seed("l-a");
    const out = await updateLead(
      as("admin-a"),
      "l-a",
      { stage: "LOST" },
      await etagOf("l-a"),
    );
    expect(out).toMatchObject({ ok: false, status: 400, code: "VALIDATION" });
    expect((await stored("l-a"))!.stage).toBe("NEW");
  });

  it("answers ids and pages that cannot name a row without reaching the database", async () => {
    await seed("l-a");
    expect(await listLeads(as("admin-a"), { page: 1, limit: 20, clientId: "\u0000" })).toMatchObject({
      ok: false,
      status: 400,
      code: "VALIDATION",
    });
    expect(await listLeads(as("admin-a"), { page: 1e30, limit: 20 })).toMatchObject({
      ok: false,
      status: 400,
      code: "VALIDATION",
    });
    expect(await getLead(as("admin-a"), "l-a\u0000")).toMatchObject({ ok: false, status: 404 });
    expect(await deleteLead(as("admin-a"), "l-a\u0000")).toMatchObject({ ok: false, status: 404 });
    expect(
      await updateLead(as("admin-a"), "l-a\u0000", { summary: "x" }, await etagOf("l-a")),
    ).toMatchObject({ ok: false, status: 404 });
    expect(await stored("l-a")).not.toBeNull();
  });
});

describe("discovery kind B: the access decision is confirmed inside the write's transaction", () => {
  /**
   * The seam: reach has been resolved, the transaction is about to open, and
   * the caller is demoted by a committed SQL write to their own User row, as an
   * owner changing their role mid-request would.
   */
  function demoteAtTransaction(): void {
    const real = db.prisma.$transaction.bind(db.prisma);
    vi.spyOn(db.prisma, "$transaction").mockImplementation((async (...args: unknown[]) => {
      await db.sql.query(`UPDATE "User" SET "role" = 'MANAGER' WHERE "id" = 'admin-a'`);
      return (real as (...a: unknown[]) => unknown)(...args);
    }) as typeof db.prisma.$transaction);
  }

  it("a create does not land for a caller demoted before the insert", async () => {
    demoteAtTransaction();
    const out = await createLead(as("admin-a"), { clientId: "c-m", ...CREATE });
    expect(out).toMatchObject({ ok: false, status: 409, stage: "access-changed" });
    expect(await leadCount()).toBe(0);
  });

  it("an edit does not land, and returns nothing, for a caller demoted before the write", async () => {
    await seed("l-m", { clientId: "c-m", createdByUserId: "manager-a" });
    const ifMatch = await etagOf("l-m");
    demoteAtTransaction();
    const out = await updateLead(as("admin-a"), "l-m", { summary: "Changed" }, ifMatch);
    expect(out).toMatchObject({ ok: false, status: 409, stage: "access-changed" });
    expect(out).not.toHaveProperty("data");
    expect((await stored("l-m"))!.summary).toBe("Burst pipe in the kitchen");
  });

  it("a delete does not land for a caller demoted before it", async () => {
    await seed("l-m", { clientId: "c-m", createdByUserId: "manager-a" });
    demoteAtTransaction();
    const out = await deleteLead(as("admin-a"), "l-m");
    expect(out).toMatchObject({ ok: false, status: 409, stage: "access-changed" });
    expect(await stored("l-m")).not.toBeNull();
  });

  it("control: with no demotion the same writes land", async () => {
    await seed("l-m", { clientId: "c-m", createdByUserId: "manager-a" });
    expect((await createLead(as("admin-a"), { clientId: "c-m", ...CREATE })).ok).toBe(true);
    expect(
      (await updateLead(as("admin-a"), "l-m", { summary: "Changed" }, await etagOf("l-m"))).ok,
    ).toBe(true);
    expect((await deleteLead(as("admin-a"), "l-m")).ok).toBe(true);
  });

  /**
   * PGlite is one Postgres session, so a second writer cannot be made to wait
   * on these locks here. This guard pins the statements instead: each write
   * first bounds its lock waits, then locks the lead for update and the
   * client, its owner, the caller's workspace membership and the caller for
   * share, on the transaction's own connection, before it writes. A job link
   * also holds the job and the job's owner. Deleting a lock turns it red.
   * Concurrency itself is the named limit in spec A19.
   */
  type Recorded = { sql: string; rows: unknown };
  function recordStatements(): Recorded[] {
    const statements: Recorded[] = [];
    const real = db.prisma.$transaction.bind(db.prisma);
    vi.spyOn(db.prisma, "$transaction").mockImplementation(((fn: (tx: unknown) => unknown) =>
      (real as (f: (tx: unknown) => unknown) => unknown)(async (tx: unknown) => {
        // A view of this transaction's client that records each raw statement
        // and what it returned; the client itself is not modified.
        const target = tx as Record<string | symbol, unknown>;
        const recording = new Proxy(target, {
          get(obj, prop) {
            const value = Reflect.get(obj, prop);
            if ((prop !== "$queryRaw" && prop !== "$executeRaw") || typeof value !== "function") {
              return value;
            }
            return async (q: unknown, ...rest: unknown[]) => {
              const strings = Array.isArray(q)
                ? (q as readonly string[])
                : (q as { strings: readonly string[] }).strings;
              const entry: Recorded = { sql: strings.join("?"), rows: undefined };
              statements.push(entry);
              entry.rows = await (value as (...x: unknown[]) => unknown).call(obj, q, ...rest);
              return entry.rows;
            };
          },
        });
        return fn(recording);
      })) as typeof db.prisma.$transaction);
    return statements;
  }
  const has = (list: Recorded[], re: RegExp) => list.some((q) => re.test(q.sql));
  const firstIsLockTimeout = (list: Recorded[]) =>
    /^SET LOCAL lock_timeout = '2s'$/.test(list[0]?.sql ?? "");

  it("takes its row locks on the transaction's connection before writing", async () => {
    await seed("l-m", { clientId: "c-m", createdByUserId: "manager-a" });
    const statements = recordStatements();

    expect(
      (await updateLead(as("admin-a"), "l-m", { summary: "Changed" }, await etagOf("l-m"))).ok,
    ).toBe(true);
    expect(firstIsLockTimeout(statements)).toBe(true);
    expect(has(statements, /FROM "Lead" .*FOR UPDATE/)).toBe(true);
    expect(has(statements, /FROM "Client" .*FOR SHARE OF c, u/)).toBe(true);
    expect(has(statements, /FROM "WorkspaceMember" .*FOR SHARE OF wm/)).toBe(true);
    expect(has(statements, /FROM "User" .*FOR SHARE/)).toBe(true);

    statements.length = 0;
    expect((await createLead(as("admin-a"), { clientId: "c-m", ...CREATE })).ok).toBe(true);
    expect(firstIsLockTimeout(statements)).toBe(true);
    expect(has(statements, /FROM "Client" .*FOR SHARE OF c, u/)).toBe(true);
    expect(has(statements, /FROM "WorkspaceMember" .*FOR SHARE OF wm/)).toBe(true);
    expect(has(statements, /FROM "User" .*FOR SHARE/)).toBe(true);

    statements.length = 0;
    expect((await deleteLead(as("admin-a"), "l-m")).ok).toBe(true);
    expect(firstIsLockTimeout(statements)).toBe(true);
    expect(has(statements, /FROM "Lead" .*FOR UPDATE/)).toBe(true);
    expect(has(statements, /FROM "WorkspaceMember" .*FOR SHARE OF wm/)).toBe(true);
    expect(has(statements, /FROM "User" .*FOR SHARE/)).toBe(true);
  });

  it("the membership lock holds the caller's own member row of the client's workspace", async () => {
    // c-a is in workspace w-a, where manager-a is an ACTIVE member. Whether
    // the write is then allowed is reach's answer; the lock comes first.
    await seed("l-a");
    const statements = recordStatements();
    await updateLead(as("manager-a"), "l-a", { summary: "Changed" }, await etagOf("l-a"));
    const member = statements.find((q) => /FROM "WorkspaceMember" .*FOR SHARE OF wm/.test(q.sql));
    expect(member?.rows).toEqual([{ id: "wm-manager-a" }]);

    // A caller with no membership of that workspace holds nothing there.
    statements.length = 0;
    await updateLead(as("admin-a"), "l-a", { summary: "Again" }, await etagOf("l-a"));
    const none = statements.find((q) => /FROM "WorkspaceMember" .*FOR SHARE OF wm/.test(q.sql));
    expect(none?.rows).toEqual([]);
  });

  it("linking a job holds the job and the job's owner before checking reach", async () => {
    await seed("l-a", { stage: "QUOTED" });
    const statements = recordStatements();
    expect(
      (
        await updateLead(
          as("admin-a"),
          "l-a",
          { stage: "WON", inspectionId: "j-a" },
          await etagOf("l-a"),
        )
      ).ok,
    ).toBe(true);
    expect(firstIsLockTimeout(statements)).toBe(true);
    expect(has(statements, /FROM "Inspection" WHERE "id" = \? FOR SHARE/)).toBe(true);
    const owner = statements.find((q) =>
      /FROM "User" u JOIN "Inspection" i ON i\."userId" = u\."id" .*FOR SHARE OF u/.test(q.sql),
    );
    expect(owner?.rows).toEqual([{ id: "admin-a" }]);
  });

  it("a deadlock or write conflict answers 409 to retry, never a 500", async () => {
    await seed("l-m", { clientId: "c-m", createdByUserId: "manager-a" });
    vi.spyOn(db.prisma, "$transaction").mockRejectedValue(
      Object.assign(new Error("Transaction failed due to a write conflict or a deadlock"), {
        code: "P2034",
      }),
    );
    expect(await deleteLead(as("admin-a"), "l-m")).toMatchObject({
      ok: false,
      status: 409,
      code: "CONFLICT",
      stage: "write-conflict",
    });
  });

  it("a replay check answers 404 for a client the caller can no longer write for", async () => {
    expect(await checkLeadClientWritable(as("admin-a"), "c-m")).toEqual({
      ok: true,
      data: { platform: false },
    });
    expect(await checkLeadClientWritable(as("operator"), "c-m")).toEqual({
      ok: true,
      data: { platform: true },
    });
    expect(await checkLeadClientWritable(as("manager-a"), "c-a")).toMatchObject({
      ok: false,
      status: 404,
      stage: "client-out-of-reach",
    });
    expect(await checkLeadClientWritable(as("admin-a"), "c\u0000")).toMatchObject({
      ok: false,
      status: 404,
    });
  });
});

describe("verdict round 1: every path that hands an operator lead data logs it once", () => {
  it("a WON retry by an operator logs one read line with ids only; a tenant admin's logs none", async () => {
    await seed("l-a", { stage: "WON", inspectionId: "j-a", notes: "Customer said SECRETNOTE" });
    const stale = new Date("2020-01-01T00:00:00.000Z");
    const body = { stage: "WON" as const, inspectionId: "j-a", lostReason: null };

    expect((await updateLead(as("admin-a"), "l-a", body, stale)).ok).toBe(true);
    expect(tenancyLines()).toHaveLength(0);

    expect((await updateLead(as("operator"), "l-a", body, stale)).ok).toBe(true);
    expect(tenancyLines()).toEqual([
      ["[tenancy.lead_operator_read]", { userId: "operator", leadId: "l-a", action: "won-retry" }],
    ]);
    expect(JSON.stringify(tenancyLines())).not.toContain("SECRETNOTE");
  });

  it("a replay reported for an operator logs one read line; for a tenant, none", async () => {
    noteLeadReplay({ platform: false }, "admin-a", "l-a");
    expect(tenancyLines()).toHaveLength(0);
    noteLeadReplay({ platform: true }, "operator", "l-a");
    expect(tenancyLines()).toEqual([
      ["[tenancy.lead_operator_read]", { userId: "operator", leadId: "l-a", action: "replay" }],
    ]);
  });
});
