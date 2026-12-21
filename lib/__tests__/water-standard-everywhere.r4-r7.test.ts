/**
 * Founder rulings, Phill McGurk, 21/12/2026:
 *
 * R4. Reports, PDFs and the AI's own prompts and instructions cite the water
 *     damage standard as AS-IICRC S500:2025, not S500:2021, through the one
 *     owner (lib/nir-standards-mapping.ts), never a hand-typed year.
 * R7. New Zealand uses the same citation as Australia: AS-IICRC S500:2025.
 *
 * The copyright guard still applies: cite the standard, never quote it.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import * as standards from "@/lib/nir-standards-mapping";

const AS = "AS-IICRC S500:2025";
const repoRoot = join(__dirname, "..", "..");

type Owner = {
  standardLabel?: (std: standards.StandardKey, section?: string) => string;
};
const owner = standards as unknown as Owner;

describe("R7 — New Zealand cites the same water standard as Australia", () => {
  it("applicableStandard gives NZ the Australian adoption for S500", () => {
    expect(standards.applicableStandard("S500", "NZ")).toBe(AS);
    expect(standards.applicableStandard("S500", "AU")).toBe(AS);
  });

  it("hasAsAdoption is true for S500 in NZ", () => {
    expect(standards.hasAsAdoption("S500", "NZ")).toBe(true);
  });

  it("an NZ report footer names AS-IICRC S500:2025 and no 2021 edition", () => {
    const nz = standards.reportStandardsFooterLine("NZ");
    expect(nz).toContain(AS);
    expect(nz).not.toMatch(/S500[-:]2021/);
  });
});

describe("R4 — reports, PDFs and AI prompts cite AS-IICRC S500:2025 through the owner", () => {
  it("standardCite gives the water standard as AS-IICRC S500:2025, with or without a section", () => {
    expect(standards.standardCite("S500")).toBe(AS);
    expect(standards.standardCite("S500", "10.4.1")).toBe(`${AS} §10.4.1`);
  });

  it("standardDesignation gives the same", () => {
    expect(standards.standardDesignation("S500")).toBe(AS);
  });

  it("other standards keep their own citations", () => {
    expect(standards.standardCite("S520")).toBe("S520:2024");
    expect(standards.standardCite("S700", "5")).toBe("S700:2025 §5");
  });

  it("standardLabel names each standard once, with no doubled IICRC prefix", () => {
    expect(typeof owner.standardLabel).toBe("function");
    expect(owner.standardLabel!("S500")).toBe(AS);
    expect(owner.standardLabel!("S500", "12")).toBe(`${AS} §12`);
    expect(owner.standardLabel!("S520")).toBe("IICRC S520:2024");
    expect(standards.customerStandardLabel("S500")).toBe(AS);
  });

  it("the AU footer names the water standard once, and never 2021", () => {
    const au = standards.reportStandardsFooterLine("AU", "QLD", "2026-12-21");
    expect(au.split(AS).length - 1).toBe(1);
    expect(au).not.toMatch(/S500[-:]2021/);
  });

  it("every S500 field-map clause reference is the AS-IICRC citation", () => {
    for (const [key, f] of Object.entries(standards.S500_FIELD_MAP)) {
      const ref = (f as { clauseRef?: string }).clauseRef;
      if (ref) expect(ref, key).toMatch(/^AS-IICRC S500:2025\b/);
    }
  });

  it("the registry still records which ANSI edition the adoption adopts (fact, not a citation)", () => {
    expect(standards.AS_IICRC_ADOPTIONS.S500.adopts).toBe("ANSI/IICRC S500:2021");
  });
});

describe("R4 — references stored before the ruling still resolve", () => {
  type Legacy = {
    normaliseWaterCitation?: (ref: string) => string;
    rewriteLegacyWaterCitations?: (text: string) => string;
  };
  const legacy = standards as unknown as Legacy;

  it.each([
    ["S500:2021 §10.4.1", `${AS} §10.4.1`],
    ["IICRC S500-2021 §7", `${AS} §7`],
    ["ANSI/IICRC S500:2021 §5", `${AS} §5`],
    [`  ${AS} §12  `, `${AS} §12`],
    ["S520:2024 §3", "S520:2024 §3"],
  ])("normaliseWaterCitation(%s)", (input, want) => {
    expect(legacy.normaliseWaterCitation?.(input)).toBe(want);
  });

  it("rewrites every legacy water citation in free text, and nothing else", () => {
    expect(
      legacy.rewriteLegacyWaterCitations?.(
        "Dried per IICRC S500:2021 §10.5; mould per S520:2024; again S500-2021.",
      ),
    ).toBe(`Dried per ${AS} §10.5; mould per S520:2024; again ${AS}.`);
    expect(legacy.rewriteLegacyWaterCitations?.(`Per ${AS} §7.`)).toBe(`Per ${AS} §7.`);
  });

  it("a stored clause reference gets the same description as the current one", async () => {
    const { describeClause } = await import("@/lib/reports/clause-descriptions");
    expect(describeClause("S500:2021 §10.4.1")).toBe(describeClause(`${AS} §10.4.1`));
    expect(describeClause("S500:2021 §10.4.1")).not.toBe("Standards reference");
  });
});

// ─── Guard: S500:2021 cannot come back in report, PDF or AI-prompt code ──────

/**
 * Scope: all shipped code under lib/, app/ (pages and API routes) and
 * components/ — report engines, PDF generators, AI prompts and instructions,
 * API strings and pages. Tests are excluded (they may name the old edition to
 * prove it is refused). Documentation and marketing drafts under docs/ are
 * not shipped and are not in scope.
 */
const ROOTS = ["lib", "app", "components"];
const SKIP_DIRS = new Set(["node_modules", ".next", "__tests__"]);
const EXT = /\.(tsx?|mjs|json)$/;

/**
 * Internal-only references allowed to name the 2021 ANSI edition, each with
 * its reason. Nothing a report, PDF, prompt or page prints.
 */
const ALLOWED: Record<string, string> = {
  "lib/nir-standards-mapping.ts":
    "the registry records the ANSI edition the Australian adoption adopts (AS_IICRC_ADOPTIONS.S500.adopts) and the history of the edition check",
};

/**
 * Files whose hand-typed S500:2021 literals are rewritten in the stacked PR on
 * top of this one (the repository's PR scope check stops one PR at 100 files).
 * That PR deletes this list; nothing may be added to it.
 */
const PENDING_SWEEP_IN_NEXT_PR = new Set<string>([
  "app/api/admin/seed-demo/route.ts",
  "app/api/ai/vision/route.ts",
  "app/api/inspections/[id]/classification/route.ts",
  "app/api/inspections/[id]/classify/route.ts",
  "app/api/inspections/[id]/dispute-pack/route.ts",
  "app/api/inspections/[id]/generate-scope/route.ts",
  "app/api/inspections/[id]/group-readings/route.ts",
  "app/api/inspections/[id]/photos/[photoId]/labels/route.ts",
  "app/api/inspections/[id]/route.ts",
  "app/api/inspections/[id]/submit/route.ts",
  "app/api/inspections/[id]/voice/checklist/route.ts",
  "app/api/interviews/[id]/validate/route.ts",
  "app/api/onboarding/status/route.ts",
  "app/api/reports/generate-inspection-report/route.ts",
  "app/compliance/page.tsx",
  "app/dashboard/inspections/[id]/photos/page.tsx",
  "components/DryingPlanTemplates.tsx",
  "components/EquipmentSizingGuidelines.tsx",
  "components/IICRCComplianceHelper.tsx",
  "components/forms/guided-interview/InterviewValidationPanel.tsx",
  "components/sketch/SketchMoistureLayer.tsx",
  "lib/ai/claim-type-prompts.ts",
  "lib/assessments/ai-prose.ts",
  "lib/assessments/domains/biohazard.ts",
  "lib/assessments/domains/storm.ts",
  "lib/assessments/domains/water.ts",
  "lib/assessments/types.ts",
  "lib/documents/authority-catalogue.ts",
  "lib/drying/material-mc-targets.ts",
  "lib/drying/target-curve.ts",
  "lib/equipment-calculator-storm.ts",
  "lib/equipment-calculator.ts",
  "lib/evidence/evidence-classes.ts",
  "lib/evidence/step-reachability.ts",
  "lib/export/scope-narrative.ts",
  "lib/iicrc-checklists.ts",
  "lib/live-teacher/tools/fill-scope-item.ts",
  "lib/nir-jurisdictional-matrix.ts",
  "lib/nir-scope-determination.ts",
  "lib/nir-tiered-completion.ts",
  "lib/portal/drying-timeline.ts",
  "lib/reports/moisture-map.ts",
  "lib/scope-biohazard.ts",
  "lib/scope-narrative-prompts.ts",
  "lib/scope-prelims.ts",
  "lib/scope-storm.ts",
  "lib/services/ai/validate-interview-response.ts",
  "lib/swms/auto-generator.ts",
]);

function walk(dir: string, acc: string[] = []): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return acc;
  }
  for (const e of entries) {
    if (SKIP_DIRS.has(e)) continue;
    const full = join(dir, e);
    if (statSync(full).isDirectory()) walk(full, acc);
    else if (EXT.test(e) && !/\.(test|spec)\./.test(e)) acc.push(full);
  }
  return acc;
}

const OLD = /\bS500[-:]2021\b/;
const AS_CITE = /\bAS[-\s]?IICRC\s+S500[-:](\d{4})\b/g;

describe("R4 guard — no S500:2021 in report, PDF, AI-prompt or page code", () => {
  const files = ROOTS.flatMap((r) => walk(join(repoRoot, r)));

  it("scans a real set of files (positive control)", () => {
    expect(files.length).toBeGreaterThan(500);
    expect(files.some((f) => f.endsWith("lib/ai/claim-type-prompts.ts"))).toBe(true);
    expect(files.some((f) => f.endsWith("lib/generate-iicrc-report-pdf.ts"))).toBe(true);
    expect(OLD.test("Per IICRC S500:2021 §10.4.1")).toBe(true);
    expect(OLD.test("ANSI/IICRC S500-2021")).toBe(true);
  });

  it("finds no S500:2021 outside the allowed internal files", () => {
    const offenders: string[] = [];
    for (const f of files) {
      const rel = relative(repoRoot, f);
      if (rel in ALLOWED || PENDING_SWEEP_IN_NEXT_PR.has(rel)) continue;
      readFileSync(f, "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (OLD.test(line)) offenders.push(`${rel}:${i + 1} ${line.trim().slice(0, 90)}`);
        });
    }
    expect(offenders, `${offenders.length} lines:\n${offenders.slice(0, 60).join("\n")}`).toEqual([]);
  });

  it("every AS-IICRC S500 year matches the owner", () => {
    const want = standards.AS_IICRC_ADOPTIONS.S500.year;
    const offenders: string[] = [];
    for (const f of files) {
      if (PENDING_SWEEP_IN_NEXT_PR.has(relative(repoRoot, f))) continue;
      for (const m of readFileSync(f, "utf8").matchAll(AS_CITE)) {
        if (Number(m[1]) !== want) offenders.push(`${relative(repoRoot, f)} ${m[0]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("no doubled prefix such as 'IICRC AS-IICRC' is printed", () => {
    const offenders: string[] = [];
    for (const f of files) {
      readFileSync(f, "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (/IICRC\s+AS-IICRC|IICRC \$\{standardCite\(/.test(line))
            offenders.push(`${relative(repoRoot, f)}:${i + 1}`);
        });
    }
    expect(offenders).toEqual([]);
  });
});
