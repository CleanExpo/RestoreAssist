/**
 * Systems test for every section (section test programme).
 *
 * For each section in scripts/test-programme/sections.mjs, its representative endpoints are
 * checked against the systems around them:
 *   - signed out:   an owner-only endpoint must refuse (401/403, or a redirect away),
 *                   never answer 200 with data;
 *   - own tenant:   tenant A gets the endpoint's declared answer (the control for B);
 *   - other tenant: signed in as tenant B (E2E_USER_B_EMAIL, its own business), the same
 *                   endpoint answers from an allow-list (a job address: 403 or 404; any other:
 *                   its declared answer, 403 or 404) and must not return tenant A's data.
 *                   Tenant A owns a job with a unique id and a client with a unique name,
 *                   made fresh for this run. Isolation counts as proven only where A's own
 *                   answer carries one of those markers; every endpoint is annotated with
 *                   "proven" or "not measured", and the job and client endpoints must be proven;
 *   - public pages: an anonymous endpoint must carry the security headers every page
 *                   ships with (X-Frame-Options DENY, a Content-Security-Policy).
 * The tenant A owner reading its own job and client is the control: if A cannot see them,
 * B not seeing them proves nothing.
 *
 * Needs ALLOW_TEST_HELPERS=true and the seeded tenant B account (sketch-e2e.yml seeds it).
 */
import { test, expect, type APIRequestContext, type APIResponse } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { SECTIONS, byPriority } from "../../scripts/test-programme/sections.mjs";

const OWNER_A = process.env.E2E_USER_EMAIL ?? "test@restoreassist.app";
const TENANT_B = process.env.E2E_USER_B_EMAIL ?? "e2e-tenant-b@restoreassist.app";
// Unique per worker: beforeAll runs in each worker, and two workers can load this file in
// the same millisecond (observed: a duplicate client email failed one worker's setup).
const RUN = `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
const JOB_A = `systems-job-a-${RUN}`;
const CLIENT_A = `Systems Marker Client ${RUN}`;

type Endpoint = { path: string; as: "anon" | "owner"; expect: number[]; headers?: Record<string, string>; rateLimit?: { max: number; windowS: number } };
type Section = { id: string; name: string; stress: Endpoint[] };

async function signIn(request: APIRequestContext, baseURL: string, role: "ADMIN" | "USER", email: string) {
  const res = await request.post("/api/test/sign-in-as", { data: { role, email }, failOnStatusCode: false });
  expect(res.status(), `sign-in-as ${email}: ${await res.text()}`).toBe(200);
  const token = (res.headers()["set-cookie"] || "").match(/next-auth\.session-token=([^;]+)/)?.[1];
  expect(token, "session cookie").toBeTruthy();
  // Both names: see e2e/programme/staff-no-billing.spec.ts mirrorSessionCookie.
  return { cookie: `__Secure-next-auth.session-token=${token}; next-auth.session-token=${token}`, origin: new URL(baseURL).origin };
}

const fill = (p: string) => p.replace("{inspectionId}", JOB_A);
const get = (request: APIRequestContext, url: string, cookie?: string, extra: Record<string, string> = {}): Promise<APIResponse> =>
  request.get(url, { headers: { ...extra, ...(cookie ? { cookie } : {}) }, maxRedirects: 0, failOnStatusCode: false });

let A: { cookie: string; origin: string } | undefined;
let B: { cookie: string; origin: string } | undefined;

// Runs once per worker, so every section test below is independent: one red section does
// not stop the others from reporting.
test.beforeAll("tenant A owns a fresh job and client; tenant B is a separate business", async ({ playwright, baseURL }) => {
  if (process.env.ALLOW_TEST_HELPERS !== "true") return;
  const request = await playwright.request.newContext({ baseURL });
  A = await signIn(request, baseURL!, "ADMIN", OWNER_A);
  B = await signIn(request, baseURL!, "USER", TENANT_B);
  const seeded = await request.post("/api/test/seed-inspection", { data: { inspectionId: JOB_A }, headers: { cookie: A.cookie }, failOnStatusCode: false });
  expect(seeded.status(), await seeded.text()).toBe(200);
  const client = await request.post("/api/clients", {
    data: { name: CLIENT_A, email: `systems-${RUN}@example.com` },
    headers: { cookie: A.cookie, origin: A.origin, "idempotency-key": randomUUID() },
    failOnStatusCode: false,
  });
  expect([200, 201], `create client: ${client.status()} ${await client.text()}`).toContain(client.status());

  // Control: A sees its own job and client.
  const ownJob = await get(request, `/api/inspections/${JOB_A}`, A.cookie);
  expect(ownJob.status()).toBe(200);
  expect(await ownJob.text()).toContain(JOB_A);
  const ownClients = await get(request, "/api/clients", A.cookie);
  expect(await ownClients.text()).toContain(CLIENT_A);
  await request.dispose();
});

for (const section of byPriority() as Section[]) {
  test(`${section.id}: signed-out refused, tenant B kept out, public pages carry security headers`, async ({ request }) => {
    test.skip(process.env.ALLOW_TEST_HELPERS !== "true", "Set ALLOW_TEST_HELPERS=true");
    expect(A && B, "setup did not complete").toBeTruthy();
    for (const e of section.stress) {
      const url = fill(e.path);
      if (e.as === "anon") {
        const res = await get(request, url, undefined, e.headers);
        // A declared limiter may already be spent by an earlier run from this address.
        const allowed = e.rateLimit ? [...e.expect, 429] : e.expect;
        expect(allowed, `${url} anonymous answered ${res.status()}`).toContain(res.status());
        const h = res.headers();
        expect(h["x-frame-options"], `${url} X-Frame-Options`).toBe("DENY");
        expect(h["content-security-policy"] ?? "", `${url} CSP`).toContain("frame-ancestors 'none'");
        continue;
      }
      // Signed out.
      const anon = await get(request, url, undefined, e.headers);
      const refused = [401, 403].includes(anon.status()) || (anon.status() >= 300 && anon.status() < 400);
      expect(refused, `${url} signed out answered ${anon.status()}: ${(await anon.text()).slice(0, 160)}`).toBe(true);

      // Control: tenant A gets the endpoint's own declared answer. Without it, nothing B gets
      // below proves anything about this endpoint.
      const own = await get(request, url, A!.cookie, e.headers);
      const ownBody = await own.text();
      expect(e.expect, `${url} for tenant A (control) answered ${own.status()}: ${ownBody.slice(0, 160)}`).toContain(own.status());

      // Other tenant: every answer is checked against an allow-list, so a crash (500) or an
      // undefined answer cannot pass. A job-specific address must refuse; any other endpoint
      // gives B its own declared answer or a refusal.
      const other = await get(request, url, B!.cookie, e.headers);
      const body = await other.text();
      const allowedForB = e.path.includes("{inspectionId}") ? [403, 404] : [...e.expect, 403, 404];
      expect(allowedForB, `${url} for tenant B answered ${other.status()}: ${body.slice(0, 160)}`).toContain(other.status());
      expect(body, `${url} leaked tenant A's job to tenant B`).not.toContain(JOB_A);
      expect(body, `${url} leaked tenant A's client to tenant B`).not.toContain(CLIENT_A);

      // The leak check is evidence of isolation only where A's own answer carries a marker.
      const marked = ownBody.includes(JOB_A) || ownBody.includes(CLIENT_A);
      const verdict = marked ? "proven" : e.path.includes("{inspectionId}") ? "proven (job address refused)" : "not measured (A's answer has no marker)";
      test.info().annotations.push({ type: "tenant-isolation", description: `${e.path}: ${verdict}` });
    }
  });
}

// Self-contained on purpose: the file runs fully parallel and CI retries a failed test in a new
// worker, so this test gathers its own proof rather than reading what other tests recorded.
test("tenant isolation is proven, not only assumed, on the job and client endpoints", async ({ request }) => {
  test.skip(process.env.ALLOW_TEST_HELPERS !== "true", "Set ALLOW_TEST_HELPERS=true");
  expect(A && B, "setup did not complete").toBeTruthy();
  for (const [path, marker] of [["/api/inspections", JOB_A], ["/api/clients", CLIENT_A]] as const) {
    const own = await get(request, path, A!.cookie);
    expect(own.status(), `${path} for tenant A`).toBe(200);
    expect(await own.text(), `${path}: tenant A must see its own marker, or B not seeing it proves nothing`).toContain(marker);
    const other = await get(request, path, B!.cookie);
    expect(other.status(), `${path} for tenant B`).toBe(200);
    expect(await other.text(), `${path} leaked tenant A's data to tenant B`).not.toContain(marker);
  }
  const job = await get(request, `/api/inspections/${JOB_A}`, B!.cookie);
  expect([403, 404], `tenant A's job address for tenant B answered ${job.status()}`).toContain(job.status());
});

test("every section in the programme was checked", () => {
  expect((byPriority() as Section[]).map((s) => s.id).sort()).toEqual((SECTIONS as Section[]).map((s) => s.id).sort());
});
