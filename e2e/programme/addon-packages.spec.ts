/**
 * Packages test (section test programme): the right package unlocks a feature and the
 * wrong one keeps it locked.
 *
 * Persona: Dana Whitfield, owner of a brand-new restoration business made for this run
 * (a fresh ADMIN account with its own workspace). Nothing else uses this business, so
 * switching its add-ons on and off cannot disturb another spec running at the same time.
 *
 * Add-on part, for each gated feature below:
 *   1. the workspace holds every OTHER add-on but not this one  -> the route answers 402
 *      ADDON_REQUIRED naming this add-on (the wrong packages do not unlock it);
 *   2. this add-on is switched on                                -> the route gets past the
 *      gate and answers its own validation error (400) for the empty body;
 *   3. this add-on is switched off again                         -> 402 again.
 * Step 2 is the control: if the route never got past the gate, steps 1 and 3 would prove
 * nothing.
 *
 * Plan part: the dashboard paywall in proxy.ts. A CANCELED or PAST_DUE subscriber opening
 * /dashboard is sent to /billing/upgrade with the matching reason; an ACTIVE subscriber
 * (the control) is not.
 *
 * Needs ALLOW_TEST_HELPERS=true and DATABASE_URL (the same database the server uses);
 * sketch-e2e.yml sets both.
 */
import { test, expect, type APIRequestContext } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { Client } from "pg";

test.describe.configure({ mode: "serial" });

const RUN = `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
const OWNER = `addon-owner-${RUN}@test.local`;
// Every value of enum AddonSku in prisma/schema.prisma.
const ALL_SKUS = ["VOICE", "TECHNICIAN_SEATS", "BOOKKEEPING", "SERVICE_CRM", "PAYMENTS", "FLOORPLAN_UNDERLAY", "CLIENT_COMMS", "CLIENT_EDUCATION", "AI_COPILOT"];

// Routes whose add-on gate sits before any outside call, and whose next check refuses an
// empty body with 400. Other add-on routes cannot be driven this way without outside
// services, so their gates are covered by unit tests instead (see the matrix):
// /api/properties/scrape sits behind a legal switch that is off by default (403 first);
// /api/elevenlabs/sfx needs the business's own ElevenLabs key after the gate;
// the bookkeeping OAuth connect checks the plan and writes rows before its gate.
const GATED = [
  { sku: "SERVICE_CRM", path: "/api/ascora/connect" },
  { sku: "SERVICE_CRM", path: "/api/dr-nrpg/connect" },
];

async function sql<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
  const client = new Client({ connectionString: process.env.DATABASE_URL, ssl: false });
  await client.connect();
  try {
    return (await client.query(text, params)).rows as T[];
  } finally {
    await client.end();
  }
}

async function signIn(request: APIRequestContext, role: "ADMIN" | "USER", email: string) {
  const res = await request.post("/api/test/sign-in-as", { data: { role, email }, failOnStatusCode: false });
  expect(res.status(), `sign-in-as ${email}: ${await res.text()}`).toBe(200);
  const token = (res.headers()["set-cookie"] || "").match(/next-auth\.session-token=([^;]+)/)?.[1];
  expect(token, "session cookie").toBeTruthy();
  // Both names: see e2e/programme/staff-no-billing.spec.ts mirrorSessionCookie.
  return `__Secure-next-auth.session-token=${token}; next-auth.session-token=${token}`;
}

async function setAddon(workspaceId: string, sku: string, active: boolean) {
  await sql(
    `insert into "FeatureEntitlement" (id, "workspaceId", sku, active, "updatedAt")
     values ($1, $2, $3::"AddonSku", $4, now())
     on conflict ("workspaceId", sku) do update set active = excluded.active, "updatedAt" = now()`,
    [`ent-${RUN}-${sku}`, workspaceId, sku, active],
  );
}

let cookie = "";
let workspaceId = "";
let origin = "";

test.beforeAll(async ({ playwright, baseURL }) => {
  test.skip(process.env.ALLOW_TEST_HELPERS !== "true", "Set ALLOW_TEST_HELPERS=true");
  test.skip(!process.env.DATABASE_URL, "Set DATABASE_URL to the server's database");
  const request = await playwright.request.newContext({ baseURL });
  origin = new URL(baseURL!).origin;
  cookie = await signIn(request, "ADMIN", OWNER);
  await request.dispose();
  const [owner] = await sql<{ id: string }>(`select id from "User" where email = $1`, [OWNER]);
  expect(owner, "the signed-in owner exists").toBeTruthy();
  workspaceId = `ws-${RUN}`;
  await sql(
    `insert into "Workspace" (id, name, slug, "ownerId", status, "updatedAt") values ($1, $2, $3, $4, 'READY', now())`,
    [workspaceId, `Whitfield Restorations ${RUN}`, `whitfield-${RUN}`, owner.id],
  );
});

test.afterAll(async () => {
  if (!workspaceId) return;
  await sql(`delete from "FeatureEntitlement" where "workspaceId" = $1`, [workspaceId]);
  await sql(`delete from "Workspace" where id = $1`, [workspaceId]);
});

for (const g of GATED) {
  test(`${g.sku}: other packages keep ${g.path} locked, its own package unlocks it`, async ({ request }) => {
    const call = () =>
      request.post(g.path, {
        data: {},
        headers: { cookie, origin, "idempotency-key": randomUUID() },
        maxRedirects: 0,
        failOnStatusCode: false,
      });

    // 1. Every other add-on on, this one off.
    for (const sku of ALL_SKUS) await setAddon(workspaceId, sku, sku !== g.sku);
    const locked = await call();
    const lockedBody = await locked.text();
    expect(locked.status(), `${g.path} without ${g.sku}: ${lockedBody.slice(0, 200)}`).toBe(402);
    expect(lockedBody).toContain("ADDON_REQUIRED");
    expect(lockedBody).toContain(g.sku);

    // 2. Control: its own add-on on, the route gets past the gate.
    await setAddon(workspaceId, g.sku, true);
    const open = await call();
    const openBody = await open.text();
    expect(open.status(), `${g.path} with ${g.sku}: ${openBody.slice(0, 200)}`).toBe(400);
    expect(openBody).not.toContain("ADDON_REQUIRED");

    // 3. Switched off again, locked again (no cached "yes").
    await setAddon(workspaceId, g.sku, false);
    const relocked = await call();
    expect(relocked.status(), `${g.path} after ${g.sku} was switched off`).toBe(402);
  });
}

// The test sign-in mints a session without the subscription claims a real login stamps
// (lib/auth.ts jwt callback). The app adds them the first time the session is read, as a
// browser does right after its first page; read it once and keep the refreshed cookie.
async function withPlanClaims(request: APIRequestContext, cookie: string) {
  const res = await request.get("/api/auth/session", { headers: { cookie }, failOnStatusCode: false });
  expect(res.status()).toBe(200);
  const token = (res.headers()["set-cookie"] || "").match(/next-auth.session-token=([^;]+)/)?.[1];
  expect(token, "the session read re-issued the cookie with the plan claims").toBeTruthy();
  return `__Secure-next-auth.session-token=${token}; next-auth.session-token=${token}`;
}

const PLANS = [
  { status: "CANCELED", reason: "canceled" },
  { status: "PAST_DUE", reason: "past-due" },
];

for (const p of PLANS) {
  test(`plan ${p.status}: the dashboard sends the owner to the upgrade page`, async ({ request }) => {
    const seed = await request.post("/api/test/seed-trial-user", { data: { daysUntilExpiry: -3, subscriptionStatus: p.status }, failOnStatusCode: false });
    expect(seed.status(), await seed.text()).toBe(200);
    const { data } = await seed.json();
    const c = await withPlanClaims(request, await signIn(request, "USER", data.email));
    const res = await request.get("/dashboard", { headers: { cookie: c }, maxRedirects: 0, failOnStatusCode: false });
    expect(res.status(), `/dashboard for ${p.status}`).toBe(307);
    expect(res.headers()["location"] ?? "").toContain(`/billing/upgrade?reason=${p.reason}`);
  });
}

test("plan ACTIVE (control): the dashboard is not paywalled", async ({ request }) => {
  const seed = await request.post("/api/test/seed-trial-user", { data: { daysUntilExpiry: 30, subscriptionStatus: "ACTIVE" }, failOnStatusCode: false });
  expect(seed.status(), await seed.text()).toBe(200);
  const { data } = await seed.json();
  const c = await withPlanClaims(request, await signIn(request, "USER", data.email));
  const res = await request.get("/dashboard", { headers: { cookie: c }, maxRedirects: 0, failOnStatusCode: false });
  expect(res.headers()["location"] ?? "", "/dashboard for ACTIVE").not.toContain("/billing/upgrade");
  expect(res.status()).toBeLessThan(500);
});
