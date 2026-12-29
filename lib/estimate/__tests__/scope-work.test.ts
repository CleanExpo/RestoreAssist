import { describe, expect, it } from "vitest";
import { scopeWork } from "../scope-work";

const saved = (over: Record<string, unknown> = {}) => {
  const { labour, equipment, treatment, ...rest } = {
    labour: {
      roles: [
        { role: "Lead Tech", rate: 75, hours: 12, afterHours: true },
        { role: "Admin", rate: 70, hours: 0, afterHours: false },
      ],
      modifiers: { weekend: true, ppe: false, teamSize: "pair" },
    },
    equipment: { equipment: [{ type: "Air Mover", quantity: 6, duration: 1 }] },
    treatment: { chemicals: [{ type: "Odor Control", area: 42.5 }] },
    ...over,
  } as Record<string, unknown>;
  const json = (v: unknown) => (typeof v === "string" || v === null ? v : JSON.stringify(v));
  return {
    scopeType: "WATER",
    totalDuration: 3,
    labourParameters: json(labour) as string | null,
    equipmentParameters: json(equipment) as string | null,
    chemicalApplication: json(treatment) as string | null,
    ...rest,
  };
};

describe("the work a client is shown", () => {
  it("says what will be done, and never what it costs", () => {
    const shown = scopeWork(saved());
    expect(shown).toEqual({
      complete: true,
      lines: [
        "Type of damage: Water damage",
        "Lead technician: 12 hours, after hours",
        "Some of this work is done on a weekend",
        "Air Mover: 6 for 1 day",
        "Odour control: 42.5 m²",
        "Expected time: 3 days",
      ],
    });
    expect(shown.lines.join(" ")).not.toMatch(/75|70|\$/);
  });

  it.each([
    ["nothing is in it", { labour: null, equipment: null, treatment: null }],
    ["it can't be read", { labour: "{broken" }],
    ["a list isn't a list", { equipment: { equipment: "six" } }],
    ["equipment has no days", { equipment: { equipment: [{ type: "AFD", quantity: 2, duration: 0 }] } }],
    ["work has no name", { treatment: { chemicals: [{ area: 10 }] } }],
    ["an amount isn't a number", { treatment: { chemicals: [{ type: "X", area: "lots" }] } }],
  ])("isn't ready to show when %s", (_why, over) => {
    expect(scopeWork(saved(over)).complete).toBe(false);
  });
});
