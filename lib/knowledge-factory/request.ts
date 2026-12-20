/**
 * Validation for the evaluate endpoint. Facts are restricted to the catalogue
 * keys and to string / number / boolean values, so a caller cannot smuggle
 * objects or arbitrary keys into the engine.
 */
import { z } from "zod";
import { FACTS } from "./facts";

const FactValue = z.union([z.string().max(64), z.number().finite(), z.boolean()]);

export const EvaluateRequestSchema = z
  .object({
    jurisdiction: z.enum(["AU", "NZ"]),
    facts: z.record(z.string(), FactValue),
  })
  .superRefine((v, ctx) => {
    for (const k of Object.keys(v.facts)) {
      if (!FACTS[k]) ctx.addIssue({ code: "custom", path: ["facts", k], message: `Unknown fact: ${k}` });
    }
  });

export type EvaluateRequest = z.infer<typeof EvaluateRequestSchema>;
