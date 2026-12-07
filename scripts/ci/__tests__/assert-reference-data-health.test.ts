import { describe, expect, it } from "vitest";
// @ts-expect-error -- plain .mjs helper, no type declarations by design
import { assertReferenceDataHealthPayload } from "../assert-reference-data-health.mjs";

const healthy = {
  status: "ok",
  counts: { activeAuthorityFormTemplates: 10 },
  missing: [],
};

describe("assertReferenceDataHealthPayload (RA-8959)", () => {
  it("passes a 200 ok answer with active templates", () => {
    expect(assertReferenceDataHealthPayload(healthy, 200)).toBe(true);
  });

  it("fails, naming the cause, when production has zero active templates", () => {
    expect(() =>
      assertReferenceDataHealthPayload(
        {
          status: "missing",
          counts: { activeAuthorityFormTemplates: 0 },
          missing: ["activeAuthorityFormTemplates"],
        },
        503,
      ),
    ).toThrow(/zero active authority form templates/);
  });

  it("fails on zero even if a broken endpoint calls it ok", () => {
    expect(() =>
      assertReferenceDataHealthPayload(
        { status: "ok", counts: { activeAuthorityFormTemplates: 0 } },
        200,
      ),
    ).toThrow(/zero active authority form templates/);
  });

  it.each([
    ["a failed read", { status: "unknown", error: "x" }, 503],
    ["a non-200 status", healthy, 500],
    ["a missing count", { status: "ok", counts: {} }, 200],
    ["a string count", { status: "ok", counts: { activeAuthorityFormTemplates: "10" } }, 200],
    ["a fractional count", { status: "ok", counts: { activeAuthorityFormTemplates: 1.5 } }, 200],
    ["a negative count", { status: "ok", counts: { activeAuthorityFormTemplates: -1 } }, 200],
    ["no counts at all", { status: "ok" }, 200],
    ["a non-object body", "ok", 200],
    ["a null body", null, 200],
  ])("fails on %s", (_label, payload, status) => {
    expect(() => assertReferenceDataHealthPayload(payload, status)).toThrow();
  });
});
