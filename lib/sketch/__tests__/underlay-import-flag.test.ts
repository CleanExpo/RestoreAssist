import { describe, it, expect } from "vitest";
import * as flag from "../underlay-import-flag";
import {
  isUnderlayUrlImportEnabled,
  parseUnderlayUrlImportEnv,
  UNDERLAY_URL_SAVE_BUILT,
} from "../underlay-import-flag";

// RA-6848 [C2] / RA-6850 [C4]: the URL import path is legally gated and must be
// OFF unless an explicit truthy value opens it. Fail-closed is the whole point.
describe("parseUnderlayUrlImportEnv", () => {
  it("is OFF when the env var is unset", () => {
    expect(parseUnderlayUrlImportEnv(undefined)).toBe(false);
  });

  it("is OFF for empty / falsy strings", () => {
    expect(parseUnderlayUrlImportEnv("")).toBe(false);
    expect(parseUnderlayUrlImportEnv("false")).toBe(false);
    expect(parseUnderlayUrlImportEnv("0")).toBe(false);
    expect(parseUnderlayUrlImportEnv("off")).toBe(false);
  });

  // Positive controls: a parser that always answers false fails here.
  it("is ON only for explicit truthy values", () => {
    expect(parseUnderlayUrlImportEnv("1")).toBe(true);
    expect(parseUnderlayUrlImportEnv("true")).toBe(true);
    expect(parseUnderlayUrlImportEnv("on")).toBe(true);
    expect(parseUnderlayUrlImportEnv("TRUE")).toBe(true);
    expect(parseUnderlayUrlImportEnv(" on ")).toBe(true);
    expect(parseUnderlayUrlImportEnv(" ON ")).toBe(true);
  });

  it("does not treat arbitrary text as truthy", () => {
    expect(parseUnderlayUrlImportEnv("yes")).toBe(false);
    expect(parseUnderlayUrlImportEnv("enabled")).toBe(false);
  });
});

// RA-8845: the save route refuses every fetched listing plan, so the import
// must not read as on, whatever the env says, until that save path exists.
describe("isUnderlayUrlImportEnabled (RA-8845)", () => {
  it("is OFF with the env switch on while no fetched-plan save path exists", () => {
    expect(UNDERLAY_URL_SAVE_BUILT).toBe(false);
    for (const raw of ["1", "true", "on", " ON "]) {
      expect(isUnderlayUrlImportEnabled(raw)).toBe(false);
    }
  });

  it("is exactly 'save path built AND env switch on'", () => {
    for (const raw of [undefined, "", "0", "1", "true", "on", "yes"]) {
      expect(isUnderlayUrlImportEnabled(raw)).toBe(
        UNDERLAY_URL_SAVE_BUILT && parseUnderlayUrlImportEnv(raw),
      );
    }
  });

  it("takes no second argument that could bypass the save-path owner", () => {
    expect(flag.isUnderlayUrlImportEnabled.length).toBeLessThanOrEqual(1);
  });
});
