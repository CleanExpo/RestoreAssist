import { describe, expect, it } from "vitest";
import { regulation } from "@/lib/compliance/regulatory-registry";
import { ALL_ATOMS, FACTS, SOURCES, calibrate, calibrateCounts, evaluateCondition, runKnowledgeFactory, type KnowledgeAtom } from "../..";
import {
  EXPERT_ADDITIONS,
  EXPERT_CORRECTIONS,
  EXPERT_RULES,
  HOLDOUT_SEED_SALT,
  RandomJudge,
  ReferenceJudge,
  candidateLiterals,
  evaluateHeldOut,
  factsIn,
  generateJob,
  induce,
  learnProposals,
  learningCurveCsv,
  outcomesFrom,
  runLearningLoop,
  scoreAgainstExpert,
  subSeed,
  validateProposal,
  type JudgedRecord,
  type LoopState,
  type Proposal,
} from "..";

const jobs = (seed: number, n: number) => Array.from({ length: n }, (_, i) => generateJob(seed, i));

describe("synthetic job generator", () => {
  it("is reproducible: the same seed and index give the same job", () => {
    expect(generateJob(5, 17)).toEqual(generateJob(5, 17));
    expect(generateJob(5, 17).trueFacts).not.toEqual(generateJob(6, 17).trueFacts);
  });

  it("covers all seven domains, AU and NZ, and the edge cases that decide scopes", () => {
    const js = jobs(11, 3000);
    expect(new Set(js.map((j) => j.primary)).size).toBe(7);
    expect(new Set(js.map((j) => j.jurisdiction))).toEqual(new Set(["AU", "NZ"]));
    const tags = new Set(js.flatMap((j) => j.tags));
    for (const t of [
      "near-presumption-year",
      "multi-hazard",
      "missing-facts",
      "mould-condition-2",
      "mould-condition-3",
      "cat3-vulnerable-occupants",
      "nz-rental-use_only",
      "nz-rental-manufacture",
      "lab-activity-unknown",
      "standing-over-48h",
    ])
      expect(tags, t).toContain(t);
  });

  it("uses only question-bank facts and fictional ids, and hides missing facts from the engine", () => {
    for (const j of jobs(3, 500)) {
      expect(j.id).toMatch(/^syn-\d+-\d+$/);
      for (const k of Object.keys(j.trueFacts)) expect(FACTS[k], k).toBeDefined();
      for (const [k, v] of Object.entries(j.facts)) expect(v).toEqual(j.trueFacts[k]);
    }
  });

  it("puts buildings either side of the registry's presumption years (never a typed year)", () => {
    const au = Number(regulation("asbestos.presumption-year.au").value);
    const years = jobs(9, 2000).filter((j) => j.jurisdiction === "AU").map((j) => Number(j.trueFacts.yearBuilt));
    expect(years.some((y) => y === au - 1)).toBe(true);
    expect(years.some((y) => y === au)).toBe(true);
  });
});

describe("expert answer key", () => {
  it("every correction and addition cites a registered source and asks only catalogue facts", () => {
    for (const r of EXPERT_RULES) {
      for (const s of r.sources) expect(SOURCES[s], `${r.key} → ${s}`).toBeDefined();
      for (const f of factsIn(r.when)) expect(FACTS[f], `${r.key} → ${f}`).toBeDefined();
    }
    for (const id of Object.keys(EXPERT_CORRECTIONS)) expect(ALL_ATOMS.some((a) => a.id === id), id).toBe(true);
    expect(EXPERT_ADDITIONS.length).toBeGreaterThan(0);
  });

  it("scores a scope that matches the expert exactly at 1, and flags what the shipped engine misses", () => {
    const facts = { ...generateJob(1, 0).trueFacts, waterCategory: "3", porousMaterialsAffected: true, clandestineSuspected: false };
    const perfect: KnowledgeAtom[] = EXPERT_RULES.map((r, i) => ({
      id: `expert.rule-${i}@1`,
      domain: r.domain,
      title: r.itemType,
      jurisdictions: r.jurisdictions,
      when: r.when,
      severity: r.severity,
      action: { itemType: r.itemType, description: r.description },
      mechanism: "x".repeat(61),
      verification: r.threshold !== undefined ? { method: "m", criterion: "c", threshold: r.threshold } : undefined,
      sources: r.sources,
      tier: "standard",
    }));
    const job = { ...generateJob(1, 0), trueFacts: facts, facts, jurisdiction: "NZ" as const };
    const answer = new Map(
      [...runKnowledgeFactory(facts, "NZ", perfect).lines, ...runKnowledgeFactory(facts, "NZ", perfect).stopWork].map((l) => [
        l.itemType,
        { itemType: l.itemType, description: l.description, domain: "water" as const, severity: l.severity, sources: [], thresholds: [], dependsOn: [] },
      ]),
    );
    expect(scoreAgainstExpert(runKnowledgeFactory(facts, "NZ", perfect), answer, facts).composite).toBe(1);
    const shipped = scoreAgainstExpert(runKnowledgeFactory(job.facts, "NZ"), answer, facts);
    expect(shipped.missing).toContain("sewage_disinfection");
  });

  it("marks physical removal on a Condition 2 job as false scope (founder ruling)", () => {
    const j = jobs(21, 4000).find((x) => x.trueFacts.mouldCondition === "2" && x.facts.visibleMouldGrowth === true)!;
    const s = scoreAgainstExpert(runKnowledgeFactory(j.facts, j.jurisdiction), j.expert, j.facts);
    expect(s.falseLines).toContain("mould_physical_removal");
  });
});

describe("judges", () => {
  it("the reference judge is labelled reference-judge, sees only recorded facts, and agrees with the key when noise is 0", async () => {
    const judge = new ReferenceJudge({ noise: 0 });
    expect(judge.name).toBe("reference-judge");
    for (const job of jobs(4, 300)) {
      const r = runKnowledgeFactory(job.facts, job.jurisdiction);
      const j = await judge.judge({ id: job.id, jurisdiction: job.jurisdiction, facts: job.facts }, r);
      expect(j.judge).toBe("reference-judge");
      for (const l of j.lines) if (l.warranted !== null) expect(l.warranted, `${job.id} ${l.itemType}`).toBe(job.expert.has(l.itemType));
    }
  });
});

describe("learner", () => {
  const recordsFor = (n: number) => {
    const judge = new ReferenceJudge({ noise: 0.05 });
    return jobs(31, n).map((job): JudgedRecord => {
      const r = runKnowledgeFactory(job.facts, job.jurisdiction);
      const j = judge.judgeSync({ id: job.id, jurisdiction: job.jurisdiction, facts: job.facts }, r);
      return {
        jurisdiction: job.jurisdiction,
        facts: job.facts,
        required: [...j.lines.filter((l) => l.warranted).map((l) => l.itemType), ...j.missing.map((m) => m.itemType)],
        unwarranted: j.lines.filter((l) => l.warranted === false).map((l) => l.itemType),
        missing: j.missing,
        fired: r.firedAtomIds,
      };
    });
  };

  it("recovers the NZ Category 3 disinfection gap blind, from noisy verdicts", () => {
    const { proposals } = learnProposals(recordsFor(6000), ALL_ATOMS, [], new Set());
    const nz = proposals.find((p) => p.atom.id === "learned.sewage-disinfection.nz@1");
    expect(nz?.atom.when).toEqual({ fact: "waterCategory", op: "eq", value: "3" });
    expect(nz?.atom.tier).toBe("field_outcome");
    expect(nz?.atom.jurisdictions).toEqual(["NZ"]);
    const mould = proposals.find((p) => p.replaces === "mould.physical-removal@1");
    expect(JSON.stringify(mould?.atom.when)).toContain('"mouldCondition","op":"eq","value":"3"');
  });

  it("does not buy a literal with noise: random labels induce nothing", () => {
    const recs = recordsFor(3000);
    const lits = candidateLiterals(recs);
    let x = 7;
    const rand = () => ((x = (x * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const pos: number[] = [];
    const neg: number[] = [];
    recs.forEach((_, i) => (rand() < 0.5 ? pos : neg).push(i));
    const t = lits.map((l) => Uint8Array.from(recs, (r) => (evaluateCondition(l, r.facts).value === true ? 1 : 0)));
    expect(induce(pos, neg, t, lits, 0.8, 3).literals).toEqual([]);
  });

  it("validation refuses unsafe or unsupported proposals", () => {
    const base = ALL_ATOMS.find((a) => a.id === "cross.electrical-isolation@1")!;
    const o = { minSupport: 20, minPrecision: 0.9, minRecallNew: 0.8, minRecallRevision: 0.85, maxLiterals: 3, round: 1 };
    const rev: Proposal = {
      kind: "revision",
      replaces: base.id,
      itemType: base.action.itemType,
      jurisdiction: "AU",
      atom: { ...base, id: "cross.electrical-isolation@2", tier: "field_outcome" },
      evidence: { support: 50, precision: 0.99, recall: 0.99, basePrecision: 0.5 },
    };
    expect(validateProposal(rev, ALL_ATOMS, o)).toContain("never narrows a stop-work atom");
    const year: Proposal = {
      kind: "new",
      itemType: "x_line",
      jurisdiction: "AU",
      atom: { ...base, id: "learned.x-line.au@1", severity: "required", when: { fact: "yearBuilt", op: "lt", value: 1 }, sources: ["nope"] },
      evidence: { support: 50, precision: 0.99, recall: 0.99 },
    };
    const errs = validateProposal(year, ALL_ATOMS, o);
    expect(errs).toContain("learned test on a regulatory year");
    expect(errs).toContain("unregistered source nope");
  });
});

describe("outcome attribution", () => {
  it("grades a candidate new atom only on what it adds, never on a shipped line's credit", () => {
    const base = ALL_ATOMS.find((a) => a.id === "fire.dry-clean-first@1")!;
    const dup: KnowledgeAtom = { ...base, id: "learned.fire-dry-soot-removal.au@1", when: { fact: "sootOnPorousSurfaces", op: "truthy" }, tier: "field_outcome" };
    const facts = { fireResidueType: "natural", sootOnPorousSurfaces: true };
    const r = runKnowledgeFactory(facts, "AU", [...ALL_ATOMS, dup]);
    const j = { judge: "reference-judge" as const, jobId: "t", lines: [{ itemType: base.action.itemType, warranted: true }], missing: [], thresholds: [] };
    const byId = new Map([...ALL_ATOMS, dup].map((a) => [a.id, a]));
    const ids = (m: Set<string>) => outcomesFrom(r, j, byId, m).map((o) => o.atomId);
    expect(ids(new Set())).toContain(dup.id);
    expect(ids(new Set([dup.id]))).not.toContain(dup.id);
    expect(ids(new Set([dup.id]))).toContain(base.id);
  });
});

describe("calibration from counts", () => {
  it("gives the same standings as calibrate() on the equivalent outcome stream", () => {
    const tiers = { a: "field_outcome" as const, b: "standard" as const, c: "field_outcome" as const };
    const outcomes = [
      ...Array.from({ length: 30 }, () => ({ atomId: "a", passed: true })),
      ...Array.from({ length: 10 }, (_, i) => ({ atomId: "b", passed: i < 2 })),
      { atomId: "c", passed: false },
      { atomId: "zzz", passed: true },
    ];
    const counts = { a: { passes: 30, fails: 0 }, b: { passes: 2, fails: 8 }, c: { passes: 0, fails: 1 } };
    expect(calibrateCounts(tiers, counts)).toEqual(calibrate(tiers, outcomes));
  });
});

describe("the loop", () => {
  const small = { rounds: 3, jobsPerRound: 3000, holdoutSize: 1500, earlyStop: false, seed: 77 };

  it("held-out jobs are never training jobs", () => {
    const hold = subSeed(77, HOLDOUT_SEED_SALT);
    for (let r = 1; r <= 10; r++) expect(subSeed(77, r)).not.toBe(hold);
  });

  it("improves the held-out score when the judge is informative", async () => {
    const s = await runLearningLoop(new ReferenceJudge({ noise: 0.05 }), small);
    const first = s.metrics[0].heldOut;
    const last = s.metrics[s.metrics.length - 1].heldOut;
    expect(last.composite - first.composite).toBeGreaterThan(0.015);
    expect(last.noFalseScope).toBeGreaterThan(first.noFalseScope);
    expect(s.candidates.some((c) => c.status === "promoted")).toBe(true);
    // Never promotes a narrowing of a stop-work or government atom.
    for (const c of s.candidates.filter((x) => x.proposal.kind === "revision")) {
      const orig = ALL_ATOMS.find((a) => a.id === c.proposal.replaces)!;
      expect(orig.severity).not.toBe("stop_work");
      expect(orig.tier).not.toBe("government");
    }
  });

  it("FALSIFICATION: does not improve when the judge is random", async () => {
    const s = await runLearningLoop(new RandomJudge(), small);
    expect(s.candidates.filter((c) => c.status === "promoted")).toEqual([]);
    const h = s.metrics.map((m) => m.heldOut.composite);
    expect(Math.max(...h) - h[0]).toBeLessThan(1e-9);
    // The bad judge shows up as low agreement with the expert key.
    expect(s.metrics[1].training!.judgeAgreement).toBeLessThan(0.6);
  });

  it("FALSIFICATION: a candidate graded by a random judge is never promoted (calibration gate)", async () => {
    const real = await runLearningLoop(new ReferenceJudge({ noise: 0.05 }), { ...small, rounds: 1 });
    const seeded = real.candidates.map((c) => ({ ...c, status: "candidate" as const }));
    expect(seeded.length).toBeGreaterThan(0);
    const resume: LoopState = { ...JSON.parse(JSON.stringify(real)), judge: "random-judge", candidates: seeded, counts: {} };
    const s = await runLearningLoop(new RandomJudge(), { ...small, rounds: 3 }, resume);
    expect(s.candidates.filter((c) => c.status === "promoted")).toEqual([]);
    expect(s.metrics[s.metrics.length - 1].heldOut.composite).toBe(s.metrics[0].heldOut.composite);
  });

  it("stops early per the ten-x ratchet when gains flatten", async () => {
    const s = await runLearningLoop(new ReferenceJudge({ noise: 0.05 }), { ...small, rounds: 10, jobsPerRound: 2000, earlyStop: true });
    expect(s.roundsDone).toBeLessThan(10);
    expect(s.stopReason).toMatch(/ten-x ratchet/);
  });

  it("stops at a judge-call cap mid-round and resumes to the same result", async () => {
    const opts = { ...small, rounds: 2, jobsPerRound: 1000, holdoutSize: 500, checkpointEvery: 250 };
    const full = await runLearningLoop(new ReferenceJudge({ noise: 0.05 }), opts);
    let saved: LoopState | undefined;
    const part = await runLearningLoop(new ReferenceJudge({ noise: 0.05 }), { ...opts, maxJudgeCalls: 1500 }, undefined, {
      onCheckpoint: (st) => {
        saved = JSON.parse(JSON.stringify(st));
      },
    });
    expect(part.stopReason).toMatch(/cap/);
    expect(part.roundsDone).toBe(1);
    expect(saved?.partial?.processed).toBe(500);
    saved!.stopReason = undefined;
    const resumed = await runLearningLoop(new ReferenceJudge({ noise: 0.05 }), opts, saved);
    expect(resumed.judgeCalls).toBe(2000);
    expect(resumed.metrics.map((m) => m.heldOut.composite)).toEqual(full.metrics.map((m) => m.heldOut.composite));
    expect(resumed.candidates.map((c) => [c.proposal.atom.id, c.status])).toEqual(full.candidates.map((c) => [c.proposal.atom.id, c.status]));
  });

  it("writes a learning curve with one row per round", async () => {
    const s = await runLearningLoop(new ReferenceJudge(), { ...small, rounds: 1, jobsPerRound: 500, holdoutSize: 200 });
    const csv = learningCurveCsv(s.metrics).trim().split("\n");
    expect(csv[0]).toMatch(/^round,judge,jobs_judged_total,heldout_composite/);
    expect(csv).toHaveLength(3);
    expect(csv[1].startsWith("0,reference-judge,0,")).toBe(true);
  });

  it("baseline held-out score is the shipped engine's", () => {
    expect(evaluateHeldOut(ALL_ATOMS, 77, 300).jobs).toBe(300);
  });
});
