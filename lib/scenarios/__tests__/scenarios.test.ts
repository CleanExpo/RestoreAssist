import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PERSONAS, scenarioSchema } from "../schema";

const dir = join(process.cwd(), "data", "content", "scenarios");
const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
const scenarios = files.map((f) => ({
  file: f,
  data: JSON.parse(readFileSync(join(dir, f), "utf-8")),
}));

describe("scenario library", () => {
  it("has between 15 and 20 scenarios", () => {
    expect(files.length).toBeGreaterThanOrEqual(15);
    expect(files.length).toBeLessThanOrEqual(20);
  });

  it.each(scenarios)("$file matches the schema and its filename", ({ file, data }) => {
    const parsed = scenarioSchema.parse(data);
    expect(`${parsed.id}.json`).toBe(file);
  });

  it("has unique ids", () => {
    const ids = scenarios.map((s) => s.data.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("covers every persona, NZ, and non-water jobs", () => {
    const all = scenarios.map((s) => scenarioSchema.parse(s.data));
    for (const p of PERSONAS) expect(all.some((s) => s.persona === p)).toBe(true);
    expect(all.some((s) => s.country === "NZ")).toBe(true);
    expect(all.some((s) => s.claimType !== "water")).toBe(true);
  });
});
