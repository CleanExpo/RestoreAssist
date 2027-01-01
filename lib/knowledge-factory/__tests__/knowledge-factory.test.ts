import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "fs";
import { join } from "path";
import { regulation } from "@/lib/compliance/regulatory-registry";
import { applicableStandard } from "@/lib/nir-standards-mapping";
import {
  ALL_ATOMS,
  FACTS,
  SOURCES,
  calibrate,
  evaluateCondition,
  runKnowledgeFactory,
  scorecard,
  PROMOTION,
  type Condition,
} from "..";

function factsIn(c: Condition): string[] {
  if ("all" in c) return c.all.flatMap(factsIn);
  if ("any" in c) return c.any.flatMap(factsIn);
  return [c.fact];
}

describe("atom integrity", () => {
  it("has unique, versioned ids", () => {
    const ids = ALL_ATOMS.map((a) => a.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^[a-z_]+(\.[a-z0-9-]+)+@\d+$/);
  });

  it("cites only registered sources, matching the atom's jurisdictions", () => {
    for (const a of ALL_ATOMS) {
      expect(a.sources.length).toBeGreaterThan(0);
      for (const s of a.sources) {
        expect(SOURCES[s], `${a.id} cites unknown source ${s}`).toBeDefined();
        const covered = a.jurisdictions.some((j) => SOURCES[s].jurisdictions.includes(j));
        expect(covered, `${a.id}: ${s} covers none of ${a.jurisdictions.join(",")}`).toBe(true);
      }
    }
  });

  it("depends only on facts the question bank can ask", () => {
    for (const a of ALL_ATOMS) for (const f of factsIn(a.when)) expect(FACTS[f], `${a.id} → ${f}`).toBeDefined();
  });

  it("explains every decision", () => {
    for (const a of ALL_ATOMS) expect(a.mechanism.length).toBeGreaterThan(60);
  });

  it("never hand-types an IICRC edition (applicableStandard owns it)", () => {
    const dir = join(__dirname, "..");
    const files = [
      ...readdirSync(dir).filter((f) => f.endsWith(".ts")).map((f) => join(dir, f)),
      ...readdirSync(join(dir, "atoms")).map((f) => join(dir, "atoms", f)),
    ];
    for (const f of files) expect(readFileSync(f, "utf8"), f).not.toMatch(/S(500|520|540|700):20\d\d/);
  });

  it("covers all seven domains", () => {
    const sc = scorecard();
    for (const d of sc.domains) expect(d.atoms, d.domain).toBeGreaterThan(0);
  });
});

describe("three-valued conditions", () => {
  it("is unknown when a needed fact is missing, false when any 'all' part is false", () => {
    const c: Condition = { all: [{ fact: "a", op: "truthy" }, { fact: "b", op: "gt", value: 1 }] };
    expect(evaluateCondition(c, { a: true }).value).toBeNull();
    expect(evaluateCondition(c, { a: true }).missing).toEqual(["b"]);
    expect(evaluateCondition(c, { a: false }).value).toBe(false);
    expect(evaluateCondition(c, { a: true, b: 2 }).value).toBe(true);
  });
  it("'any' is true as soon as one part is true, even with others unknown", () => {
    const c: Condition = { any: [{ fact: "a", op: "truthy" }, { fact: "b", op: "truthy" }] };
    expect(evaluateCondition(c, { a: true }).value).toBe(true);
  });
});

describe("clandestine — AU and NZ thresholds differ", () => {
  const base = { clandestineSuspected: true, methScreenMethod: "laboratory", porousMaterialsAffected: false };

  it("AU residential validates to 0.5 µg/100 cm² and stops work first", () => {
    const r = runKnowledgeFactory({ ...base, propertyUse: "residential", clandestineActivity: "use_only" }, "AU");
    expect(r.stopWork.map((l) => l.itemType)).toContain("clan_hazard_assessment");
    const v = r.clearance.find((c) => c.itemType === "clan_validation_sampling");
    expect(v?.threshold).toBe(0.5);
  });

  it("AU commercial validates to 10 µg/100 cm²", () => {
    const r = runKnowledgeFactory({ ...base, propertyUse: "commercial", clandestineActivity: "use_only" }, "AU");
    expect(r.clearance.find((c) => c.itemType === "clan_validation_sampling")?.threshold).toBe(10);
  });

  it("NZ rental where meth was only used validates to 15, not 1.5", () => {
    const r = runKnowledgeFactory({ ...base, propertyUse: "rental_residential", clandestineActivity: "use_only" }, "NZ");
    expect(r.clearance.find((c) => c.itemType === "clan_validation_sampling")?.threshold).toBe(15);
  });

  it("NZ rental where meth was made validates to NZS 8510's 1.5", () => {
    const r = runKnowledgeFactory({ ...base, propertyUse: "rental_residential", clandestineActivity: "manufacture" }, "NZ");
    expect(r.clearance.find((c) => c.itemType === "clan_validation_sampling")?.threshold).toBe(1.5);
    expect(r.lines.map((l) => l.itemType)).toContain("clan_chemical_contamination_survey");
  });

  it("a field kit result triggers laboratory sampling", () => {
    const r = runKnowledgeFactory({ ...base, methScreenMethod: "presumptive_kit", propertyUse: "residential" }, "AU");
    expect(r.lines.map((l) => l.itemType)).toContain("clan_lab_quantitative_sampling");
  });
});

describe("cross-hazard and questions", () => {
  it("asbestos cut-off follows the regulatory registry for each jurisdiction", () => {
    const au = Number(regulation("asbestos.presumption-year.au").value);
    const nz = Number(regulation("asbestos.presumption-year.nz").value);
    const stops = (y: number, j: "AU" | "NZ") =>
      runKnowledgeFactory({ fireResidueType: "synthetic", yearBuilt: y }, j).stopWork.map((l) => l.itemType);
    expect(stops(au - 1, "AU")).toContain("cross_asbestos_assessment");
    expect(stops(au, "AU")).not.toContain("cross_asbestos_assessment");
    expect(stops(nz - 1, "NZ")).toContain("cross_asbestos_assessment");
    expect(stops(nz, "NZ")).not.toContain("cross_asbestos_assessment");
  });

  it("a building between the old 1990 rule of thumb and the AU legal date still stops for asbestos", () => {
    const r = runKnowledgeFactory({ materialsToBeDisturbed: true, yearBuilt: 1995 }, "AU"); // regulatory-year-ignore
    expect(r.stopWork.map((l) => l.itemType)).toContain("cross_asbestos_assessment");
  });

  it("asks the in-context stop-work question first: build year on a fire job", () => {
    const r = runKnowledgeFactory({ fireResidueType: "protein" }, "AU");
    expect(r.questions[0]).toMatchObject({ fact: "yearBuilt", severity: "stop_work", kind: "follow_up" });
  });

  it("does not lead a sewage job with an unrelated meth-lab screen", () => {
    const r = runKnowledgeFactory({ waterCategory: "3" }, "AU");
    const first = r.questions[0];
    expect(first.kind).toBe("follow_up");
    expect(first.fact).not.toBe("clandestineSuspected");
    expect(r.questions.find((q) => q.fact === "clandestineSuspected")?.kind).toBe("screening");
  });

  it("mould with an unfixed source is a stop-work", () => {
    const r = runKnowledgeFactory({ visibleMouldGrowth: true, mouldCondition: "3", moistureSourceResolved: false, affectedAreaM2: 4 }, "AU");
    expect(r.stopWork.map((l) => l.itemType)).toContain("mould_moisture_source_repair");
    expect(r.lines.map((l) => l.itemType)).toContain("mould_containment_negative_air");
  });

  it("sewage: ARTG disinfectant line is Australian only; quantities come from facts", () => {
    const facts = { waterCategory: "3", porousMaterialsAffected: true, affectedAreaM2: 22 };
    const au = runKnowledgeFactory(facts, "AU");
    expect(au.lines.find((l) => l.itemType === "sewage_porous_removal")?.quantity).toBe(22);
    expect(au.lines.map((l) => l.itemType)).toContain("sewage_disinfection");
    expect(runKnowledgeFactory(facts, "NZ").lines.map((l) => l.itemType)).not.toContain("sewage_disinfection");
  });

  it("every fired line carries a reason and a citation", () => {
    const r = runKnowledgeFactory(
      { waterCategory: "3", porousMaterialsAffected: true, yearBuilt: 1962, materialsToBeDisturbed: true, paintedSurfacesDisturbed: true },
      "AU",
    );
    for (const l of [...r.stopWork, ...r.lines]) {
      expect(l.why.length).toBeGreaterThan(0);
      expect(l.citations.length).toBeGreaterThan(0);
    }
  });
});

describe("calibration — the learning loop", () => {
  it("a government atom starts trusted", () => {
    const [s] = calibrate({ g: "government" }, []);
    expect(s.status).toBe("trusted");
  });

  it("a field-learned candidate is promoted only with enough passing jobs", () => {
    const few = calibrate({ f: "field_outcome" }, Array.from({ length: 5 }, () => ({ atomId: "f", passed: true })));
    expect(few[0].status).toBe("learning");
    const many = calibrate(
      { f: "field_outcome" },
      Array.from({ length: PROMOTION.minJobs + 10 }, () => ({ atomId: "f", passed: true })),
    );
    expect(many[0].status).toBe("promote");
  });

  it("an atom that keeps failing in the field is flagged for hygienist review", () => {
    const out = Array.from({ length: 30 }, (_, i) => ({ atomId: "p", passed: i % 3 === 0 }));
    expect(calibrate({ p: "industry_practice" }, out)[0].status).toBe("review");
  });

  it("ignores outcomes for atoms it does not know", () => {
    expect(calibrate({ a: "standard" }, [{ atomId: "ghost", passed: false }])).toHaveLength(1);
  });
});

describe("standard editions follow the job's jurisdiction", () => {
  it("AU and NZ cite AS-IICRC S500:2025; NZ cites no other Australian adoption", () => {
    const facts = { waterCategory: "1" };
    const au = runKnowledgeFactory(facts, "AU").lines.flatMap((l) => l.citations);
    const nz = runKnowledgeFactory(facts, "NZ").lines.flatMap((l) => l.citations);
    expect(au).toContain(applicableStandard("S500", "AU"));
    expect(au.some((c) => c.startsWith("AS-IICRC S500"))).toBe(true);
    expect(nz).toContain(applicableStandard("S500", "NZ"));
    // Founder ruling 14/12/2026: one S500 edition in every jurisdiction.
    expect(applicableStandard("S500", "NZ")).toBe("AS-IICRC S500:2025");
    expect(nz.filter((c) => c.startsWith("AS-IICRC") && !c.startsWith("AS-IICRC S500"))).toEqual([]);
  });
});

describe("review fixes (PR #2953)", () => {
  it("unknown clandestine activity gets the manufacture chemical survey", () => {
    const r = runKnowledgeFactory({ clandestineSuspected: true, clandestineActivity: "unknown" }, "AU");
    expect(r.lines.map((l) => l.itemType)).toContain("clan_chemical_contamination_survey");
  });

  it("keeps every clearance test that fires for the same itemType", () => {
    const atom = (id: string, threshold: number) => ({
      id,
      domain: "water" as const,
      title: id,
      jurisdictions: ["AU" as const],
      when: { fact: "waterCategory", op: "eq" as const, value: "1" },
      severity: "required" as const,
      action: { itemType: "same_item", description: "x" },
      mechanism: "m",
      verification: { method: "m", criterion: "c", threshold },
      sources: ["trade.practice"],
      tier: "industry_practice" as const,
    });
    const r = runKnowledgeFactory({ waterCategory: "1" }, "AU", [atom("a@1", 5), atom("b@1", 2)]);
    expect(r.clearance.map((c) => c.threshold).sort()).toEqual([2, 5]);
  });

  it("'none' answers close a screening question without firing hazard scope", () => {
    const r = runKnowledgeFactory({ waterCategory: "none", waterClass: "none", fireResidueType: "none" }, "AU");
    expect([...r.stopWork, ...r.lines]).toHaveLength(0);
    expect(r.questions.map((q) => q.fact)).not.toContain("fireResidueType");
    expect(r.questions.map((q) => q.fact)).not.toContain("waterCategory");
  });

  it("asks for the original construction year", () => {
    expect(FACTS.yearBuilt.question).toMatch(/originally constructed/);
  });
});

describe("switch", () => {
  it("is off unless explicitly turned on", async () => {
    const { isKnowledgeFactoryEnabled } = await import("../flag");
    expect(isKnowledgeFactoryEnabled(undefined)).toBe(false);
    expect(isKnowledgeFactoryEnabled("false")).toBe(false);
    expect(isKnowledgeFactoryEnabled(" TRUE ")).toBe(true);
    expect(isKnowledgeFactoryEnabled("1")).toBe(true);
  });
});
