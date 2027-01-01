import { afterEach, describe, expect, it, vi } from "vitest";
import { runKnowledgeFactory } from "../..";
import { DEFAULT_JEV_ROUTE, JEV_ROUTES, JevError, JevJudge, buildJevRequest, generateJob, jevJudgeFromEnv, runLearningLoop } from "..";

const KEY = "ts-test-key-do-not-print-0123456789";

type Call = { url: string; init: { method: string; headers: Record<string, string>; body: string } };

function mockFetch(responder: (body: { questions: Record<string, { type: string }> }, n: number) => { status: number; json?: unknown; headers?: Record<string, string> }) {
  const calls: Call[] = [];
  const fetchImpl = vi.fn(async (url: string, init: Call["init"]) => {
    calls.push({ url, init });
    const r = responder(JSON.parse(init.body), calls.length);
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      headers: { get: (k: string) => r.headers?.[k.toLowerCase()] ?? null },
      json: async () => r.json,
    };
  });
  return { fetchImpl, calls };
}

/** Answers every question: lines warranted (0.9), nothing missing (0.1), thresholds right, score 3/4. */
const happy = (body: { questions: Record<string, { type: string }> }) => ({
  status: 200,
  json: {
    model: "jev-1.13.0",
    answers: Object.fromEntries(
      Object.entries(body.questions).map(([k, q]) =>
        q.type === "score" ? [k, { type: "score", score: 3 }] : [k, { type: "noul", noul: k.startsWith("missing_") ? 0.1 : 0.9 }],
      ),
    ),
    usage: { input_tokens: 1000, output_tokens: 40 },
  },
});

const job = generateJob(3, 1);
const jj = { id: job.id, jurisdiction: job.jurisdiction, facts: job.facts };
const result = runKnowledgeFactory(job.facts, job.jurisdiction);
const noSleep = async () => {};

afterEach(() => vi.unstubAllEnvs());

describe("JevJudge", () => {
  it("defaults to the founder's TypeSafe account route", () => {
    expect(DEFAULT_JEV_ROUTE).toBe("typesafe");
    expect(JEV_ROUTES.typesafe).toMatchObject({ url: "https://api.typesafe.ai/v1/systemone", model: "jev-latest", keyName: "TYPESAFE_API_KEY" });
  });

  it("sends one typed System One request per job: noul per line, score overall, bearer key", async () => {
    const { fetchImpl, calls } = mockFetch(happy);
    const judge = new JevJudge({ apiKey: KEY, fetchImpl, sleep: noSleep });
    const j = await judge.judge(jj, result);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.typesafe.ai/v1/systemone");
    expect(calls[0].init.headers.Authorization).toBe(`Bearer ${KEY}`);
    const body = JSON.parse(calls[0].init.body);
    expect(body.model).toBe("jev-latest");
    expect(body.questions.overall.type).toBe("score");
    const lineKeys = Object.keys(body.questions).filter((k) => k.startsWith("line_"));
    expect(lineKeys).toHaveLength(result.stopWork.length + result.lines.length);
    expect(JSON.stringify(body.state)).not.toContain(KEY);
    expect(j.judge).toBe("jev");
    expect(j.lines.every((l) => l.warranted === true)).toBe(true);
    expect(j.missing).toEqual([]);
    expect(j.overall).toBe(0.75);
    expect(judge.usage).toMatchObject({ calls: 1, inputTokens: 1000, outputTokens: 40 });
  });

  it("can use the Vercel AI Gateway route instead", async () => {
    const { fetchImpl, calls } = mockFetch(happy);
    await new JevJudge({ apiKey: KEY, route: "gateway", fetchImpl, sleep: noSleep }).judge(jj, result);
    expect(calls[0].url).toBe(JEV_ROUTES.gateway.url);
    expect(JSON.parse(calls[0].init.body).model).toBe("typesafe-ai/jev");
  });

  it("asks 'missing?' only for lines in hazard domains the facts point at", () => {
    const { keys } = buildJevRequest(jj, result, "jev-latest");
    expect(keys.filter((k) => k.kind === "missing").length).toBeLessThan(45);
  });

  it("backs off on 429, honouring Retry-After, then succeeds", async () => {
    const sleeps: number[] = [];
    const { fetchImpl, calls } = mockFetch((b, n) => (n < 3 ? { status: 429, headers: { "retry-after": "2" } } : happy(b)));
    const judge = new JevJudge({ apiKey: KEY, fetchImpl, sleep: async (ms) => void sleeps.push(ms) });
    await judge.judge(jj, result);
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([2000, 2000]);
    expect(judge.usage.retries).toBe(2);
  });

  it("does not retry a refused key, and never puts the key in the error", async () => {
    const { fetchImpl, calls } = mockFetch(() => ({ status: 401 }));
    const err = await new JevJudge({ apiKey: KEY, fetchImpl, sleep: noSleep }).judge(jj, result).catch((e) => e);
    expect(err).toBeInstanceOf(JevError);
    expect(err.kind).toBe("auth");
    expect(calls).toHaveLength(1);
    expect(String(err.message)).not.toContain(KEY);
  });

  it("gives up after the retry budget on persistent 5xx", async () => {
    const { fetchImpl, calls } = mockFetch(() => ({ status: 503 }));
    const err = await new JevJudge({ apiKey: KEY, fetchImpl, sleep: noSleep, maxRetries: 2 }).judge(jj, result).catch((e) => e);
    expect(err.kind).toBe("unavailable");
    expect(calls).toHaveLength(3);
  });

  it("fails closed on a response shape it does not recognise", async () => {
    const { fetchImpl } = mockFetch(() => ({ status: 200, json: { output: "prose" } }));
    const err = await new JevJudge({ apiKey: KEY, fetchImpl, sleep: noSleep }).judge(jj, result).catch((e) => e);
    expect(err.kind).toBe("contract");
  });

  it("is dark by default: no key in the environment, no judge", () => {
    vi.stubEnv("TYPESAFE_API_KEY", "");
    vi.stubEnv("AI_GATEWAY_API_KEY", "");
    expect(jevJudgeFromEnv()).toBeNull();
    expect(jevJudgeFromEnv("gateway")).toBeNull();
    vi.stubEnv("TYPESAFE_API_KEY", KEY);
    expect(jevJudgeFromEnv()).toBeInstanceOf(JevJudge);
  });
});

describe("Jev dry run through the loop (mocked fetch only)", () => {
  it("judges every training job with one call and labels the run jev", async () => {
    const { fetchImpl, calls } = mockFetch(happy);
    const judge = new JevJudge({ apiKey: KEY, fetchImpl, sleep: noSleep });
    const s = await runLearningLoop(judge, { rounds: 2, jobsPerRound: 60, holdoutSize: 100, earlyStop: false, concurrency: 4 });
    expect(calls).toHaveLength(120);
    expect(s.judgeCalls).toBe(120);
    expect(s.metrics.every((m) => m.judge === "jev")).toBe(true);
    expect(JSON.stringify(s)).not.toContain(KEY);
  });

  it("stops closed, learning nothing, when Jev is down", async () => {
    const { fetchImpl } = mockFetch(() => ({ status: 503 }));
    const judge = new JevJudge({ apiKey: KEY, fetchImpl, sleep: noSleep, maxRetries: 0 });
    const s = await runLearningLoop(judge, { rounds: 2, jobsPerRound: 100, holdoutSize: 50, earlyStop: false, concurrency: 10 });
    expect(s.stopReason).toMatch(/judge failing/);
    expect(s.roundsDone).toBe(0);
    expect(s.candidates).toEqual([]);
  });
});
