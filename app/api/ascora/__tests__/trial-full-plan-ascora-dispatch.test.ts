/**
 * Trial full plan (D-030) — Ascora's background dispatch points.
 *
 * Ascora is gated at connect and at the user-run sync by the SERVICE_CRM
 * add-on (requireAddon), which a current trial now passes. The webhook, the
 * labour cron and the CRON_SECRET path of /api/ascora/sync ask the same
 * question before doing work for an AscoraIntegration row, narrowed exactly
 * as the Integration dispatch check is: a business that has paid
 * (businessOwnerHasPaidHistory) keeps its pre-RA-8728 background sync; a
 * business that never paid needs the add-on now (the real requireAddon, so a
 * current trial passes and an ended one does not). There is no special case
 * for RestoreAssist's own system-level sync account: it is created ACTIVE
 * (scripts/create-system-user.ts), which is paid history.
 *
 * A failed read throws into each route's existing error path, never a skip.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "crypto";
import { NextRequest } from "next/server";

const DAY = 24 * 60 * 60 * 1000;

const h = vi.hoisted(() => ({
  users: {} as Record<string, Record<string, unknown>>,
  userReadFails: false,
  userReadFailsFor: "",
  workspaces: {} as Record<string, { id: string; name: string }>,
  entitlements: {} as Record<string, { id: string; active: boolean }>,
  integrations: [] as Record<string, unknown>[],
  jobs: [] as Record<string, unknown>[],
  integrationUpdate: vi.fn(),
  integrationFindUnique: vi.fn(),
  integrationCreate: vi.fn(),
  jobFindMany: vi.fn(),
  jobUpdate: vi.fn(),
  fetch: vi.fn(),
}));

vi.mock("next-auth", () => ({ getServerSession: async () => null }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/cron/auth", () => ({ verifyCronAuth: () => null }));
vi.mock("@/lib/webhook-audit", () => ({ recordWebhookFailure: async () => undefined }));
vi.mock("@/lib/credential-vault", () => ({
  encrypt: (v: string) => `enc:${v}`,
  decrypt: (v: string) => {
    if (v === "enc:unreadable") throw new Error("auth tag mismatch ERROR-PAYLOAD");
    return v.replace(/^enc:/, "");
  },
}));
vi.mock("@/lib/auth/account-tokens", () => ({
  isEncryptedToken: (v: string) => v.startsWith("enc:"),
}));
vi.mock("@/lib/integrations/ascora/fetch-with-retry", () => ({
  fetchAscoraWithRetry: (...a: unknown[]) => h.fetch(...a),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: {
      findUnique: async ({ where }: { where: { id?: string; email?: string } }) => {
        if (h.userReadFails || (h.userReadFailsFor && where.id === h.userReadFailsFor)) {
          throw new Error("database unavailable");
        }
        if (where.email) {
          return Object.values(h.users).find((u) => u.email === where.email) ?? null;
        }
        return h.users[where.id as string] ?? null;
      },
    },
    workspace: {
      findFirst: async ({ where }: { where: { ownerId: string } }) =>
        h.workspaces[where.ownerId] ?? null,
      findUnique: async ({ where }: { where: { id: string } }) => {
        const entry = Object.entries(h.workspaces).find(([, w]) => w.id === where.id);
        return entry ? { status: "READY", owner: h.users[entry[0]] } : null;
      },
    },
    featureEntitlement: {
      findUnique: async ({ where }: { where: { workspaceId_sku: { workspaceId: string } } }) =>
        h.entitlements[where.workspaceId_sku.workspaceId] ?? null,
    },
    cronJobRun: {
      findFirst: async () => null,
      create: async () => ({ id: "run-1" }),
      update: async () => ({}),
    },
    $executeRaw: async () => 0,
    $transaction(claim: (tx: unknown) => unknown) {
      return claim(this);
    },
    $queryRaw: async () => [{ tablename: "AscoraIntegration" }],
    ascoraIntegration: {
      findFirst: async ({ where }: { where: { isActive?: boolean } }) =>
        h.integrations.find((i) => where.isActive === undefined || i.isActive === where.isActive) ?? null,
      findMany: async () => h.integrations.filter((i) => i.isActive),
      findUnique: (...a: unknown[]) => h.integrationFindUnique(...a),
      create: (...a: unknown[]) => h.integrationCreate(...a),
      update: (...a: unknown[]) => h.integrationUpdate(...a),
    },
    ascoraJob: {
      findMany: (...a: unknown[]) => h.jobFindMany(...a),
      update: (...a: unknown[]) => h.jobUpdate(...a),
      count: async () => 0,
    },
    ascoraLineItem: { deleteMany: async () => ({ count: 0 }), create: async () => ({}) },
    scopePricingDatabase: { upsert: async () => ({}) },
  },
}));

import { POST as ascoraWebhook } from "@/app/api/webhooks/ascora/route";
import { GET as labourCron } from "@/app/api/cron/sync-ascora-labour/route";
import { POST as ascoraSync } from "@/app/api/ascora/sync/route";

/** Owners of AscoraIntegration rows. None holds a SERVICE_CRM row unless noted. */
const OWNERS: Record<string, Record<string, unknown>> = {
  "ended-trial": { subscriptionStatus: "TRIAL", trialEndsAt: new Date(Date.now() - DAY) },
  "current-trial": { subscriptionStatus: "TRIAL", trialEndsAt: new Date(Date.now() + 20 * DAY) },
  "ended-trial-with-addon": { subscriptionStatus: "TRIAL", trialEndsAt: new Date(Date.now() - DAY) },
  "past-due-paid": { subscriptionStatus: "PAST_DUE", subscriptionId: "sub_pd" },
  // ACTIVE with no Stripe subscription and no add-on row, as the system
  // sync user and a paid one-time purchase are.
  "active-no-sub": {
    subscriptionStatus: "ACTIVE",
    subscriptionEndsAt: new Date(Date.now() - 3 * DAY),
    email: "sync@restoreassist.test",
  },
};

const WEBHOOK_SECRET = "ascora-hook-secret";

function integration(owner: string) {
  return {
    id: `asc-${owner}`,
    userId: owner,
    apiKey: `enc:key-${owner}`,
    baseUrl: "https://api.ascora.com.au",
    webhookSecret: WEBHOOK_SECRET,
    isActive: true,
  };
}

function webhook(owner: string) {
  const body = JSON.stringify({ event: "job.updated", data: {} });
  return new NextRequest("http://localhost/api/webhooks/ascora", {
    method: "POST",
    body,
    headers: {
      "x-ascora-integration-id": `asc-${owner}`,
      "x-ascora-signature": `sha256=${createHmac("sha256", WEBHOOK_SECRET).update(body).digest("hex")}`,
    },
  });
}

const cronGet = () =>
  new NextRequest("http://localhost/api/cron/sync-ascora-labour", {
    method: "GET",
    headers: { authorization: "Bearer test" },
  });

const syncCronPost = () =>
  new NextRequest("http://localhost/api/ascora/sync?incremental=true", {
    method: "POST",
    headers: { authorization: "Bearer test" },
  });

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  delete process.env.ASCORA_SYNC_USER_EMAIL;
  delete process.env.ASCORA_API_KEY;
  h.users = Object.fromEntries(
    Object.entries(OWNERS).map(([id, plan]) => [
      id,
      { id, role: "ADMIN", organizationId: null, organization: null, lifetimeAccess: false, subscriptionId: null, trialEndsAt: null, ...plan },
    ]),
  );
  h.userReadFails = false;
  h.userReadFailsFor = "";
  h.workspaces = Object.fromEntries(Object.keys(OWNERS).map((id) => [id, { id: `ws-${id}`, name: id }]));
  h.entitlements = { "ws-ended-trial-with-addon": { id: "ent-1", active: true } };
  h.integrations = [];
  h.jobs = [];
  h.integrationUpdate.mockResolvedValue({});
  h.integrationFindUnique.mockImplementation(async ({ where }: { where: { id?: string; userId?: string } }) =>
    h.integrations.find((i) => i.id === where.id || i.userId === where.userId) ?? null,
  );
  h.integrationCreate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: "asc-created",
    ...data,
  }));
  h.jobFindMany.mockImplementation(async () => h.jobs);
  h.jobUpdate.mockResolvedValue({});
  h.fetch.mockResolvedValue({ json: async () => ({ success: true, jobLabours: [] }) });
});

describe("POST /api/webhooks/ascora", () => {
  it("acknowledges an ended-trial owner's event (200) and does no work", async () => {
    h.integrations = [integration("ended-trial")];
    const res = await ascoraWebhook(webhook("ended-trial"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true, eventType: "job.updated" });
    expect(h.integrationUpdate).not.toHaveBeenCalled();
  });

  it.each(["current-trial", "ended-trial-with-addon", "past-due-paid", "active-no-sub"])(
    "still records a %s owner's event",
    async (owner) => {
      h.integrations = [integration(owner)];
      const res = await ascoraWebhook(webhook(owner));
      expect(res.status).toBe(200);
      expect(h.integrationUpdate).toHaveBeenCalledTimes(1);
    },
  );

  it("sends a failed owner read down the error path (500, Ascora retries), not a skip", async () => {
    h.integrations = [integration("past-due-paid")];
    h.userReadFails = true;
    const res = await ascoraWebhook(webhook("past-due-paid"));
    expect(res.status).toBe(500);
    expect(h.integrationUpdate).not.toHaveBeenCalled();
  });
});

describe("GET /api/cron/sync-ascora-labour", () => {
  it("skips a refused owner's integration and continues with the next, fetching only its jobs with its own key", async () => {
    h.integrations = [integration("ended-trial"), integration("past-due-paid")];
    h.jobs = [{ id: "db-1", ascoraJobId: "aj-1", ascoraJobNumber: "J1", claimType: null, integrationId: "asc-past-due-paid" }];
    const res = await labourCron(cronGet());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.metadata.skippedIntegrations).toBe(1);
    expect(h.jobFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { labourSyncedAt: null, integrationId: { in: ["asc-past-due-paid"] } },
      }),
    );
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(h.fetch.mock.calls[0][1]).toMatchObject({ headers: { Auth: "key-past-due-paid" } });
  });

  it("does no Ascora work when every integration's owner is refused", async () => {
    h.integrations = [integration("ended-trial")];
    const res = await labourCron(cronGet());
    expect(res.status).toBe(200);
    expect(h.jobFindMany).not.toHaveBeenCalled();
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it("fails the run, without fetching, when the owner read fails", async () => {
    h.integrations = [integration("past-due-paid")];
    h.userReadFails = true;
    await expect(labourCron(cronGet())).rejects.toThrow();
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it("fails the run when one owner read fails beside a readable connection", async () => {
    h.integrations = [integration("past-due-paid"), integration("current-trial")];
    h.userReadFailsFor = "current-trial";
    await expect(labourCron(cronGet())).rejects.toThrow();
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it("skips only the connection whose stored key cannot be read, and logs its id alone", async () => {
    h.integrations = [
      { ...integration("current-trial"), apiKey: "enc:unreadable" },
      integration("past-due-paid"),
    ];
    h.jobs = [{ id: "db-1", ascoraJobId: "aj-1", ascoraJobNumber: "J1", claimType: null, integrationId: "asc-past-due-paid" }];
    const res = await labourCron(cronGet());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.metadata.unreadableKeyIntegrations).toBe(1);
    expect(body.metadata.skippedIntegrations).toBe(0);
    expect(h.jobFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { labourSyncedAt: null, integrationId: { in: ["asc-past-due-paid"] } },
      }),
    );
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(h.fetch.mock.calls[0][1]).toMatchObject({ headers: { Auth: "key-past-due-paid" } });
    const logged = [console.error, console.warn, console.log]
      .flatMap((spy) => vi.mocked(spy).mock.calls)
      .map((call) => call.map(String).join(" "));
    expect(logged.filter((line) => line.includes("asc-current-trial"))).toHaveLength(1);
    expect(logged.join(" ")).not.toMatch(/enc:unreadable|ERROR-PAYLOAD/);
  });

  it("fails the run when no permitted connection has a readable key", async () => {
    h.integrations = [
      { ...integration("current-trial"), apiKey: "enc:unreadable" },
      integration("ended-trial"),
    ];
    await expect(labourCron(cronGet())).rejects.toThrow();
    expect(h.jobFindMany).not.toHaveBeenCalled();
    expect(h.fetch).not.toHaveBeenCalled();
  });
});

describe("POST /api/ascora/sync, CRON_SECRET path", () => {
  it("skips (200, success, nothing imported) when the integration's owner is refused", async () => {
    h.integrations = [integration("ended-trial")];
    const res = await ascoraSync(syncCronPost());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, skipped: true, jobsImported: 0 });
    expect(h.integrationFindUnique).not.toHaveBeenCalled();
    expect(h.fetch).not.toHaveBeenCalled();
  });

  /** The Ascora key the first outbound call was made with. */
  const firstAuthKey = () =>
    (h.fetch.mock.calls[0]?.[1] as { headers: { Auth: string } } | undefined)?.headers.Auth;
  /** Give an owner a supported country so the route reaches its first Ascora call. */
  const localise = (owner: string) => {
    h.users[owner].organization = { country: "AU" };
  };

  // Past the gate: the route calls Ascora with the key of the row it checked.
  it.each(["ended-trial-with-addon", "past-due-paid", "current-trial", "active-no-sub"])(
    "goes on to sync for a %s owner, with the checked row's key",
    async (owner) => {
      h.integrations = [integration(owner)];
      localise(owner);
      await ascoraSync(syncCronPost());
      expect(h.fetch).toHaveBeenCalled();
      expect(firstAuthKey()).toBe(`key-${owner}`);
    },
  );

  // Codex round 3 (P1): the check ran on the findFirst row, then the key came
  // from a second findUnique by userId, which can return a row written after
  // the check. The row checked must be the row whose key is used, with no
  // second read between them.
  it("uses the row it checked, never a row read after the check", async () => {
    h.integrations = [integration("past-due-paid")];
    localise("past-due-paid");
    h.integrationFindUnique.mockResolvedValue({
      ...integration("past-due-paid"),
      id: "asc-replaced",
      apiKey: "enc:replaced-key",
    });
    await ascoraSync(syncCronPost());
    expect(h.integrationFindUnique).not.toHaveBeenCalled();
    expect(firstAuthKey()).toBe("key-past-due-paid");
  });

  describe("env bootstrap (no integration row yet)", () => {
    beforeEach(() => {
      process.env.ASCORA_API_KEY = "env-key";
      process.env.ASCORA_SYNC_USER_EMAIL = "sync@restoreassist.test";
    });

    it("creates the row from env, checks that row, and calls Ascora with its key", async () => {
      localise("active-no-sub");
      await ascoraSync(syncCronPost());
      expect(h.integrationCreate).toHaveBeenCalledTimes(1);
      expect(h.integrationCreate.mock.calls[0][0].data.userId).toBe("active-no-sub");
      expect(firstAuthKey()).toBe("env-key");
    });

    it("skips with nothing imported when the bootstrap account is refused", async () => {
      h.users["ended-trial"].email = "sync@restoreassist.test";
      delete h.users["active-no-sub"].email;
      const res = await ascoraSync(syncCronPost());
      expect(await res.json()).toMatchObject({ success: true, skipped: true, jobsImported: 0 });
      expect(h.fetch).not.toHaveBeenCalled();
    });

    it("uses an existing row for the bootstrap account rather than creating one", async () => {
      localise("active-no-sub");
      h.integrationFindUnique.mockResolvedValue({ ...integration("active-no-sub"), isActive: true });
      await ascoraSync(syncCronPost());
      expect(h.integrationCreate).not.toHaveBeenCalled();
      expect(firstAuthKey()).toBe("key-active-no-sub");
    });
  });

  it("returns the route's error response, not a skip, when the owner read fails", async () => {
    h.integrations = [integration("past-due-paid")];
    h.userReadFails = true;
    const res = await ascoraSync(syncCronPost());
    expect(res.status).toBe(500);
    expect(h.integrationFindUnique).not.toHaveBeenCalled();
  });
});
