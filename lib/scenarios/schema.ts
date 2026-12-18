import { z } from "zod";

/**
 * A user-journey scenario derived from a persona walkthrough finding.
 * See docs/improvement-loop.md.
 *
 * status:
 *  - capability: known gap, expected to fail today; fixing it is the goal.
 *  - regression: fixed behaviour that must keep passing.
 */
export const PERSONAS = [
  "owner",
  "office",
  "technician",
  "homeowner",
  "assessor",
] as const;

export const CLAIM_TYPES = [
  "water",
  "fire",
  "mould",
  "storm",
  "contents",
  "biohazard",
] as const;

export const scenarioStepSchema = z.object({
  action: z.string().min(1),
  expected: z.string().min(1),
});

export const scenarioSchema = z.object({
  id: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "kebab-case id"),
  title: z.string().min(1),
  persona: z.enum(PERSONAS),
  claimType: z.enum(CLAIM_TYPES),
  country: z.enum(["AU", "NZ"]),
  region: z.string().min(1),
  steps: z.array(scenarioStepSchema).min(1),
  sourceFinding: z.object({
    file: z.string().regex(/^walkthrough-[a-z-]+\.md$/),
    finding: z.number().int().positive(),
  }),
  status: z.enum(["capability", "regression"]),
});

export type Scenario = z.infer<typeof scenarioSchema>;
