/**
 * Validation for the evaluate endpoint. Facts are restricted to the catalogue's
 * own keys, and each value to its fact's type and options: the engine reads a
 * mistyped answer as "known", so it would drop a clearance step without asking.
 */
import { z } from "zod";
import { FACTS } from "./facts";
import type { FactSpec, FactValue as Fact } from "./types";

const FactValue = z.union([z.string().max(64), z.number().finite(), z.boolean()]);

function allowed(spec: FactSpec): string {
  return spec.type === "enum" ? `one of ${(spec.options ?? []).join(", ")}` : `a ${spec.type}`;
}

function isAllowed(spec: FactSpec, value: Fact): boolean {
  if (spec.type !== "enum") return typeof value === spec.type;
  return typeof value === "string" && (spec.options ?? []).includes(value);
}

export const EvaluateRequestSchema = z
  .object({
    jurisdiction: z.enum(["AU", "NZ"]),
    facts: z.record(z.string(), FactValue),
  })
  .superRefine((v, ctx) => {
    for (const [k, value] of Object.entries(v.facts)) {
      const spec = Object.hasOwn(FACTS, k) ? FACTS[k] : undefined;
      if (!spec) {
        ctx.addIssue({ code: "custom", path: ["facts", k], message: `Unknown fact: ${k}` });
      } else if (!isAllowed(spec, value)) {
        ctx.addIssue({ code: "custom", path: ["facts", k], message: `Must be ${allowed(spec)}` });
      }
    }
  });

export type EvaluateRequest = z.infer<typeof EvaluateRequestSchema>;
