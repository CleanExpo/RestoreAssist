/**
 * The learning harness's hard dollar stop (founder rule: Jev under US$20 a day,
 * with a hard dollar limit on every run). No test here makes a real call: the
 * judge gets a stub fetch, and the command line is run with fetch replaced
 * before any of its code loads.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  JEV_MAX_REQUEST_TOKENS,
  JEV_MAX_USD_PER_RUN,
  JEV_USD_PER_INPUT_TOKEN,
  JevJudge,
  runLearningLoop,
  type LoopState,
} from "@/lib/knowledge-factory/harness";

const ROOT = process.cwd();
const KEY = "stub-key-for-tests";
const RESERVE_USD = JEV_MAX_REQUEST_TOKENS * JEV_USD_PER_INPUT_TOKEN;
const LOOP = { rounds: 1, jobsPerRound: 400, holdoutSize: 20, earlyStop: false };

type Reply = { status?: number; usage?: unknown; throws?: boolean };
function stubJudge(maxUsd: number | undefined, reply: Reply, maxRetries = 0) {
  let sent = 0;
  const judge = new JevJudge({
    apiKey: KEY,
    maxUsd,
    maxRetries,
    sleep: async () => {},
    fetchImpl: async (_url, init) => {
      sent += 1;
      if (reply.throws) throw new Error("socket hang up");
      const { questions } = JSON.parse(init.body) as { questions: Record<string, { type: string }> };
      const status = reply.status ?? 200;
      return {
        ok: status === 200,
        status,
        headers: { get: () => null },
        json: async () => ({
          answers: Object.fromEntries(
            Object.entries(questions).map(([k, q]) => [k, q.type === "score" ? { score: 3 } : { noul: 0.9 }]),
          ),
          usage: reply.usage,
        }),
      };
    },
  });
  return { judge, sent: () => sent };
}

describe("Jev dollar stop", () => {
  it("stops the run at the dollar limit, well before the call limit", async () => {
    const { judge, sent } = stubJudge(0.05, { usage: { input_tokens: 60_000 } });
    const s = await runLearningLoop(judge, { ...LOOP, maxJudgeCalls: 400, concurrency: 4 });
    expect(sent()).toBeGreaterThan(0);
    expect(sent() * 60_000 * JEV_USD_PER_INPUT_TOKEN).toBeLessThanOrEqual(0.05);
    expect(sent()).toBeLessThan(400);
    expect(s.stopReason).toMatch(/dollar limit.*resume from checkpoint/);
  });

  it("keeps the work done so far, so the next night carries on", async () => {
    const { judge, sent } = stubJudge(0.05, { usage: { input_tokens: 60_000 } });
    let saved: LoopState | undefined;
    await runLearningLoop(judge, { ...LOOP, concurrency: 4 }, undefined, {
      onCheckpoint: (st) => {
        saved = JSON.parse(JSON.stringify(st)) as LoopState;
      },
    });
    expect(saved?.partial?.processed).toBe(sent());
    expect(saved?.partial?.acc.failures).toBe(0);
  });

  it("charges what Jev reports, so a normal night is not cut short", async () => {
    // 400 calls of 1,800 tokens cost about 3 cents; reserved in full they would be over a dollar.
    const { judge, sent } = stubJudge(0.05, { usage: { input_tokens: 1_800, output_tokens: 40 } });
    const s = await runLearningLoop(judge, { ...LOOP, concurrency: 4 });
    expect(sent()).toBe(400);
    expect(s.stopReason).toMatch(/completed/);
    expect(judge.spend.committedUsd).toBeCloseTo(400 * 1_800 * JEV_USD_PER_INPUT_TOKEN, 9);
  });

  it.each([
    ["no usage in the answer", { usage: undefined }],
    ["a zero token count", { usage: { input_tokens: 0 } }],
    ["a negative token count", { usage: { input_tokens: -5_000_000 } }],
    ["a token count that is not a number", { usage: { input_tokens: "12" } }],
    ["a dropped connection, which may still be billed", { throws: true }],
    ["a server error, which may still be billed", { status: 503 }],
  ])("charges the most a request can cost for %s", async (_name, reply) => {
    const { judge, sent } = stubJudge(5.5 * RESERVE_USD, reply);
    await runLearningLoop(judge, { ...LOOP, jobsPerRound: 40, concurrency: 1 });
    expect(sent()).toBe(5);
  });

  it("counts every retry, not just every job", async () => {
    const { judge, sent } = stubJudge(5.5 * RESERVE_USD, { status: 503 }, 50);
    await runLearningLoop(judge, { ...LOOP, jobsPerRound: 40, concurrency: 1 });
    expect(sent()).toBe(5);
  });

  it("cannot be switched off or raised past the per-run limit", () => {
    for (const maxUsd of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, JEV_MAX_USD_PER_RUN + 0.01]) {
      expect(() => stubJudge(maxUsd, {})).toThrow(/dollar limit/);
    }
    expect(stubJudge(undefined, {}).judge.spend.maxUsd).toBe(JEV_MAX_USD_PER_RUN);
  });
});

describe("Jev dollar stop on the command line", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "harness-budget-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const run = (...extra: string[]) => {
    const calls = join(dir, "calls.txt");
    const stub = join(dir, "stub-fetch.mjs");
    writeFileSync(calls, "");
    writeFileSync(
      stub,
      `import { appendFileSync } from "node:fs";
globalThis.fetch = async (_url, init) => {
  appendFileSync(${JSON.stringify(calls)}, "x");
  const { questions } = JSON.parse(init.body);
  const answers = Object.fromEntries(Object.entries(questions).map(([k, q]) => [k, q.type === "score" ? { score: 3 } : { noul: 0.9 }]));
  return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ answers, usage: { input_tokens: 60000 } }) };
};
`,
    );
    const r = spawnSync(
      process.execPath,
      [
        "--import", stub, "--import", "tsx", "scripts/learning-harness-run.ts",
        "--judge", "jev", "--rounds", "1", "--per-round", "300", "--holdout", "20",
        "--checkpoint", join(dir, "checkpoint.json"), "--out", join(dir, "out"), ...extra,
      ],
      { cwd: ROOT, encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "", TYPESAFE_API_KEY: KEY } },
    );
    return { ...r, calls: readFileSync(calls, "utf8").length };
  };

  it("stops at --max-usd and reports what it spent", { timeout: 60_000 }, () => {
    const r = run("--max-usd", "0.05");
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).toBeGreaterThan(0);
    expect(r.calls * 60_000 * JEV_USD_PER_INPUT_TOKEN).toBeLessThanOrEqual(0.05);
    expect(r.stdout).toMatch(/dollar limit/);
    const { jevUsage } = JSON.parse(readFileSync(join(dir, "out", "metrics.json"), "utf8"));
    expect(jevUsage.maxUsd).toBe(0.05);
    expect(jevUsage.committedUsd).toBeLessThanOrEqual(0.05);
  });

  it.each(["20", "none", "0"])("makes no call when --max-usd is %s", { timeout: 60_000 }, (value) => {
    const r = run("--max-usd", value);
    expect(r.status).toBe(1);
    expect(r.calls).toBe(0);
  });
});

describe("nightly workflow stays under US$20 a day", () => {
  type Step = { id?: string; name?: string; if?: string; run?: string; env?: Record<string, string> };
  const workflow = parse(
    readFileSync(join(ROOT, ".github/workflows/learning-harness-nightly.yml"), "utf8"),
  ) as { env: Record<string, string>; concurrency: Record<string, unknown>; jobs: { harness: { steps: Step[] } } };
  const steps = workflow.jobs.harness.steps;
  const paid = steps.filter((s) => s.run?.includes("--judge jev"));
  const day = steps.find((s) => s.id === "day_budget")!;

  it("passes the fixed dollar limit to the one paid step", () => {
    expect(paid).toHaveLength(1);
    expect(paid[0].run).toContain('--max-usd "$HARNESS_MAX_USD"');
    expect(Number(workflow.env.HARNESS_MAX_USD)).toBeGreaterThan(0);
    expect(Number(workflow.env.HARNESS_MAX_USD)).toBeLessThanOrEqual(JEV_MAX_USD_PER_RUN);
  });

  it("runs the paid step only after the daily check says yes", () => {
    expect(steps.indexOf(day)).toBeLessThan(steps.indexOf(paid[0]));
    expect(paid[0].if).toContain("steps.day_budget.outputs.ok == 'true'");
    expect(day.run).toContain("set -euo pipefail");
    expect(day.run).toContain("scripts/learning-harness-day-budget.mjs");
  });

  const HOUR = 3_600_000;
  const check = (runs: unknown, env: Record<string, string> = {}) => {
    const r = spawnSync(process.execPath, [join(ROOT, "scripts/learning-harness-day-budget.mjs")], {
      input: typeof runs === "string" ? runs : JSON.stringify(runs),
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", HARNESS_MAX_USD: workflow.env.HARNESS_MAX_USD, GITHUB_RUN_ID: "1", GITHUB_RUN_ATTEMPT: "1", ...env },
    });
    return r.status === 0 ? r.stdout.trim().split("\n").pop() : `exit ${r.status}`;
  };
  const ago = (databaseId: number, hours: number) => ({
    databaseId,
    createdAt: new Date(Date.now() - hours * HOUR).toISOString(),
  });

  it("allows runs only while their limits add up to less than US$20", () => {
    const limit = Number(workflow.env.HARNESS_MAX_USD);
    const recent = (n: number) => Array.from({ length: n }, (_, i) => ago(i + 1, i));
    for (let n = 1; n <= 8; n++) {
      expect(check(recent(n)), `${n} runs`).toBe(n * limit < 20 ? "ok=true" : "ok=false");
    }
  });

  it("ignores runs older than a day and counts itself when GitHub does not list it yet", () => {
    expect(check([ago(1, 0), ago(2, 25), ago(3, 49), ago(4, 73), ago(5, 97)])).toBe("ok=true");
    expect(check([ago(2, 1), ago(3, 2), ago(4, 3)])).toBe("ok=false");
  });

  it("refuses a re-run, whose first attempt may have spent already", () => {
    expect(check([ago(1, 0)], { GITHUB_RUN_ATTEMPT: "2" })).toBe("ok=false");
  });

  it.each([
    ["an empty reply", ""],
    ["an error object", { message: "Bad credentials" }],
  ])("fails on %s instead of allowing the run", (_name, reply) => {
    expect(check(reply)).toBe("exit 1");
  });

  it("counts a run with an unreadable date as today's", () => {
    const bad = (id: number) => ({ databaseId: id, createdAt: "?" });
    expect(check([ago(1, 0), bad(2), bad(3), bad(4)])).toBe("ok=false");
  });
});
