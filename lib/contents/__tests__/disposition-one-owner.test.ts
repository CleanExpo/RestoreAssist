/**
 * RA-8501 — disposition wording has one owner (lib/contents/disposition.ts).
 *
 * A Codex discovery sweep found a second label map (PACK_OUT_DECISION_LABELS)
 * still driving the contents form, so the workbook said "Restorable - clean on
 * site" while the form said "Clean on-site". This guard fails if a second map
 * of disposition words comes back or the form stops reading the owner.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import * as schema from "@/lib/contents/pack-out-item-schema";
import {
  DISPOSITION_OPTIONS,
  dispositionLabel,
} from "@/lib/contents/disposition";

const repoRoot = resolve(__dirname, "..", "..", "..");

describe("disposition wording has one owner (RA-8501)", () => {
  it("the schema module exports no second label map", () => {
    expect(Object.keys(schema)).not.toContain("PACK_OUT_DECISION_LABELS");
  });

  it("the contents form reads its words from the owner", () => {
    const panel = readFileSync(
      resolve(repoRoot, "components/inspection/NIRClaimAssessmentPanel.tsx"),
      "utf8",
    );
    expect(panel).not.toContain("PACK_OUT_DECISION_LABELS");
    expect(panel).toContain("@/lib/contents/disposition");
  });

  it("options and labels agree", () => {
    for (const option of DISPOSITION_OPTIONS) {
      expect(dispositionLabel(option.value)).toBe(option.label);
    }
  });
});
