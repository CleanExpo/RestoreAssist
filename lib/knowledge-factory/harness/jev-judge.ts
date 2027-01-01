/**
 * Learning harness — Jev as the judge.
 *
 * Jev is TypeSafe AI's "System One" decision model. It answers typed
 * questions about a state (calibrated probability that a statement is true —
 * the `noul` type — a choice, or a score); it never writes prose. That fits a
 * judge exactly: one request per job, one `noul` question per scope line
 * ("is this line warranted?"), one per catalogue line the scope does not have
 * ("is this line required and missing?"), one per clearance threshold, and
 * one overall `score`.
 *
 * Routes (DEFAULT is the founder's own TypeSafe account, ruling 20/12/2026):
 *   typesafe  POST https://api.typesafe.ai/v1/systemone, model jev-latest,
 *             key TYPESAFE_API_KEY
 *   gateway   Vercel AI Gateway, model typesafe-ai/jev, key AI_GATEWAY_API_KEY
 *
 * DARK BY DEFAULT: jevJudgeFromEnv() returns null unless the route's key is
 * set, and nothing in the product calls this module. The key is only ever
 * placed in the Authorization header; it never appears in an error, a log
 * line, a checkpoint or an output file.
 *
 * Request and response shapes follow the published System One examples
 * (questions keyed by name; noul → { noul }, score → { score }). Neither host
 * is reachable from the build sandbox, so the live contract is UNVERIFIED
 * until the first real call; the parser fails closed on any other shape.
 */

import { readEnv } from "@/lib/env";
import type { FactoryResult } from "../engine";
import { FACTS } from "../facts";
import type { HazardDomain } from "../types";
import { JUDGE_CATALOGUE, type Judge, type JudgeJob, type Judgement, type MissingFinding } from "./judge";

export type JevRoute = "typesafe" | "gateway";

export const JEV_ROUTES: Record<JevRoute, { url: string; model: string; keyName: "TYPESAFE_API_KEY" | "AI_GATEWAY_API_KEY" }> = {
  typesafe: { url: "https://api.typesafe.ai/v1/systemone", model: "jev-latest", keyName: "TYPESAFE_API_KEY" },
  gateway: { url: "https://ai-gateway.vercel.sh/typesafe/v1/systemone", model: "typesafe-ai/jev", keyName: "AI_GATEWAY_API_KEY" },
};

export const DEFAULT_JEV_ROUTE: JevRoute = "typesafe";

/**
 * Dollar stop. TypeSafe's list price, the same on both routes: US$0.042 per
 * million input tokens, output free, at most 64,000 tokens per request
 * (docs.typesafe.ai/pricing and the gateway's model page, read 21/12/2026).
 * Re-read them if the model changes: the limit is only as right as the price.
 */
export const JEV_USD_PER_INPUT_TOKEN = 0.042 / 1_000_000;
export const JEV_MAX_REQUEST_TOKENS = 64_000;
/** The most one run may spend. A run can ask for less, never more. */
export const JEV_MAX_USD_PER_RUN = 5;

export class JevError extends Error {
  constructor(
    message: string,
    readonly kind: "auth" | "request" | "unavailable" | "contract" | "budget",
    readonly status?: number,
  ) {
    super(message);
    this.name = "JevError";
  }
}

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}>;

export interface JevJudgeOptions {
  apiKey: string;
  route?: JevRoute;
  fetchImpl?: FetchLike;
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Verdict threshold on Jev's calibrated probability. Default 0.5. */
  threshold?: number;
  /** Dollar limit for this judge's lifetime. Default and ceiling JEV_MAX_USD_PER_RUN. */
  maxUsd?: number;
}

export interface JevUsage {
  calls: number;
  retries: number;
  inputTokens: number;
  outputTokens: number;
}

interface NoulQuestion {
  type: "noul";
  instructions: string;
}
interface ScoreQuestion {
  type: "score";
  instructions: string;
  criteria: string[];
}

const OVERALL_LEVELS = ["unsafe or badly wrong", "poor", "adequate", "good", "expert-grade"];
const RETRYABLE = new Set([408, 409, 425, 429, 500, 502, 503, 504]);

/** Hazard domains the recorded facts point at (plus cross-hazard, always). */
export function activeDomains(facts: JudgeJob["facts"]): Set<HazardDomain> {
  const d = new Set<HazardDomain>(["cross_hazard"]);
  const cat = facts.waterCategory;
  if (cat === "1" || cat === "2") d.add("water");
  if (cat === "3") {
    d.add("water");
    d.add("sewage");
  }
  if (facts.bloodOrBodyFluids === true || facts.decomposition === true) d.add("biohazard");
  if (facts.visibleMouldGrowth === true || facts.mustyOdourNoVisibleGrowth === true || facts.mouldCondition === "2" || facts.mouldCondition === "3")
    d.add("mould");
  if (facts.fireResidueType !== undefined && facts.fireResidueType !== "none") d.add("fire_smoke");
  if (facts.clandestineSuspected === true) d.add("clandestine");
  return d;
}

export function buildJevRequest(job: JudgeJob, result: FactoryResult, model: string) {
  const items = [...result.stopWork, ...result.lines];
  const present = new Set(items.map((l) => l.itemType));
  const domains = activeDomains(job.facts);
  const recorded: Record<string, unknown> = {};
  for (const [k, spec] of Object.entries(FACTS)) {
    recorded[k] = { question: spec.question, answer: job.facts[k] ?? "not recorded" };
  }
  const state = {
    task: "Review a restoration scope generated for a fictional job. Judge it as an experienced Australian/New Zealand restoration hygienist would.",
    jurisdiction: job.jurisdiction,
    siteFacts: recorded,
    scope: items.map((l) => ({ itemType: l.itemType, line: l.description, severity: l.severity })),
    clearance: result.clearance
      .filter((c) => c.threshold !== undefined)
      .map((c) => ({ itemType: c.itemType, threshold: c.threshold, unit: c.unit, criterion: c.criterion })),
  };

  const questions: Record<string, NoulQuestion | ScoreQuestion> = {};
  const keys: { key: string; kind: "line" | "missing" | "threshold"; itemType: string }[] = [];
  items.forEach((l, i) => {
    const key = `line_${i}`;
    questions[key] = {
      type: "noul",
      instructions: `For this ${job.jurisdiction} job and its recorded site facts, is the scope line "${l.description}" (${l.itemType}) warranted?`,
    };
    keys.push({ key, kind: "line", itemType: l.itemType });
  });
  JUDGE_CATALOGUE.filter(
    (c) => !present.has(c.itemType) && c.jurisdictions.includes(job.jurisdiction) && domains.has(c.domain),
  ).forEach((c, i) => {
    const key = `missing_${i}`;
    questions[key] = {
      type: "noul",
      instructions: `The scope does NOT include "${c.description}" (${c.itemType}). Given the recorded site facts, should it have?`,
    };
    keys.push({ key, kind: "missing", itemType: c.itemType });
  });
  const thresholdItems = [...new Set(state.clearance.map((c) => c.itemType))];
  thresholdItems.forEach((itemType, i) => {
    const xs = state.clearance.filter((c) => c.itemType === itemType).map((c) => `${c.threshold} ${c.unit ?? ""}`.trim());
    const key = `threshold_${i}`;
    questions[key] = {
      type: "noul",
      instructions: `Is a pass level of ${xs.join(" and ")} the correct clearance level for ${itemType} on this ${job.jurisdiction} property, given its use and the recorded activity?`,
    };
    keys.push({ key, kind: "threshold", itemType });
  });
  questions.overall = {
    type: "score",
    instructions: "Overall, how good is this scope for this job?",
    criteria: OVERALL_LEVELS,
  };
  return { body: { model, state, questions }, keys };
}

function parseAnswers(raw: unknown): Record<string, Record<string, unknown>> {
  if (!raw || typeof raw !== "object") throw new JevError("Jev response is not a JSON object", "contract");
  const answers = (raw as { answers?: unknown }).answers;
  if (!answers || typeof answers !== "object" || Array.isArray(answers))
    throw new JevError("Jev response has no answers object", "contract");
  return answers as Record<string, Record<string, unknown>>;
}

const prob = (a: Record<string, unknown> | undefined): number | null => {
  const v = a?.noul;
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1 ? v : null;
};

export class JevJudge implements Judge {
  readonly name = "jev" as const;
  readonly usage: JevUsage = { calls: 0, retries: 0, inputTokens: 0, outputTokens: 0 };
  private readonly route: JevRoute;
  private readonly fetchImpl: FetchLike;
  private readonly apiKey: string;
  private readonly opts: Required<Pick<JevJudgeOptions, "maxRetries" | "baseDelayMs" | "maxDelayMs" | "timeoutMs" | "threshold">>;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxUsd: number;
  private committedTokens = 0;

  constructor(o: JevJudgeOptions) {
    if (!o.apiKey) throw new JevError("Jev needs an API key", "auth");
    this.apiKey = o.apiKey;
    this.maxUsd = o.maxUsd ?? JEV_MAX_USD_PER_RUN;
    if (!(this.maxUsd > 0 && this.maxUsd <= JEV_MAX_USD_PER_RUN))
      throw new JevError(`The Jev dollar limit must be above 0 and at most US$${JEV_MAX_USD_PER_RUN}`, "budget");
    this.route = o.route ?? DEFAULT_JEV_ROUTE;
    this.fetchImpl = o.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
    this.opts = {
      maxRetries: o.maxRetries ?? 6,
      baseDelayMs: o.baseDelayMs ?? 1000,
      maxDelayMs: o.maxDelayMs ?? 60_000,
      timeoutMs: o.timeoutMs ?? 45_000,
      threshold: o.threshold ?? 0.5,
    };
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  get routeInfo() {
    const r = JEV_ROUTES[this.route];
    return { route: this.route, url: r.url, model: r.model };
  }

  /** What this judge may spend and what it has committed, at list price. */
  get spend() {
    return { maxUsd: this.maxUsd, committedUsd: this.committedTokens * JEV_USD_PER_INPUT_TOKEN };
  }

  budgetStop(requests: number): string | null {
    const tokens = this.committedTokens + requests * JEV_MAX_REQUEST_TOKENS;
    return tokens * JEV_USD_PER_INPUT_TOKEN > this.maxUsd
      ? `Jev dollar limit (US$${this.maxUsd}, US$${this.spend.committedUsd.toFixed(4)} committed)`
      : null;
  }

  /**
   * Replace a request's reservation with what Jev reported. Without a usable
   * count the full reservation stands: unknown is never treated as free.
   */
  private settle(raw: unknown) {
    const tokens = (raw as { usage?: { input_tokens?: unknown } } | null)?.usage?.input_tokens;
    if (typeof tokens === "number" && Number.isFinite(tokens) && tokens > 0)
      this.committedTokens += tokens - JEV_MAX_REQUEST_TOKENS;
  }

  private async post(body: unknown): Promise<unknown> {
    const { url } = JEV_ROUTES[this.route];
    for (let attempt = 0; ; attempt++) {
      // Reserve the most this attempt can cost before sending it. A retry, an
      // error or a timeout keeps its reservation, because it may still be billed.
      const stop = this.budgetStop(1);
      if (stop) throw new JevError(`${stop}; request not sent`, "budget");
      this.committedTokens += JEV_MAX_REQUEST_TOKENS;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), this.opts.timeoutMs);
      let status = 0;
      let retryAfterMs: number | undefined;
      try {
        const res = await this.fetchImpl(url, {
          method: "POST",
          headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: ctrl.signal,
        });
        status = res.status;
        if (res.ok) {
          const raw = await res.json();
          this.settle(raw);
          return raw;
        }
        if (status === 401 || status === 403) throw new JevError(`Jev refused the key (HTTP ${status})`, "auth", status);
        if (!RETRYABLE.has(status)) throw new JevError(`Jev rejected the request (HTTP ${status})`, "request", status);
        const ra = res.headers.get("retry-after");
        if (ra && Number.isFinite(Number(ra))) retryAfterMs = Number(ra) * 1000;
      } catch (e) {
        if (e instanceof JevError) throw e;
        status = 0; // network error or timeout: retryable
      } finally {
        clearTimeout(timer);
      }
      if (attempt >= this.opts.maxRetries) {
        throw new JevError(`Jev unavailable after ${attempt + 1} attempts (last HTTP ${status || "network"})`, "unavailable", status || undefined);
      }
      this.usage.retries += 1;
      const backoff = Math.min(this.opts.maxDelayMs, this.opts.baseDelayMs * 2 ** attempt);
      await this.sleep(Math.min(this.opts.maxDelayMs, retryAfterMs ?? backoff + Math.floor(Math.random() * this.opts.baseDelayMs)));
    }
  }

  async judge(job: JudgeJob, result: FactoryResult): Promise<Judgement> {
    const { body, keys } = buildJevRequest(job, result, JEV_ROUTES[this.route].model);
    const raw = await this.post(body);
    this.usage.calls += 1;
    const usage = (raw as { usage?: { input_tokens?: unknown; output_tokens?: unknown } })?.usage;
    if (typeof usage?.input_tokens === "number") this.usage.inputTokens += usage.input_tokens;
    if (typeof usage?.output_tokens === "number") this.usage.outputTokens += usage.output_tokens;
    const answers = parseAnswers(raw);

    const t = this.opts.threshold;
    const catalogue = new Map(JUDGE_CATALOGUE.map((c) => [c.itemType, c]));
    const lines: Judgement["lines"] = [];
    const missing: MissingFinding[] = [];
    const thresholds: Judgement["thresholds"] = [];
    for (const k of keys) {
      const p = prob(answers[k.key]);
      if (k.kind === "line") lines.push({ itemType: k.itemType, warranted: p === null ? null : p >= t, p: p ?? undefined });
      else if (k.kind === "missing" && p !== null && p >= t) {
        const c = catalogue.get(k.itemType)!;
        missing.push({ itemType: c.itemType, description: c.description, severity: c.severity, domain: c.domain, sources: c.sources });
      } else if (k.kind === "threshold" && p !== null) thresholds.push({ itemType: k.itemType, correct: p >= t });
    }
    const score = answers.overall?.score;
    const overall = typeof score === "number" && Number.isFinite(score) ? Math.max(0, Math.min(1, score / (OVERALL_LEVELS.length - 1))) : undefined;
    return { judge: this.name, jobId: job.id, lines, missing, thresholds, overall };
  }
}

/** Jev from the environment, or null when the route's key is not set (dark by default). */
export function jevJudgeFromEnv(route: JevRoute = DEFAULT_JEV_ROUTE, extra: Omit<JevJudgeOptions, "apiKey" | "route"> = {}): JevJudge | null {
  const key = readEnv(JEV_ROUTES[route].keyName);
  if (!key || !key.trim()) return null;
  return new JevJudge({ ...extra, apiKey: key.trim(), route });
}
