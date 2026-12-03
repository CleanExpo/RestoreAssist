/**
 * RA-8755: the Sketch E2E job serves a production build (`next start`, so
 * NODE_ENV=production). Two production-only guards then read the job's env,
 * and `next dev` ran neither:
 *
 * - lib/env-check.ts validateEnvironment() refuses every request unless each
 *   REQUIRED_VARS name has a value ("Cannot start in production without").
 *   The first production-mode run failed on CLIENT_PORTAL_JWT_SECRET.
 * - lib/stripe.ts getInstance() demands a live-prefixed secret key in
 *   production. The webhook route reaches `stripe.webhooks.constructEvent`
 *   through that guard inside its try/catch, so a test-prefixed key turned a
 *   correctly signed webhook into 400 "Invalid signature".
 *
 * These tests parse the workflow with a YAML parser, load the job's env as the
 * server would see it, and run both owners themselves, so a missing name, an
 * empty value or a wrong key prefix fails here, not on the runner.
 *
 * Named limit: `${{ ... }}` expressions stay as their text (only E2E_SERVER
 * uses one), and a `$GITHUB_ENV` write is read from its printf with `%s` as
 * the default port.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import Stripe from "stripe";
import { parse } from "yaml";
import { afterEach, describe, expect, it, vi } from "vitest";
import { STRIPE_API_VERSION } from "@/lib/stripe";

const repoRoot = path.resolve(__dirname, "../..");
const workflowText = readFileSync(
  path.join(repoRoot, ".github/workflows/sketch-e2e.yml"),
  "utf8",
);

type Workflow = {
  jobs: Record<
    string,
    { env?: Record<string, unknown>; steps?: Array<{ run?: unknown }> }
  >;
};

/** The env every step of the job's server sees: job env plus $GITHUB_ENV writes. */
function serverEnv(text: string): Record<string, string> {
  const jobs = Object.values((parse(text) as Workflow).jobs);
  expect(jobs, "sketch-e2e.yml has exactly one job").toHaveLength(1);
  const [job] = jobs;
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(job.env ?? {})) {
    env[name] = value === null || value === undefined ? "" : String(value);
  }
  for (const step of job.steps ?? []) {
    if (typeof step.run !== "string") continue;
    for (const m of step.run.matchAll(
      /printf '([A-Z0-9_]+)=([^'\\]*)(?:\\n)?'[^\n]*>>\s*"\$GITHUB_ENV"/g,
    )) {
      env[m[1]] = m[2].replace("%s", "3000");
    }
  }
  return env;
}

// Set on Vercel or the sandbox only; the E2E runner has none of them, and any
// of them in this shell would change which branch of lib/stripe.ts runs.
const NOT_ON_THE_RUNNER = [
  "VERCEL",
  "VERCEL_ENV",
  "VERCEL_PROJECT_ID",
  "BILLING_MODE",
  "NEXT_PHASE",
  "NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY",
  "STRIPE_PUBLISHABLE_KEY",
];

async function loadOwnersWith(env: Record<string, string>) {
  vi.resetModules();
  for (const name of NOT_ON_THE_RUNNER) vi.stubEnv(name, undefined);
  vi.stubEnv("NODE_ENV", "production");
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  const { validateEnvironment } = await import("@/lib/env-check");
  const { stripe } = await import("@/lib/stripe");
  return { validateEnvironment, stripe };
}

/** Sign as Stripe would, then verify through the app's guarded client. */
function verifySigned(
  stripe: Stripe,
  secret: string,
): Stripe.Event {
  const payload = JSON.stringify({
    id: "evt_ra8755_env",
    object: "event",
    type: "payment_intent.succeeded",
    data: { object: {} },
  });
  const signer = new Stripe("sk_test_signer_only", {
    apiVersion: STRIPE_API_VERSION,
    typescript: true,
  });
  const header = signer.webhooks.generateTestHeaderString({ payload, secret });
  return stripe.webhooks.constructEvent(payload, header, secret);
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("Sketch E2E env satisfies the production server's own guards", () => {
  it("lib/env-check.ts validateEnvironment() accepts the job env", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { validateEnvironment } = await loadOwnersWith(serverEnv(workflowText));
    expect(validateEnvironment()).toBe(true);
  });

  it("a correctly signed webhook verifies through lib/stripe.ts", async () => {
    const env = serverEnv(workflowText);
    const { stripe } = await loadOwnersWith(env);
    expect(verifySigned(stripe, env.STRIPE_WEBHOOK_SECRET).id).toBe("evt_ra8755_env");
  });

  it("control: each guard refuses what broke the first production run", async () => {
    const env = serverEnv(workflowText);
    vi.spyOn(console, "error").mockImplementation(() => {});

    // lib/env-check.ts validates on import, as the server does at start.
    await expect(
      loadOwnersWith({ ...env, CLIENT_PORTAL_JWT_SECRET: "" }),
    ).rejects.toThrow("Cannot start in production without: CLIENT_PORTAL_JWT_SECRET");

    const testKey = await loadOwnersWith({ ...env, STRIPE_SECRET_KEY: "sk_test_ci_placeholder" });
    expect(() => verifySigned(testKey.stripe, env.STRIPE_WEBHOOK_SECRET)).toThrow(
      /must be a live key/,
    );
  });

  it("control: the reader takes values from the job env and $GITHUB_ENV writes", () => {
    const sample = [
      "jobs:",
      "  e2e:",
      "    env:",
      "      # a comment",
      "      DATABASE_URL: postgresql://x",
      '      ALLOW_TEST_HELPERS: "true"',
      "      EMPTY:",
      "    steps:",
      "      - run: printf 'NEXTAUTH_URL=http://localhost:%s\\n' \"${E2E_PORT:-3000}\" >> \"$GITHUB_ENV\"",
      "      - env:",
      "          STEP_ONLY: x",
    ].join("\n");
    expect(serverEnv(sample)).toEqual({
      DATABASE_URL: "postgresql://x",
      ALLOW_TEST_HELPERS: "true",
      EMPTY: "",
      NEXTAUTH_URL: "http://localhost:3000",
    });
  });
});
