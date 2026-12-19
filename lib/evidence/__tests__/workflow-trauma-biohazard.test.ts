/**
 * RA-9008: the trauma and biohazard job type and its advisory S540 checks.
 *
 * The checks are advisory: they sit outside steps[] and never reach the
 * submission gate. The step list is pinned here so a change to it is a
 * deliberate edit, not a side effect.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/prisma", () => ({
  prisma: {
    evidenceItem: { findMany: vi.fn() },
  },
}));

import { prisma } from "@/lib/prisma";
import { validateSubmission } from "../submission-gate";
import { normalizeClaimType } from "../claim-type";
import {
  getRequiredConfirmations,
  getStepGuidance,
} from "../adaptive-guidance";
import {
  JOB_TYPES,
  JOB_TYPE_LABELS,
  buildStepStandardsGuide,
  getMandatoryEvidenceCount,
  getStageChecks,
  getWorkflowTemplate,
  stageCheckStepKeys,
} from "../workflow-definitions";

const p = prisma as unknown as {
  evidenceItem: { findMany: ReturnType<typeof vi.fn> };
};

beforeEach(() => {
  vi.clearAllMocks();
  p.evidenceItem.findMany.mockResolvedValue([]);
});

/**
 * Every S540 clause the brain-1 clause map names
 * (Wiki/knowledge/remediation-restoration/standards/
 * iicrc-s540-trauma-and-crime-scene-clause-map.md). A check may cite only
 * one of these; a clause the map does not name would be a guess.
 */
const S540_MAP_CLAUSES = new Set([
  "A.1",
  "2.3.2",
  "2.12",
  "2.13",
  "3.2",
  "5.2.1",
  "5.3.2",
  "5.4",
  "5.6",
  "7.3",
  "7.4",
  "8.1",
  "8.3",
  "8.9",
  "8.10",
  "8.10.1",
  "8.10.2",
  "8.10.3",
  "8.11",
  "8.11.1",
  "8.11.3",
  "8.11.4",
  "8.11.5",
  "8.12",
  "11.3.2",
]);

const trauma = getWorkflowTemplate("TRAUMA_BIOHAZARD");

describe("RA-9008: the trauma and biohazard job type", () => {
  it("is offered with its own label", () => {
    expect(JOB_TYPES).toContain("TRAUMA_BIOHAZARD");
    expect(JOB_TYPE_LABELS.TRAUMA_BIOHAZARD).toBe("Trauma & Biohazard");
  });

  it("keeps the biohazard claim type unmapped, so no existing job changes", () => {
    // submit, validate, completeness and field-evidence-audit all rely on
    // this staying null; mapping it would switch on their evidence gate.
    expect(normalizeClaimType("BIOHAZARD")).toBeNull();
    expect(normalizeClaimType("TRAUMA_BIOHAZARD")).toBe("TRAUMA_BIOHAZARD");
  });

  it("has a fixed step list with no water steps", () => {
    expect(
      trauma.steps.map((s) => [
        s.stepKey,
        s.isMandatory,
        s.minimumEvidenceCount,
        s.requiredEvidenceClasses.join("+"),
      ]),
    ).toEqual([
      ["site_arrival", true, 1, "PHOTO_DAMAGE"],
      ["client_authority", true, 1, "AUTHORITY_FORM"],
      ["hazmat_assessment", true, 2, "PHOTO_DAMAGE+TECHNICIAN_NOTE"],
      ["contamination_assessment", true, 2, "PHOTO_DAMAGE+TECHNICIAN_NOTE"],
      ["initial_damage_documentation", true, 3, "PHOTO_DAMAGE"],
      ["floor_plan_sketch", true, 1, "FLOOR_PLAN"],
      ["scope_of_works", true, 1, "SCOPE_DOCUMENT"],
      [
        "completion_verification",
        true,
        3,
        "PHOTO_COMPLETION+TECHNICIAN_NOTE+AUTHORITY_FORM",
      ],
    ]);
    expect(getMandatoryEvidenceCount("TRAUMA_BIOHAZARD")).toBe(14);
    for (const step of trauma.steps) {
      expect(step.requiredEvidenceClasses).not.toContain("MOISTURE_READING");
      expect(step.waterOnly ?? false).toBe(false);
      for (const ref of step.standardRefs ?? []) {
        expect(ref.std, step.stepKey).toBe("S540");
      }
    }
  });

  it("a new trauma job with no evidence is refused on the same terms as any type", async () => {
    const result = await validateSubmission("insp-1", "TRAUMA_BIOHAZARD");
    expect(result.passed).toBe(false);
    expect(result.totalRequired).toBeGreaterThan(0);
    expect(result.gaps.length).toBeGreaterThan(0);
  });
});

describe("RA-9008: apprentice guidance on trauma steps", () => {
  const WATER = /water|Category [123]|Cat [123]|moisture|drying|S500/i;

  it("no trauma step shows or gates on water guidance", () => {
    for (const step of trauma.steps) {
      const g = getStepGuidance(step.stepKey, "TRAUMA_BIOHAZARD");
      const text = [
        ...g.subSteps.flatMap((s) => [s.label, s.detail ?? ""]),
        ...g.confirmingQuestions.map((q) => q.question),
        ...g.tips,
        ...g.commonMistakes,
        ...g.experiencedAlerts,
      ].join("\n");
      expect(text, step.stepKey).not.toMatch(WATER);
      for (const q of getRequiredConfirmations(step.stepKey, "TRAUMA_BIOHAZARD")) {
        expect(q.question, step.stepKey).not.toMatch(WATER);
      }
    }
  });

  it("asks for the scene release before the first step can be completed", () => {
    const qs = getRequiredConfirmations("site_arrival", "TRAUMA_BIOHAZARD");
    expect(qs.map((q) => q.question).join(" ")).toMatch(/released the scene/);
  });

  it("other job types keep the guidance they had", () => {
    expect(getStepGuidance("contamination_assessment", "SEWAGE")).toBe(
      getStepGuidance("contamination_assessment", null),
    );
    expect(
      getRequiredConfirmations("contamination_assessment", "WATER_DAMAGE").map(
        (q) => q.id,
      ),
    ).toEqual(["ct_q1", "ct_q2"]);
  });
});

describe("RA-9008: advisory S540 stage checks", () => {
  const stepKeys = new Set(trauma.steps.map((s) => s.stepKey));

  it("every check sits on a step the template has and cites a mapped S540 clause", () => {
    for (const step of trauma.steps) {
      for (const c of getStageChecks("TRAUMA_BIOHAZARD", step.stepKey)) {
        expect(c.ref.std).toBe("S540");
        expect(S540_MAP_CLAUSES.has(c.ref.section), c.checkKey).toBe(true);
        expect(c.title.length).toBeGreaterThan(0);
        expect(c.detail.length).toBeGreaterThan(0);
      }
    }
    expect(stageCheckStepKeys("TRAUMA_BIOHAZARD").length).toBeGreaterThan(0);
  });

  it("no job type has a check on a stepKey its template lacks (it would never show)", () => {
    for (const jobType of JOB_TYPES) {
      const keys = new Set(getWorkflowTemplate(jobType).steps.map((s) => s.stepKey));
      for (const key of stageCheckStepKeys(jobType)) {
        expect(keys.has(key), `${jobType}.${key}`).toBe(true);
      }
    }
  });

  it("carries no water content: no S500, moisture or water category", () => {
    for (const step of trauma.steps) {
      for (const ref of step.standardRefs ?? []) {
        expect(ref.std, step.stepKey).toBe("S540");
      }
      for (const c of getStageChecks("TRAUMA_BIOHAZARD", step.stepKey)) {
        expect(c.ref.std, c.checkKey).toBe("S540");
      }
      expect(step.requiredEvidenceClasses).not.toContain("MOISTURE_READING");
      expect(step.stepDescription, step.stepKey).not.toMatch(
        /S500|moisture|Category [123]|drying/i,
      );
    }
  });

  it("covers the stages the card and the clause map ask for", () => {
    const keys = trauma.steps.flatMap((s) =>
      getStageChecks("TRAUMA_BIOHAZARD", s.stepKey).map((c) => c.checkKey),
    );
    for (const key of [
      "scene_released",
      "dignity_and_privacy",
      "fluids_treated_infectious",
      "penetration_by_material",
      "clean_then_disinfect",
      "exposure_incident_procedure",
      "result_evaluated",
    ]) {
      expect(keys).toContain(key);
    }
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("the contact-time check points at the product label, not a number", () => {
    const check = getStageChecks("TRAUMA_BIOHAZARD", "scope_of_works").find(
      (c) => c.checkKey === "clean_then_disinfect",
    );
    expect(check?.detail).toMatch(/product label/);
    expect(check?.detail).not.toMatch(/\d+\s*(min|minute|second)/i);
  });

  it("names the ANSI S540 edition for AU and NZ (no Australian adoption), none when unknown", () => {
    for (const country of ["AU", "NZ"] as const) {
      const guide = buildStepStandardsGuide("TRAUMA_BIOHAZARD", country);
      expect(guide?.completion_verification.citations).toEqual([
        "ANSI/IICRC S540-2023 §8.12",
      ]);
    }
    const unknown = buildStepStandardsGuide("TRAUMA_BIOHAZARD", null);
    expect(unknown?.site_arrival.checks[0].citation).toBe("IICRC S540 §A.1");
  });
});
