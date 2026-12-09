import { describe, expect, it } from "vitest";
import { CONVERTED_RENDERERS, KIT_DOC_TYPES, usesKit } from "../rollout";

describe("RA-9029 kit rollout switch", () => {
  it("ships empty in phase 0, so no customer document changes", () => {
    expect(CONVERTED_RENDERERS.size).toBe(0);
    for (const docType of KIT_DOC_TYPES) expect(usesKit(docType)).toBe(false);
  });

  it("only lists known document types", () => {
    for (const docType of CONVERTED_RENDERERS) expect(KIT_DOC_TYPES).toContain(docType);
  });
});
