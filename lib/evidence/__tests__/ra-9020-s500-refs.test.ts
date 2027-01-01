/**
 * RA-9020: every S500 clause the capture page shows comes from the workflow
 * step's `standardRefs`. Two older hand-typed tables showed different numbers
 * for the same step.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const db = vi.hoisted(() => ({
  evidenceFindMany: vi.fn(),
  workflowFindFirst: vi.fn(),
  inspectionFindUnique: vi.fn(),
  empty: vi.fn(async () => []),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    evidenceItem: { findMany: db.evidenceFindMany },
    inspectionWorkflow: { findFirst: db.workflowFindFirst },
    inspection: { findUnique: db.inspectionFindUnique },
    moistureReading: { findMany: db.empty },
    psychrometricReading: { findMany: db.empty },
    affectedArea: { findMany: db.empty },
  },
}));
vi.mock("next-auth", () => ({
  getServerSession: vi.fn(async () => ({ user: { id: "user_1" } })),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  assertInspectionReadable: vi.fn(async () => ({ ok: true })),
}));

import { GET } from "@/app/api/inspections/[id]/workflow/validate/route";
import { getStepGuidance } from "../adaptive-guidance";
import {
  auditInspectionById,
  buildFieldEvidenceChecklist,
} from "../field-evidence-audit";
import { validateSubmission } from "../submission-gate";
import { validateWorkflowEvidence } from "../submission-validator";
import { JOB_TYPES, WORKFLOW_TEMPLATES } from "../workflow-definitions";

const stepRow = (stepKey: string) => ({
  id: stepKey,
  stepKey,
  stepTitle: stepKey,
  status: "NOT_STARTED",
  isMandatory: true,
  riskTier: 1,
  minimumEvidenceCount: 1,
  requiredEvidenceClasses: "[]",
});

const refsByStep = (jurisdiction?: "AU" | "NZ" | null) => {
  const result = validateWorkflowEvidence(
    {
      id: "wf",
      jobType: "WATER_DAMAGE",
      experienceLevel: "APPRENTICE",
      steps: ["moisture_survey", "environmental_readings", "site_arrival"].map(
        (key) => ({ ...stepRow(key), evidenceCount: 0 }),
      ),
    },
    jurisdiction,
  );
  return Object.fromEntries(
    result.blockingGaps.map((g) => [g.stepKey, g.s500Ref]),
  );
};

describe("submission check panel references", () => {
  it("cites the step's own refs in the job country's edition", () => {
    expect(refsByStep("AU")).toEqual({
      moisture_survey:
        "AS-IICRC S500:2025 §10.6.3; AS-IICRC S500:2025 §10.6.8",
      environmental_readings: "AS-IICRC S500:2025 §9.2.3",
      site_arrival: undefined,
    });
    // Founder ruling R7: NZ cites the same water standard as AU.
    expect(refsByStep("NZ").environmental_readings).toBe(
      "AS-IICRC S500:2025 §9.2.3",
    );
    expect(refsByStep(null).environmental_readings).toBe("IICRC S500 §9.2.3");
    expect(refsByStep().environmental_readings).toBe("IICRC S500 §9.2.3");
  });

  it.each([
    ["AU", "AS-IICRC S500:2025 §9.2.3"],
    ["NZ", "AS-IICRC S500:2025 §9.2.3"], // founder ruling R7
    [null, "IICRC S500 §9.2.3"],
  ])("route names the edition for property country %s", async (country, ref) => {
    db.workflowFindFirst.mockResolvedValue({
      id: "wf",
      jobType: "WATER_DAMAGE",
      experienceLevel: "APPRENTICE",
      inspection: { propertyCountry: country },
      steps: [
        { ...stepRow("environmental_readings"), _count: { evidenceItems: 0 } },
      ],
    });
    const res = await GET(new NextRequest("http://localhost/x"), {
      params: Promise.resolve({ id: "insp_1" }),
    });
    const body = await res.json();
    expect(body.validation.blockingGaps[0].s500Ref).toBe(ref);
    expect(db.workflowFindFirst.mock.calls.at(-1)?.[0].include.inspection).toEqual(
      { select: { propertyCountry: true } },
    );
  });
});

describe("field evidence checklist references", () => {
  const checklist = (jurisdiction: "AU" | "NZ" | null) => {
    const { categories } = buildFieldEvidenceChecklist(
      { id: "i", claimType: "WATER_DAMAGE", jurisdiction },
      [],
      [],
      [],
      [],
    );
    return [...categories.required, ...categories.recommended];
  };

  it("cites each item's own step, or nothing", () => {
    const items = checklist("AU");
    const steps = WORKFLOW_TEMPLATES.WATER_DAMAGE.steps;
    expect(items.length).toBeGreaterThan(0);
    for (const item of items) {
      const step = steps.find((s) => s.stepKey === item.stepKey);
      const expected = (step?.standardRefs ?? [])
        .map((r) => `AS-IICRC S500:2025 §${r.section}`)
        .join("; ");
      expect(item.s500Ref).toBe(expected || null);
    }
    expect(items.some((i) => i.s500Ref !== null)).toBe(true);
  });

  it("follows NZ and an unrecorded country", () => {
    const moisture = (j: "NZ" | null) =>
      checklist(j).find((i) => i.stepKey === "moisture_survey")?.s500Ref;
    // Founder ruling R7: NZ cites the same water standard as AU.
    expect(moisture("NZ")).toBe(
      "AS-IICRC S500:2025 §10.6.3; AS-IICRC S500:2025 §10.6.8",
    );
    expect(moisture(null)).toBe("IICRC S500 §10.6.3; IICRC S500 §10.6.8");
  });

  it("takes the edition from the inspection's property country", async () => {
    db.evidenceFindMany.mockResolvedValue([]);
    db.inspectionFindUnique.mockResolvedValue({
      id: "i",
      claimType: "WATER_DAMAGE",
      propertyCountry: "NZ",
      inspectionWorkflow: null,
    });
    const { categories } = await auditInspectionById("i");
    expect(
      categories.required.find((i) => i.stepKey === "moisture_survey")?.s500Ref,
    ).toContain("AS-IICRC S500:2025"); // founder ruling R7
    expect(
      db.inspectionFindUnique.mock.calls.at(-1)?.[0].select.propertyCountry,
    ).toBe(true);
  });
});

describe("submission gate", () => {
  beforeEach(() => {
    db.evidenceFindMany.mockResolvedValue([]);
  });

  it("guidance is the step's refs with no edition, else the evidence name", async () => {
    const { gaps } = await validateSubmission("i", "WATER_DAMAGE");
    const guidance = Object.fromEntries(
      gaps.map((g) => [g.evidenceClass, g.guidance]),
    );
    expect(guidance.MOISTURE_READING).toBe(
      "IICRC S500 §10.6.3; IICRC S500 §10.6.8",
    );
    expect(guidance.PHOTO_DAMAGE).toMatch(/^Required evidence: /);
  });

  it("requires exactly the mandatory steps' classes, as before", async () => {
    for (const jobType of JOB_TYPES) {
      const { gaps } = await validateSubmission("i", jobType);
      const required = new Set(
        WORKFLOW_TEMPLATES[jobType].steps
          .filter((s) => s.isMandatory)
          .flatMap((s) => s.requiredEvidenceClasses),
      );
      expect(gaps.map((g) => g.evidenceClass).sort()).toEqual(
        [...required].sort(),
      );
    }
  });
});

describe("on-screen tips", () => {
  it("cite no clause and claim no requirement of S500", () => {
    const keys = JOB_TYPES.flatMap((t) =>
      WORKFLOW_TEMPLATES[t].steps.map((s) => s.stepKey),
    ).concat("damage_documentation", "moisture_mapping", "monitoring_review");
    for (const key of new Set(keys)) {
      expect(JSON.stringify(getStepGuidance(key)), key).not.toMatch(/S500|§/);
    }
  });
});
