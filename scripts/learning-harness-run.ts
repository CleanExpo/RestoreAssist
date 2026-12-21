/**
 * Hyper Scale Factory Learning Harness — command line.
 *
 *   npx tsx scripts/learning-harness-run.ts [options]
 *
 *   Mac Mini (Jev key already in the environment as TYPESAFE_API_KEY):
 *   npx tsx scripts/learning-harness-run.ts --judge jev --rounds 10 --per-round 10000
 *   or, reading the key from 1Password at run time:
 *   op run --env-file=.env.harness -- npx tsx scripts/learning-harness-run.ts --judge jev --rounds 10 --per-round 10000
 *
 *   --judge reference|random|jev     default reference (deterministic oracle, NOT Jev)
 *   --route typesafe|gateway         Jev route; default typesafe (founder's own TypeSafe account)
 *   --rounds N                       default 10
 *   --per-round N                    jobs per round, default 10000 (--jobs is an alias)
 *   --holdout N                      held-out jobs, default 5000
 *   --seed N                         default 20261220
 *   --judge-noise P                  reference judge noise, default 0.05
 *   --max-judge-calls N              judge calls allowed this run (default: no cap; Jev default 10000)
 *   --max-usd N                      Jev only: dollars this run may spend, default and most 5. The run
 *                                    stops there and the next one resumes from the checkpoint
 *   --concurrency N                  parallel judge calls (Jev default 4)
 *   --no-early-stop                  run every round even when gains flatten
 *   --out DIR                        default docs/harness-runs/<YYYY-MM-DD>/<judge> (Brisbane date)
 *   --checkpoint FILE                default .learning-harness/<judge>/checkpoint.json; resumed when
 *                                    present, so tomorrow night carries on where tonight stopped
 *   --fresh                          ignore an existing checkpoint
 *   --base shipped|round1            engine the run starts from, default shipped (round1 = the
 *                                    20/12/2026 engine, for comparing learners on the same start)
 *
 * Jev is dark by default: with --judge jev and no key in the environment the
 * script prints a notice and exits 0 without making any call. The key is read
 * through lib/env.ts and never printed.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { calibrateCounts } from "@/lib/knowledge-factory/calibration";
import {
  DEFAULT_JEV_ROUTE,
  BASE_ENGINES,
  EXPERT_ADDITIONS,
  EXPERT_CORRECTIONS,
  JEV_MAX_USD_PER_RUN,
  JEV_ROUTES,
  RandomJudge,
  ReferenceJudge,
  jevJudgeFromEnv,
  learningCurveCsv,
  runLearningLoop,
  servedAtoms,
  type JevRoute,
  type Judge,
  type LoopState,
} from "@/lib/knowledge-factory/harness";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(`--${name}`);
const num = (name: string, d: number) => (arg(name) !== undefined ? Number(arg(name)) : d);

function writeAtomic(path: string, data: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, data);
  renameSync(`${path}.tmp`, path);
}

async function main() {
  const judgeName = arg("judge") ?? "reference";
  const route = (arg("route") ?? DEFAULT_JEV_ROUTE) as JevRoute;
  if (!(route in JEV_ROUTES)) throw new Error(`Unknown route ${route}`);
  let judge: Judge;
  let jevUsage: (() => unknown) | undefined;
  if (judgeName === "jev") {
    const jev = jevJudgeFromEnv(route, { maxUsd: num("max-usd", JEV_MAX_USD_PER_RUN) });
    if (!jev) {
      console.log(
        `NOTICE: Jev judge requested but ${JEV_ROUTES[route].keyName} is not set. Nothing was run and no call was made (fail closed).`,
      );
      return;
    }
    judge = jev;
    jevUsage = () => ({ ...jev.usage, ...jev.spend, ...jev.routeInfo });
  } else if (judgeName === "random") judge = new RandomJudge();
  else if (judgeName === "reference") judge = new ReferenceJudge({ noise: num("judge-noise", 0.05) });
  else throw new Error(`Unknown judge ${judgeName}`);

  const baseName = (arg("base") ?? "shipped") as keyof typeof BASE_ENGINES;
  if (!(baseName in BASE_ENGINES)) throw new Error(`Unknown base engine ${baseName}`);
  const base = BASE_ENGINES[baseName];
  const suffix = baseName === "shipped" ? "" : `-${baseName}`;

  // Brisbane date (UTC+10, no daylight saving) names the night's run folder.
  const day = new Date(Date.now() + 10 * 3600_000).toISOString().slice(0, 10);
  const out = arg("out") ?? join("docs", "harness-runs", day, `${judge.name}${suffix}`);
  const ckpt = arg("checkpoint") ?? join(".learning-harness", `${judge.name}${suffix}`, "checkpoint.json");
  let resume: LoopState | undefined;
  if (!flag("fresh") && existsSync(ckpt)) {
    resume = JSON.parse(readFileSync(ckpt, "utf8")) as LoopState;
    resume.stopReason = undefined;
    console.log(`Resuming from ${ckpt}: ${resume.roundsDone} rounds done, ${resume.judgeCalls} judge calls so far.`);
  }

  const started = Date.now();
  const state = await runLearningLoop(
    judge,
    {
      seed: num("seed", 20261220),
      rounds: num("rounds", 10),
      jobsPerRound: num("per-round", num("jobs", 10_000)),
      holdoutSize: num("holdout", 5_000),
      earlyStop: !flag("no-early-stop"),
      maxJudgeCalls: num("max-judge-calls", judgeName === "jev" ? 10_000 : Number.POSITIVE_INFINITY),
      concurrency: num("concurrency", judgeName === "jev" ? 4 : 1),
      baseAtoms: base,
    },
    resume,
    {
      onCheckpoint: (s) => writeAtomic(ckpt, JSON.stringify(s)),
      onProgress: (m) => console.log(m),
    },
  );

  // ── outputs (data only: nothing here edits source) ──
  const served = servedAtoms(state.candidates, base);
  const shadow = [...served, ...state.candidates.filter((c) => c.status === "candidate").map((c) => c.proposal.atom)];
  const standings = calibrateCounts(Object.fromEntries(shadow.map((a) => [a.id, a.tier])), state.counts);
  writeAtomic(join(out, "metrics.json"), JSON.stringify({
    judge: judge.name,
    judgeNote:
      judge.name === "reference-judge"
        ? "reference-judge: deterministic rule-based oracle from the atoms' sources (expert.ts), seeded noise. NOT Jev."
        : judge.name === "jev"
          ? "jev: TypeSafe System One, live calls"
          : "random-judge: falsification control",
    seed: state.seed,
    baseEngine: baseName,
    roundsDone: state.roundsDone,
    judgeCalls: state.judgeCalls,
    stopReason: state.stopReason,
    runSeconds: Math.round((Date.now() - started) / 1000),
    jevUsage: jevUsage?.(),
    expertKey: {
      corrections: Object.entries(EXPERT_CORRECTIONS).map(([id, c]) => ({ atom: id, reason: c.reason })),
      additions: EXPERT_ADDITIONS.map((a) => ({ key: a.key, itemType: a.itemType, jurisdictions: a.jurisdictions })),
    },
    metrics: state.metrics,
  }, null, 2));
  writeAtomic(join(out, "learning-curve.csv"), learningCurveCsv(state.metrics));
  writeAtomic(join(out, "proposals.json"), JSON.stringify(state.candidates, null, 2));
  writeAtomic(
    join(out, "learned-atoms.json"),
    JSON.stringify(state.candidates.filter((c) => c.status === "promoted").map((c) => c.proposal.atom), null, 2),
  );
  writeAtomic(join(out, "atom-standings.json"), JSON.stringify(standings, null, 2));
  writeAtomic(join(out, "flagged-for-hygienist.json"), JSON.stringify(standings.filter((s) => s.status === "review"), null, 2));

  console.log(`\nStopped: ${state.stopReason}`);
  console.log(`Judge calls: ${state.judgeCalls}. Outputs in ${out}/`);
  console.log(learningCurveCsv(state.metrics));
}

main().catch((e: unknown) => {
  // Never print a request or a header: only the error's own message.
  console.error(`learning-harness failed: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
