import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import {
  DAILY_CATCH_UP_AFTER_MINUTES,
  PRODUCTION_ENABLED,
  PRODUCTION_ORIGIN,
  PRODUCTION_TICK_SCHEDULE,
  dailyCatchUpCrons,
  dailyProductionCrons,
  dailySlotStart,
  dueProductionCrons,
  manualDailyCron,
  productionWorkflowSchedules,
} from "../../lib/cron/production-schedule";
import {
  REQUEST_TIMEOUT_MS,
  triggerProductionCrons,
} from "../ci/lib/trigger-production-crons.mjs";

/**
 * RA-7645 — the live DigitalOcean site has no scheduler (D-024), so GitHub
 * Actions fires the production cron routes. These tests lock three things:
 * each job runs at its own cadence and never more often, the trigger fails
 * loudly (empty secret, any non-2xx), and a dry run sends nothing.
 */

const ROOT = process.cwd();
const WORKFLOW = join(ROOT, ".github", "workflows", "cron-production.yml");

type Step = { env?: Record<string, string>; run?: string; uses?: string; with?: Record<string, string> };
function workflow() {
  return parse(readFileSync(WORKFLOW, "utf8")) as {
    on: {
      schedule: Array<{ cron: string }>;
      workflow_dispatch: {
        inputs: {
          dry_run: { default?: boolean; type?: string };
          probe_production: { default?: boolean; type?: string };
          job: { default?: string; type?: string; options?: string[] };
        };
      };
    };
    concurrency: { group: string; "cancel-in-progress": boolean };
    jobs: Record<string, { if?: string; environment?: unknown; steps?: Step[] }>;
  };
}

function at(iso: string): Date {
  return new Date(iso);
}

function duePaths(eventSchedule: string | undefined, now: Date): string[] {
  const result = dueProductionCrons(eventSchedule, now);
  if (!result.ok) throw new Error(result.error);
  return result.jobs.map((j) => j.path).sort();
}

const EVERY_TICK = ["storage-mirror", "storage-mirror-recovery", "sync-xero-payments"];

describe("dueProductionCrons — each job at its own cadence", () => {
  it("a :00 tick fires the 15-minute, 30-minute and hourly jobs, never a daily one", () => {
    expect(duePaths(PRODUCTION_TICK_SCHEDULE, at("2026-09-22T22:00:00Z"))).toEqual(
      [...EVERY_TICK, "founding-trial-owed", "retry-failed-webhooks", "sync-invoices"].sort(),
    );
  });

  it("a :15 tick fires only the 15-minute jobs", () => {
    expect(duePaths(PRODUCTION_TICK_SCHEDULE, at("2026-09-22T22:15:00Z"))).toEqual(
      EVERY_TICK,
    );
  });

  it("a :30 tick adds the 30-minute job but not the hourly one", () => {
    expect(duePaths(PRODUCTION_TICK_SCHEDULE, at("2026-09-22T22:30:00Z"))).toEqual(
      [...EVERY_TICK, "retry-failed-webhooks"].sort(),
    );
  });

  it("a tick that GitHub starts late still counts in the slot it started in", () => {
    expect(duePaths(PRODUCTION_TICK_SCHEDULE, at("2026-09-22T22:07:41Z"))).toContain(
      "sync-invoices",
    );
  });

  it("each daily job fires only from its own schedule entry", () => {
    expect(duePaths("11 22 * * *", at("2026-09-22T22:03:00Z"))).toEqual([
      "founding-trial",
      "trial-reminders",
    ]);
    expect(duePaths("11 23 * * *", at("2026-09-22T23:40:00Z"))).toEqual(["winback"]);
    expect(duePaths("11 19 * * *", at("2026-09-22T19:00:00Z"))).toEqual([
      "pricing-setup-reminders",
    ]);
    expect(duePaths("11 20 * * *", at("2026-09-22T20:00:00Z"))).toEqual([
      "cron-watchdog",
    ]);
    expect(duePaths("11 21 * * *", at("2026-09-22T21:00:00Z"))).toEqual([
      "invoice-reminders",
    ]);
  });

  it("a manual run (no schedule) behaves like a tick and never fires a daily job", () => {
    expect(duePaths(undefined, at("2026-09-22T22:00:00Z"))).not.toContain(
      "trial-reminders",
    );
    expect(duePaths("", at("2026-09-22T22:15:00Z"))).toEqual(EVERY_TICK);
  });

  it("refuses a schedule it does not know, rather than guessing", () => {
    const result = dueProductionCrons("5 4 * * *", at("2026-09-22T04:05:00Z"));
    expect(result.ok).toBe(false);
  });

  it("over a whole day, no job runs more often than its cadence", () => {
    const fires = new Map<string, number>();
    const count = (paths: string[]) =>
      paths.forEach((p) => fires.set(p, (fires.get(p) ?? 0) + 1));

    for (let slot = 0; slot < 96; slot++) {
      const hh = String(Math.floor(slot / 4)).padStart(2, "0");
      const mm = String((slot % 4) * 15).padStart(2, "0");
      count(duePaths(PRODUCTION_TICK_SCHEDULE, at(`2026-09-22T${hh}:${mm}:00Z`)));
    }
    for (const schedule of productionWorkflowSchedules()) {
      if (schedule === PRODUCTION_TICK_SCHEDULE) continue;
      count(duePaths(schedule, at("2026-09-22T12:00:00Z")));
    }

    expect(Object.fromEntries([...fires].sort())).toEqual({
      "cron-watchdog": 1,
      "invoice-reminders": 1,
      "pricing-setup-reminders": 1,
      "retry-failed-webhooks": 48,
      "storage-mirror": 96,
      "storage-mirror-recovery": 96,
      "sync-invoices": 24,
      "sync-xero-payments": 96,
      "trial-reminders": 1,
      "founding-trial": 1,
      "founding-trial-owed": 24,
      winback: 1,
    });
  });

  it("the workflow schedules are the tick plus one entry per daily hour", () => {
    expect([...productionWorkflowSchedules()].sort()).toEqual(
      ["7,23,37,53 * * * *", "11 19 * * *", "11 20 * * *", "11 21 * * *", "11 22 * * *", "11 23 * * *"].sort(),
    );
  });
});

function recorder() {
  return { log: vi.fn(), error: vi.fn() };
}

function allOutput(write: ReturnType<typeof recorder>): string {
  return [...write.log.mock.calls, ...write.error.mock.calls]
    .map((args) => args.join(" "))
    .join("\n");
}

function okResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  };
}

describe("triggerProductionCrons", () => {
  const TICK_2200 = at("2026-09-22T22:00:00Z");

  it("fails closed without CRON_SECRET, even on a dry run", async () => {
    for (const env of [{}, { CRON_SECRET: "" }, { CRON_SECRET: "", DRY_RUN: "true" }]) {
      const write = recorder();
      const fetchImpl = vi.fn();
      const code = await triggerProductionCrons({ env, now: TICK_2200, fetchImpl, write });
      expect(code).toBe(1);
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(allOutput(write)).toMatch(/CRON_SECRET missing/);
    }
  });

  it("GETs each due route on restoreassist.app with the bearer secret", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(okResponse({ status: "completed", itemsProcessed: 2 }));
    const code = await triggerProductionCrons({
      env: { CRON_SECRET: "s3cret", CRON_EVENT_SCHEDULE: PRODUCTION_TICK_SCHEDULE },
      now: TICK_2200,
      fetchImpl,
      write: recorder(),
    });

    expect(code).toBe(0);
    const urls = fetchImpl.mock.calls.map(([url]) => url as string).sort();
    // 22:00 is the first tick of the hour, so it also asks the daily jobs
    // whose slot is an hour old to catch up (RA-8215).
    expect(urls).toEqual(
      [
        ...EVERY_TICK,
        "founding-trial-owed",
        "retry-failed-webhooks",
        "sync-invoices",
        ...dailyCatchUpCrons(TICK_2200).map((c) => c.path),
      ]
        .sort()
        .map((p) => `${PRODUCTION_ORIGIN}/api/cron/${p}`),
    );
    expect(dailyCatchUpCrons(TICK_2200).map((c) => c.path).sort()).toEqual([
      "cron-watchdog",
      "invoice-reminders",
      "pricing-setup-reminders",
      "winback",
    ]);
    for (const [url, init] of fetchImpl.mock.calls as Array<[string, RequestInit]>) {
      expect(new URL(url).origin).toBe("https://restoreassist.app");
      expect(init.method).toBe("GET");
      expect(init.headers).toEqual({ Authorization: "Bearer s3cret" });
      expect(init.signal).toBeDefined();
    }
  });

  it("waits longer than the slowest enabled route may run (sync-invoices, 300 s)", () => {
    expect(REQUEST_TIMEOUT_MS).toBeGreaterThan(300_000);
  });

  it("a failing job fails the run, but every other due job still runs", async () => {
    const fetchImpl = vi.fn(async (url: string) =>
      url.endsWith("/storage-mirror")
        ? okResponse({ error: "Internal server error" }, 500)
        : okResponse({ status: "completed" }),
    );
    const write = recorder();
    const code = await triggerProductionCrons({
      env: { CRON_SECRET: "s3cret", CRON_EVENT_SCHEDULE: PRODUCTION_TICK_SCHEDULE },
      now: TICK_2200,
      fetchImpl,
      write,
    });
    expect(code).toBe(1);
    // Six tick jobs plus four daily catch-up checks.
    expect(fetchImpl).toHaveBeenCalledTimes(10);
    expect(allOutput(write)).toMatch(/storage-mirror.*HTTP 500/);
  });

  it("a network error fails the run and the remaining jobs still run", async () => {
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(new Error("aborted"))
      .mockResolvedValue(okResponse({ status: "completed" }));
    const code = await triggerProductionCrons({
      env: { CRON_SECRET: "s3cret", CRON_EVENT_SCHEDULE: "" },
      now: at("2026-09-22T22:15:00Z"),
      fetchImpl,
      write: recorder(),
    });
    expect(code).toBe(1);
    expect(fetchImpl).toHaveBeenCalledTimes(EVERY_TICK.length);
  });

  it("an unknown schedule fails the run and calls nothing", async () => {
    const fetchImpl = vi.fn();
    const code = await triggerProductionCrons({
      env: { CRON_SECRET: "s3cret", CRON_EVENT_SCHEDULE: "5 4 * * *" },
      now: TICK_2200,
      fetchImpl,
      write: recorder(),
    });
    expect(code).toBe(1);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("a dry run lists the due jobs and calls nothing", async () => {
    const fetchImpl = vi.fn();
    const write = recorder();
    const code = await triggerProductionCrons({
      env: { CRON_SECRET: "s3cret", DRY_RUN: "true", CRON_EVENT_SCHEDULE: "11 22 * * *" },
      now: at("2026-09-22T22:02:00Z"),
      fetchImpl,
      write,
    });
    expect(code).toBe(0);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(allOutput(write)).toContain(`${PRODUCTION_ORIGIN}/api/cron/trial-reminders`);
  });

  it("a probe only calls the routes that honour ?dryRun=1", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(okResponse({ status: "dry-run" }));
    const code = await triggerProductionCrons({
      env: { CRON_SECRET: "s3cret", DRY_RUN: "true", PROBE_PRODUCTION: "true" },
      now: TICK_2200,
      fetchImpl,
      write: recorder(),
    });
    expect(code).toBe(0);
    const probed = PRODUCTION_ENABLED.filter((c) => c.supportsDryRun).map(
      (c) => `${PRODUCTION_ORIGIN}/api/cron/${c.path}?dryRun=1`,
    );
    expect(probed).toEqual([
      `${PRODUCTION_ORIGIN}/api/cron/trial-reminders?dryRun=1`,
      `${PRODUCTION_ORIGIN}/api/cron/founding-trial?dryRun=1`,
      `${PRODUCTION_ORIGIN}/api/cron/founding-trial-owed?dryRun=1`,
      `${PRODUCTION_ORIGIN}/api/cron/invoice-reminders?dryRun=1`,
    ]);
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual(probed);
  });

  it("never prints the secret or a success body (the repo and its logs are public)", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(okResponse({ status: "completed", itemsProcessed: 3, metadata: { email: "owner@realco.com.au" } }));
    const write = recorder();
    await triggerProductionCrons({
      env: { CRON_SECRET: "s3cret-value", CRON_EVENT_SCHEDULE: PRODUCTION_TICK_SCHEDULE },
      now: TICK_2200,
      fetchImpl,
      write,
    });
    const out = allOutput(write);
    expect(out).not.toContain("s3cret-value");
    expect(out).not.toContain("owner@realco.com.au");
    expect(out).toMatch(/HTTP 200/);
  });
});

describe("cron-production.yml contract", () => {
  it("rejects non-main refs and defaults manual dispatch to a dry run", () => {
    const parsed = workflow();
    expect(parsed.jobs["reject-non-main"].if).toBe("github.ref != 'refs/heads/main'");
    expect(parsed.jobs.trigger.if).toBe("github.ref == 'refs/heads/main'");
    expect(parsed.on.workflow_dispatch.inputs.dry_run.default).toBe(true);
    expect(parsed.on.workflow_dispatch.inputs.probe_production.default).toBe(false);
    const env = parsed.jobs.trigger.steps?.find((s) => s.env?.DRY_RUN)?.env ?? {};
    expect(env.DRY_RUN).toContain("github.event.inputs.dry_run");
    // The `inputs` context is undefined on schedule events and fails the run.
    expect(env.DRY_RUN).not.toMatch(/(?<![.\w])inputs\.dry_run/);
  });

  it("does not use the production environment (reviewers would block the schedule)", () => {
    for (const job of Object.values(workflow().jobs)) {
      expect(job.environment).toBeUndefined();
    }
  });

  it("runs the trigger on the repo's pinned Node, which can read the TypeScript manifest", () => {
    const steps = workflow().jobs.trigger.steps ?? [];
    const setupNode = steps.find((s) => (s.uses ?? "").startsWith("actions/setup-node@"));
    expect(setupNode?.uses).toBe(
      "actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce",
    );
    expect(setupNode?.with?.["node-version-file"]).toBe(".nvmrc");
    expect(readFileSync(join(ROOT, ".nvmrc"), "utf8").trim()).toMatch(/^22\./);
    const script = readFileSync(join(ROOT, "scripts", "ci", "lib", "trigger-production-crons.mjs"), "utf8");
    expect(script).toContain("lib/cron/production-schedule.ts");
  });

  it("daily and tick runs cannot cancel each other in the concurrency queue", () => {
    const { concurrency } = workflow();
    expect(concurrency.group).toContain("github.event.schedule");
    expect(concurrency["cancel-in-progress"]).toBe(false);
  });

  it("does not add a DigitalOcean scheduled job — the release contract forbids jobs", () => {
    const spec = JSON.parse(readFileSync(join(ROOT, ".do", "app.yaml"), "utf8")) as {
      jobs?: unknown;
      workers?: unknown;
    };
    expect(spec.jobs ?? []).toEqual([]);
    expect(spec.workers ?? []).toEqual([]);
    const release = readFileSync(
      join(ROOT, "scripts", "ci", "digitalocean-production-release.py"),
      "utf8",
    );
    expect(release).toMatch(/unapproved \{group\}/);
    expect(release).toMatch(/"workers", "jobs"/);
  });
});

const DAILY_PATHS = ["pricing-setup-reminders", "cron-watchdog", "trial-reminders", "founding-trial", "winback", "invoice-reminders"];

describe("RA-8215 — daily slot, hourly catch-up and the manual job input", () => {
  it("a daily slot is the latest HH:00 UTC at or before now", () => {
    expect(dailySlotStart("daily@23", at("2026-12-11T10:07:00Z"))?.toISOString()).toBe(
      "2026-12-10T23:00:00.000Z",
    );
    expect(dailySlotStart("daily@23", at("2026-12-11T23:11:00Z"))?.toISOString()).toBe(
      "2026-12-11T23:00:00.000Z",
    );
    expect(dailySlotStart("every15", at("2026-12-11T23:11:00Z"))).toBeNull();
  });

  it("the first tick of an hour checks every daily job whose slot is at least an hour old", () => {
    expect(dailyCatchUpCrons(at("2026-12-11T10:07:00Z")).map((c) => c.path).sort()).toEqual(
      [...DAILY_PATHS].sort(),
    );
    // cron-watchdog's slot (20:00) is 7 minutes old: its own line runs it first.
    expect(dailyCatchUpCrons(at("2026-12-11T20:07:00Z")).map((c) => c.path).sort()).toEqual(
      ["founding-trial", "invoice-reminders", "pricing-setup-reminders", "trial-reminders", "winback"],
    );
    // invoice-reminders' slot (21:00) is 7 minutes old: its own line runs it first.
    expect(dailyCatchUpCrons(at("2026-12-11T21:07:00Z")).map((c) => c.path)).not.toContain(
      "invoice-reminders",
    );
    expect(dailyCatchUpCrons(at("2026-12-11T21:07:00Z")).map((c) => c.path)).toContain(
      "cron-watchdog",
    );
  });

  it("the other three ticks of an hour check nothing", () => {
    for (const minute of ["23", "37", "53"]) {
      expect(dailyCatchUpCrons(at(`2026-12-11T10:${minute}:00Z`))).toEqual([]);
    }
  });

  it("over a day, each daily job is checked at most hourly and within two hours of its slot", () => {
    const checks = new Map<string, number[]>();
    for (let day = 11; day <= 12; day++) {
      for (let hour = 0; hour < 24; hour++) {
        for (const minute of [7, 23, 37, 53]) {
          const now = Date.UTC(2026, 11, day, hour, minute);
          for (const cron of dailyCatchUpCrons(new Date(now))) {
            checks.set(cron.path, [...(checks.get(cron.path) ?? []), now]);
          }
        }
      }
    }
    for (const cron of dailyProductionCrons()) {
      const times = checks.get(cron.path) ?? [];
      expect(times.length, cron.path).toBeLessThanOrEqual(48);
      const slot = dailySlotStart(cron.cadence, at("2026-12-11T23:59:00Z"))!.getTime();
      const first = times.find((t) => t >= slot + DAILY_CATCH_UP_AFTER_MINUTES * 60_000);
      expect(first, cron.path).toBeDefined();
      expect(first! - slot, cron.path).toBeLessThanOrEqual(2 * 60 * 60_000);
      // Never checked before its own line has had an hour to run.
      expect(times.some((t) => t >= slot && t < slot + DAILY_CATCH_UP_AFTER_MINUTES * 60_000)).toBe(false);
    }
  });

  it("manualDailyCron accepts only an enabled daily job", () => {
    expect(manualDailyCron(undefined)).toEqual({ ok: true, job: null });
    expect(manualDailyCron("")).toEqual({ ok: true, job: null });
    expect(manualDailyCron("none")).toEqual({ ok: true, job: null });
    for (const path of DAILY_PATHS) {
      const result = manualDailyCron(path);
      expect(result.ok && result.job?.path).toBe(path);
    }
    // A tick job, an excluded route and a path trick are all refused.
    for (const bad of ["sync-invoices", "cleanup", "../winback", "winback?dryRun=1"]) {
      expect(manualDailyCron(bad).ok, bad).toBe(false);
    }
  });
});

describe("triggerProductionCrons — RA-8215 catch-up and the job input", () => {
  const TICK_JOBS_AT_1007 = dueProductionCrons(PRODUCTION_TICK_SCHEDULE, at("2026-12-11T10:07:00Z"));

  it("the first tick of an hour also GETs each daily job once", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(okResponse({ status: "skipped", itemsProcessed: 0 }));
    const code = await triggerProductionCrons({
      env: { CRON_SECRET: "s3cret", CRON_EVENT_SCHEDULE: PRODUCTION_TICK_SCHEDULE },
      now: at("2026-12-11T10:07:00Z"),
      fetchImpl,
      write: recorder(),
    });
    expect(code).toBe(0);
    const urls = fetchImpl.mock.calls.map(([url]) => url as string);
    if (!TICK_JOBS_AT_1007.ok) throw new Error(TICK_JOBS_AT_1007.error);
    expect(urls).toEqual([
      ...TICK_JOBS_AT_1007.jobs.map((j) => `${PRODUCTION_ORIGIN}/api/cron/${j.path}`),
      ...dailyProductionCrons().map((j) => `${PRODUCTION_ORIGIN}/api/cron/${j.path}`),
    ]);
    // Each daily route exactly once.
    for (const path of DAILY_PATHS) {
      expect(urls.filter((u) => u.endsWith(`/api/cron/${path}`))).toHaveLength(1);
    }
  });

  it("a daily schedule line fires only its own job, with no catch-up", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(okResponse({ status: "completed" }));
    await triggerProductionCrons({
      env: { CRON_SECRET: "s3cret", CRON_EVENT_SCHEDULE: "11 22 * * *" },
      now: at("2026-12-11T22:11:00Z"),
      fetchImpl,
      write: recorder(),
    });
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      `${PRODUCTION_ORIGIN}/api/cron/trial-reminders`,
      `${PRODUCTION_ORIGIN}/api/cron/founding-trial`,
    ]);
  });

  it("a dry-run tick lists the catch-up jobs and calls nothing", async () => {
    const fetchImpl = vi.fn();
    const write = recorder();
    const code = await triggerProductionCrons({
      env: { CRON_SECRET: "s3cret", DRY_RUN: "true" },
      now: at("2026-12-11T10:07:00Z"),
      fetchImpl,
      write,
    });
    expect(code).toBe(0);
    expect(fetchImpl).not.toHaveBeenCalled();
    const out = allOutput(write);
    for (const path of DAILY_PATHS) {
      expect(out).toContain(`would GET ${PRODUCTION_ORIGIN}/api/cron/${path}`);
    }
  });

  it("a dry run naming one job prints that one GET and calls nothing", async () => {
    const fetchImpl = vi.fn();
    const write = recorder();
    const code = await triggerProductionCrons({
      env: { CRON_SECRET: "s3cret", DRY_RUN: "true", CRON_JOB: "winback" },
      now: at("2026-12-11T04:30:00Z"),
      fetchImpl,
      write,
    });
    expect(code).toBe(0);
    expect(fetchImpl).not.toHaveBeenCalled();
    const out = allOutput(write);
    expect(out).toContain("manual run (job winback)");
    expect(out.match(/would GET/g)).toHaveLength(1);
    expect(out).toContain(`would GET ${PRODUCTION_ORIGIN}/api/cron/winback`);
  });

  it("a live run naming one job GETs exactly that job and nothing else", async () => {
    for (const path of DAILY_PATHS) {
      const fetchImpl = vi.fn().mockResolvedValue(okResponse({ status: "completed" }));
      const code = await triggerProductionCrons({
        env: { CRON_SECRET: "s3cret", DRY_RUN: "false", CRON_JOB: path },
        // A tick minute: the named job replaces the tick, it does not add to it.
        now: at("2026-12-11T10:07:00Z"),
        fetchImpl,
        write: recorder(),
      });
      expect(code).toBe(0);
      expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
        `${PRODUCTION_ORIGIN}/api/cron/${path}`,
      ]);
    }
  });

  it("an unknown or non-daily job fails the run and calls nothing", async () => {
    for (const job of ["sync-invoices", "cleanup", "no-such-job"]) {
      const fetchImpl = vi.fn();
      const code = await triggerProductionCrons({
        env: { CRON_SECRET: "s3cret", DRY_RUN: "false", CRON_JOB: job },
        now: at("2026-12-11T10:07:00Z"),
        fetchImpl,
        write: recorder(),
      });
      expect(code, job).toBe(1);
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it("a job on a schedule event is refused: schedule events carry no inputs", async () => {
    const fetchImpl = vi.fn();
    const code = await triggerProductionCrons({
      env: { CRON_SECRET: "s3cret", CRON_EVENT_SCHEDULE: PRODUCTION_TICK_SCHEDULE, CRON_JOB: "winback" },
      now: at("2026-12-11T10:07:00Z"),
      fetchImpl,
      write: recorder(),
    });
    expect(code).toBe(1);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('job "none" is an ordinary manual tick', async () => {
    const fetchImpl = vi.fn();
    const write = recorder();
    await triggerProductionCrons({
      env: { CRON_SECRET: "s3cret", DRY_RUN: "true", CRON_JOB: "none" },
      now: at("2026-12-11T10:23:00Z"),
      fetchImpl,
      write,
    });
    expect(allOutput(write)).toContain("manual run (tick)");
  });
});

describe("cron-production.yml contract — RA-8215", () => {
  it("offers a job input listing exactly the daily jobs, defaulting to none", () => {
    const input = workflow().on.workflow_dispatch.inputs.job;
    expect(input.type).toBe("choice");
    expect(input.default).toBe("none");
    expect(input.options?.[0]).toBe("none");
    expect([...(input.options ?? [])].slice(1).sort()).toEqual(
      dailyProductionCrons().map((c) => c.path).sort(),
    );
    const env = workflow().jobs.trigger.steps?.find((s) => s.env?.CRON_JOB)?.env ?? {};
    expect(env.CRON_JOB).toBe("${{ github.event.inputs.job }}");
  });

  it("no schedule line fires at :00, :15, :30 or :45", () => {
    for (const { cron } of workflow().on.schedule) {
      const minutes = cron.split(/\s+/)[0].split(",");
      for (const minute of minutes) {
        expect(minute, cron).toMatch(/^\d+$/);
        expect(Number(minute) % 15, cron).not.toBe(0);
      }
    }
  });

  it("each tick minute stays in its own quarter-hour, so the tick slots are unchanged", () => {
    const minutes = PRODUCTION_TICK_SCHEDULE.split(/\s+/)[0].split(",").map(Number);
    expect(minutes.map((m) => Math.floor(m / 15))).toEqual([0, 1, 2, 3]);
  });
});
