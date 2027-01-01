/**
 * RA-9286: a DR-NRPG job is never lost because the server stopped halfway,
 * and no address, policy holder or claim number reaches the logs.
 *
 * The database here is a small in-memory one that commits a transaction only
 * when its callback finishes. `stopAt` models a stopped process: the named
 * write never lands and nothing the dead process tries afterwards lands either
 * (so clean-up code in a catch block cannot rescue it). The real-Postgres
 * races are in `route.ra9286.integration.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { createHmac } from "crypto";

type Row = Record<string, any>;
type Tables = {
  markers: Row[];
  jobs: Row[];
  inspections: Row[];
  logs: Row[];
  securityEvents: Row[];
};

const db = vi.hoisted(() => {
  const state = {
    tables: {} as Tables,
    /** `model.method` at which the process stops, or null. */
    stopAt: null as string | null,
    stopped: false,
    /** `model.method` that fails, with the error it fails with. */
    failures: new Map<string, () => Error>(),
    nextId: 0,
  };

  const unique = () =>
    Object.assign(new Error("Unique constraint failed"), { code: "P2002" });

  function client(tables: () => Tables, lock = async () => {}): any {
    const guard =
      (name: string, run: (args: any) => unknown) => async (args: any) => {
        if (state.stopAt === name) state.stopped = true;
        if (state.stopped) throw new Error("process stopped");
        const failure = state.failures.get(name);
        if (failure) throw failure();
        return run(args);
      };
    const jobByKey = (w: any) =>
      tables().jobs.find((j) =>
        w.id
          ? j.id === w.id
          : j.integrationId === w.integrationId_drNrpgJobId.integrationId &&
            j.drNrpgJobId === w.integrationId_drNrpgJobId.drNrpgJobId,
      );
    const defined = (o: Row) =>
      Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
    const sameMarker = (a: Row, b: Row) =>
      a.integrationId === b.integrationId &&
      a.drNrpgJobId === b.drNrpgJobId &&
      a.eventType === b.eventType &&
      a.eventTimestamp.getTime() === b.eventTimestamp.getTime();
    const add = (table: keyof Tables, data: Row) => {
      const row = { id: `${table}-${++state.nextId}`, ...data };
      tables()[table].push(row);
      return { ...row };
    };

    return {
      $executeRaw: async () => {
        await lock();
        return 1;
      },
      drNrpgIntegration: {
        findMany: guard("drNrpgIntegration.findMany", () => [
          { id: "integ-1", webhookSecret: "test-secret" },
        ]),
        findUnique: guard("drNrpgIntegration.findUnique", () => ({
          userId: "user-1",
        })),
        update: guard("drNrpgIntegration.update", () => ({})),
      },
      drNrpgWebhookEvent: {
        create: guard("drNrpgWebhookEvent.create", ({ data }) => {
          if (tables().markers.some((m) => sameMarker(m, data))) throw unique();
          return add("markers", data);
        }),
        deleteMany: guard("drNrpgWebhookEvent.deleteMany", ({ where }) => {
          tables().markers = tables().markers.filter(
            (m) => !sameMarker(m, where),
          );
          return { count: 1 };
        }),
      },
      drNrpgJobSync: {
        findUnique: guard("drNrpgJobSync.findUnique", ({ where }) => {
          const row = jobByKey(where);
          return row ? { ...row } : null;
        }),
        upsert: guard("drNrpgJobSync.upsert", ({ where, create, update }) => {
          const row = jobByKey(where);
          if (!row) return add("jobs", { inspectionId: null, ...create });
          return { ...Object.assign(row, defined(update)) };
        }),
        update: guard("drNrpgJobSync.update", ({ where, data }) =>
          Object.assign(jobByKey(where)!, data),
        ),
      },
      drNrpgWebhookLog: {
        create: guard("drNrpgWebhookLog.create", ({ data }) =>
          add("logs", data),
        ),
      },
      inspection: {
        create: guard("inspection.create", ({ data }) =>
          add("inspections", data),
        ),
      },
      securityEvent: {
        create: guard("securityEvent.create", ({ data }) =>
          add("securityEvents", data),
        ),
      },
    };
  }

  let queue: Promise<void> = Promise.resolve();
  const prisma = {
    ...client(() => state.tables),
    $transaction: async (run: (tx: any) => Promise<unknown>) => {
      let base = state.tables;
      let draft = structuredClone(base);
      let release = () => {};
      // One holder at a time, then a fresh view of what the last one saved.
      const lock = async () => {
        const previous = queue;
        queue = new Promise<void>((done) => (release = done));
        await previous;
        base = state.tables;
        draft = structuredClone(base);
      };
      try {
        const result = await run(client(() => draft, lock));
        if (state.stopped) throw new Error("process stopped");
        if (state.tables !== base) throw new Error("saved without the lock");
        state.tables = draft;
        return result;
      } finally {
        release();
      }
    },
  };
  return { state, prisma };
});

vi.mock("@/lib/prisma", () => ({ prisma: db.prisma }));
vi.mock("@/lib/auth/account-tokens", () => ({ isEncryptedToken: () => false }));

import { POST } from "../route";

const ADDRESS = "14 Wattlebird Crescent, Exampleton";
const HOLDER = "Marguerite Testperson";
const CLAIM = "CLM-PRIVATE-77";

function deliver(overrides: Row = {}) {
  const body = JSON.stringify({
    event: "job.dispatched",
    jobId: "job-1",
    claimNumber: CLAIM,
    policyHolder: HOLDER,
    propertyAddress: ADDRESS,
    lossType: "water",
    timestamp: new Date(baseTime).toISOString(),
    ...overrides,
  });
  const digest = createHmac("sha256", "test-secret").update(body).digest("hex");
  return POST(
    new NextRequest("http://localhost/api/webhooks/dr-nrpg", {
      method: "POST",
      body,
      headers: { "x-drnrpg-signature": `sha256=${digest}` },
    }),
  );
}

/** The process dies: whatever the handler does next is irrelevant. */
async function deliverAndStopAt(point: string, overrides: Row = {}) {
  db.state.stopAt = point;
  await deliver(overrides).catch(() => undefined);
  expect(db.state.stopped).toBe(true);
  db.state.stopAt = null;
  db.state.stopped = false;
}

let baseTime: number;
let logged: unknown[][];

beforeEach(() => {
  baseTime = Date.now() - 60_000;
  db.state.tables = {
    markers: [],
    jobs: [],
    inspections: [],
    logs: [],
    securityEvents: [],
  };
  db.state.stopAt = null;
  db.state.stopped = false;
  db.state.failures.clear();
  logged = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args) => {
      logged.push(args);
    });
  }
});

afterEach(() => vi.restoreAllMocks());

describe("RA-9286: a stopped process does not lose the job", () => {
  it.each([
    "drNrpgJobSync.upsert",
    "drNrpgIntegration.findUnique",
    "inspection.create",
    "drNrpgJobSync.update",
  ])("saves the job and its inspection once when stopped at %s", async (at) => {
    await deliverAndStopAt(at);

    const retry = await deliver();

    expect(retry.status).toBe(200);
    expect(db.state.tables.jobs).toHaveLength(1);
    expect(db.state.tables.inspections).toHaveLength(1);
    expect(db.state.tables.jobs[0].inspectionId).toBe(
      db.state.tables.inspections[0].id,
    );
  });

  it("still ignores a true duplicate of a saved job", async () => {
    await deliver();
    const again = await (await deliver()).json();

    expect(again.status).toBe("duplicate_ignored");
    expect(db.state.tables.jobs).toHaveLength(1);
    expect(db.state.tables.inspections).toHaveLength(1);
  });

  it("makes one job and one inspection from two identical events at once", async () => {
    const results = await Promise.all([deliver(), deliver()]);

    expect(results.map((res) => res.status)).toEqual([200, 200]);
    expect(db.state.tables.jobs).toHaveLength(1);
    expect(db.state.tables.inspections).toHaveLength(1);
  });

  it("keeps the newer event when an older one is processed at the same time", async () => {
    await Promise.all([
      deliver({
        event: "job.completed",
        timestamp: new Date(baseTime + 1000).toISOString(),
      }),
      deliver({ event: "job.updated", status: "in_progress" }),
    ]);

    expect(db.state.tables.jobs).toHaveLength(1);
    expect(db.state.tables.jobs[0].status).toBe("completed");
  });

  it("creates the inspection when a newer event was saved before the retry", async () => {
    await deliverAndStopAt("drNrpgJobSync.upsert");
    await deliver({
      event: "job.updated",
      status: "on_site",
      timestamp: new Date(baseTime + 1000).toISOString(),
    });

    await deliver();

    const [job] = db.state.tables.jobs;
    expect(db.state.tables.inspections).toHaveLength(1);
    expect(job.inspectionId).toBe(db.state.tables.inspections[0].id);
    // The older event fills the gap but never overwrites the newer one.
    expect(job.status).toBe("on_site");
    expect(job.lastEventType).toBe("job.updated");
  });

  it("does not open an inspection for a late dispatch of a cancelled job", async () => {
    await deliver({
      event: "job.cancelled",
      timestamp: new Date(baseTime + 1000).toISOString(),
    });
    const late = await (await deliver()).json();

    expect(late.status).toBe("duplicate_ignored");
    expect(db.state.tables.jobs[0].status).toBe("cancelled");
    expect(db.state.tables.inspections).toHaveLength(0);
  });

  it("does not let an older event overwrite a newer one", async () => {
    await deliver({
      event: "job.completed",
      timestamp: new Date(baseTime + 1000).toISOString(),
    });
    await deliver({ event: "job.updated", status: "in_progress" });

    expect(db.state.tables.jobs[0].status).toBe("completed");
  });

  it("keeps the job when only the inspection fails", async () => {
    db.state.failures.set("inspection.create", () => new Error("no inspection"));

    const res = await deliver();

    expect(res.status).toBe(200);
    expect(db.state.tables.jobs).toHaveLength(1);
    expect(db.state.tables.jobs[0].inspectionId).toBeNull();
    expect(db.state.tables.markers).toHaveLength(1);
  });
});

describe("RA-9286: no personal details in the logs", () => {
  /** Everything passed to console, with Error objects opened up. */
  const loggedText = () =>
    logged
      .flat()
      .map((a) =>
        a instanceof Error
          ? `${a.name} ${a.message} ${a.stack}`
          : typeof a === "string"
            ? a
            : JSON.stringify(a, (_k, v) =>
                v instanceof Error ? `${v.message} ${v.stack}` : v,
              ),
      )
      .join("\n");

  // Prisma prints the arguments of a rejected call inside the error message.
  const leaky = () =>
    new Error(`Invalid invocation: { a: "${ADDRESS}", b: "${HOLDER}", c: "${CLAIM}" }`);

  const cases: [string, () => Promise<unknown>][] = [
    ["an address with no postcode", () => deliver()],
    ["a missing job id", () => deliver({ jobId: undefined })],
    [
      "a duplicate",
      async () => {
        await deliver();
        await deliver();
      },
    ],
    ...[
      "drNrpgWebhookEvent.create",
      "drNrpgJobSync.upsert",
      "inspection.create",
      "drNrpgWebhookLog.create",
    ].map((point): [string, () => Promise<unknown>] => [
      `a failure at ${point}`,
      async () => {
        db.state.failures.set(point, leaky);
        await deliver().catch((e) => console.error("[framework]", e));
      },
    ]),
  ];

  it.each(cases)("logs none for %s", async (_name, run) => {
    await run();

    // Positive control: this path really does log something.
    expect(logged.length).toBeGreaterThan(0);
    for (const secret of [ADDRESS, HOLDER, CLAIM]) {
      expect(loggedText()).not.toContain(secret);
    }
  });

  it("keeps the claim number out of the failure record too", async () => {
    db.state.failures.set("drNrpgJobSync.upsert", leaky);
    const res = await deliver();

    expect(res.status).toBe(500);
    expect(db.state.tables.securityEvents).toHaveLength(1);
    const record = JSON.stringify(db.state.tables.securityEvents);
    for (const secret of [ADDRESS, HOLDER, CLAIM]) {
      expect(record).not.toContain(secret);
    }
    // Nothing half-saved, so the sender's retry starts clean.
    expect(db.state.tables.markers).toHaveLength(0);
  });
});
