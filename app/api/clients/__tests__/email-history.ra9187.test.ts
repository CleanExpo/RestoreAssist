/**
 * RA-9187 — an update email stays on the history of the client it was sent to,
 * whichever client the job has now. An older email with no recorded client is
 * shown on a client's history only when exactly one client of that business has
 * the address. It always stays on its job.
 *
 * Both real routes run against a fake database that evaluates their `where`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const session = vi.hoisted(() => ({ current: null as null | object }));
vi.mock("next-auth", () => ({
  getServerSession: vi.fn(async () => session.current),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/observability", () => ({ reportError: vi.fn() }));
vi.mock("@/lib/prisma", async () => ({
  prisma: (await import("@/lib/auth/__tests__/helpers/fake-tenant-db"))
    .fakePrisma,
}));

import { GET as getTimeline } from "../[id]/timeline/route";
import { GET as getActivity } from "@/app/api/inspections/[id]/activity/route";
import {
  USERS,
  seed,
  sessionFor,
} from "@/lib/auth/__tests__/helpers/fake-tenant-db";

type Row = Record<string, any>;
const ADDRESS = "shared@example.test";
const orgOf = (userId: string) =>
  USERS.find((u) => u.id === userId)?.organizationId ?? null;

const client = (id: string, email: string, over: Row = {}): Row => {
  const userId = over.userId ?? "admin-a";
  return {
    id,
    email,
    userId,
    user: { organizationId: orgOf(userId) },
    workspaceId: null,
    createdAt: new Date("2026-01-01"),
    ...over,
  };
};
const job = (id: string, clientId: string, userId = "admin-a"): Row => ({
  id,
  clientId,
  userId,
  user: { organizationId: orgOf(userId) },
  workspaceId: null,
  inspectionNumber: `NIR-${id}`,
  propertyAddress: "1 Harbour St",
  claimType: "WATER",
  createdAt: new Date("2026-02-01"),
  completedAt: null,
});
const email = (
  on: Row,
  recipient: string,
  recipientClientId: string | null,
  day: string,
  over: Row = {},
): Row => ({
  id: `${on.id}-${day}`,
  inspectionId: on.id,
  inspection: on,
  channel: "EMAIL",
  status: "SENT",
  eventType: "STEP_TRANSITION",
  recipient,
  recipientClientId,
  createdAt: new Date(`2026-03-${day}`),
  ...over,
});
function world(clients: Row[], jobs: Row[], emails: Row[]) {
  seed({
    user: USERS,
    client: clients,
    inspection: jobs,
    clientCommsLog: emails,
    auditLog: [],
  });
}

const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
async function historyOf(clientId: string, as = "admin-a"): Promise<string[]> {
  session.current = sessionFor(as);
  const res = await getTimeline(
    new NextRequest(`http://localhost/api/clients/${clientId}/timeline`),
    ctx(clientId),
  );
  expect(res.status).toBe(200);
  return (await res.json()).events
    .filter((e: Row) => e.kind === "email_sent")
    .map((e: Row) => e.at.slice(8, 10));
}
const activity = (jobId: string, as = "admin-a") => {
  session.current = sessionFor(as);
  return getActivity(
    new NextRequest(`http://localhost/api/inspections/${jobId}/activity`),
    ctx(jobId),
  );
};
async function jobShows(jobId: string): Promise<string[]> {
  const res = await activity(jobId);
  expect(res.status).toBe(200);
  return (await res.json()).activity.map((a: Row) => a.action);
}
const LABEL = "Job progress update emailed";
const UNKNOWN = `${LABEL} (client not recorded)`;

beforeEach(() => {
  session.current = null;
});

describe("a job moved from client A to client B", () => {
  const a = client("A", "a@example.test");
  const b = client("B", "b@example.test");
  const moved = job("j1", "B");

  it("recorded emails: the old one stays with A, the new one goes to B", async () => {
    world(
      [a, b],
      [moved],
      [
        email(moved, "a@example.test", "A", "02"),
        email(moved, "b@example.test", "B", "05"),
      ],
    );
    expect(await historyOf("A")).toEqual(["02"]);
    expect(await historyOf("B")).toEqual(["05"]);
    expect(await jobShows("j1")).toEqual([LABEL, LABEL]);
  });

  it("an email from before clients were recorded: one client has the address, so it stays with A", async () => {
    world([a, b], [moved], [email(moved, "A@Example.test", null, "02")]);
    expect(await historyOf("A")).toEqual(["02"]);
    expect(await historyOf("B")).toEqual([]);
    expect(await jobShows("j1")).toEqual([LABEL]);
  });

  it("a recorded client wins over a matching address", async () => {
    world([a, b], [moved], [email(moved, "b@example.test", "A", "02")]);
    expect(await historyOf("A")).toEqual(["02"]);
    expect(await historyOf("B")).toEqual([]);
  });
});

describe("old emails that cannot be tied to one client", () => {
  it.each<[string, Row]>([
    ["by the same user, in other capitals", client("B", "SHARED@example.test")],
    ["with stray spaces", client("B", ` ${ADDRESS} `)],
    ["by a colleague", client("B", ADDRESS, { userId: "tech-a" })],
  ])("two clients share the address, the second kept %s: only the job shows it", async (_n, b) => {
    const j = job("j1", "A");
    world([client("A", ADDRESS), b], [j], [email(j, ADDRESS, null, "02")]);
    expect(await historyOf("A")).toEqual([]);
    expect(await historyOf("B")).toEqual([]);
    expect(await jobShows("j1")).toEqual([UNKNOWN]);
  });

  it("a colleague's client the viewer cannot open still counts", async () => {
    const j = job("j1", "A", "tech-a");
    world(
      [client("A", ADDRESS, { userId: "tech-a" }), client("B", ADDRESS)],
      [j],
      [email(j, ADDRESS, null, "02")],
    );
    expect(await historyOf("A", "tech-a")).toEqual([]);
  });

  it("the client's address has changed: the job still shows it", async () => {
    const j = job("j1", "A");
    world(
      [client("A", "new@example.test")],
      [j],
      [email(j, "old@example.test", null, "02")],
    );
    expect(await historyOf("A")).toEqual([]);
    expect(await jobShows("j1")).toEqual([UNKNOWN]);
  });

  it("a client created after the email was sent never receives it", async () => {
    const j = job("j1", "B");
    world(
      [client("B", ADDRESS, { createdAt: new Date("2026-04-01") })],
      [j],
      [email(j, ADDRESS, null, "02")],
    );
    expect(await historyOf("B")).toEqual([]);
    expect(await jobShows("j1")).toEqual([UNKNOWN]);
  });

  it("an address that only contains the client's address is not a match", async () => {
    const j = job("j1", "A");
    world(
      [client("A", "a@example.test")],
      [j],
      [email(j, "aa@example.test", null, "02")],
    );
    expect(await historyOf("A")).toEqual([]);
  });

  it("another business's client with the address does not count, and sees nothing", async () => {
    const j = job("j1", "A");
    world(
      [client("A", ADDRESS), client("X", ADDRESS, { userId: "admin-b" })],
      [j],
      [email(j, ADDRESS, null, "02")],
    );
    expect(await historyOf("A")).toEqual(["02"]);
    expect(await historyOf("X", "admin-b")).toEqual([]);
  });
});

describe("a viewer who may not open the job sees nothing", () => {
  const a = client("A", "a@example.test");
  const foreign = job("j-b", "A", "admin-b");

  it.each([["recorded", "A"], ["not recorded", null]])(
    "client %s: absent from the client's history",
    async (_n, recorded) => {
      world([a], [foreign], [email(foreign, "a@example.test", recorded, "02")]);
      expect(await historyOf("A")).toEqual([]);
    },
  );

  it("the job's activity is 404", async () => {
    world([a], [foreign], [email(foreign, "a@example.test", "A", "02")]);
    const res = await activity("j-b");
    expect(res.status).toBe(404);
    expect(JSON.stringify(await res.json())).not.toContain("emailed");
  });
});

it("the job shows emails that were sent, never suppressed ones or an address", async () => {
  const j = job("j1", "A");
  world(
    [client("A", "a@example.test")],
    [j],
    [
      email(j, "a@example.test", "A", "02"),
      email(j, "a@example.test", "A", "03", { status: "SUPPRESSED" }),
      email(j, "a@example.test", "A", "04", { status: "PENDING" }),
    ],
  );
  const res = await activity("j1");
  const body = await res.json();
  expect(body.activity).toHaveLength(1);
  expect(JSON.stringify(body)).not.toContain("@");
});
