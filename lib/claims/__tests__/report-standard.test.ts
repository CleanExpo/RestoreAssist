/**
 * RA-8899 spec §26.2 (Amendment 4): reportStandard() is the one owner of the
 * standard a report names. The matrix below runs every profile hazardType,
 * legacy spellings, null and "" against every Inspection.claimType stamp.
 *
 * Invariant: a report never names the standard of a claim-classified profile
 * (today Biohazard, S540) unless it resolves to that profile, and a report
 * that resolves to such a profile always names that profile's standard.
 * Everything else is today's reportAlignedStandard(), unchanged (RA-8282).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CLAIM_PROFILES,
  reportStandard,
  resolveClaimProfile,
} from "@/lib/claims/claim-profiles";
import { reportAlignedStandard } from "@/lib/nir-standards-mapping";

const STAMPS = [
  "WATER",
  "FIRE",
  "STORM",
  "MOULD",
  "CONTENTS",
  "ODOUR",
  "CARPET",
  "HVAC",
  "BIOHAZARD",
  "ASBESTOS",
  null,
] as const;

const HAZARDS = [
  ...CLAIM_PROFILES.map((p) => p.hazardType),
  "WATER",
  "Water Damage",
  "WATER_DAMAGE",
  "biohazard",
  null,
  "",
] as const;

const CLAIM_STANDARDS = new Set(
  CLAIM_PROFILES.filter((p) => p.pdfClassification === "claim").map(
    (p) => p.standard,
  ),
);

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("reportStandard matrix", () => {
  for (const hazardType of HAZARDS) {
    for (const claimType of STAMPS) {
      it(`hazardType ${String(hazardType)} with stamp ${String(claimType)}`, () => {
        const profile = resolveClaimProfile({ hazardType, claimType }).profile;
        const std = reportStandard({ hazardType, claimType });

        if (profile.pdfClassification === "claim") {
          expect(std).toBe(profile.standard);
          return;
        }
        // A non-claim-classified report never names a claim profile's standard.
        if (std !== null) expect(CLAIM_STANDARDS.has(std)).toBe(false);

        // Otherwise today's behaviour is kept exactly (RA-8282).
        const legacy = reportAlignedStandard(claimType, hazardType);
        if (legacy === null || !CLAIM_STANDARDS.has(legacy)) {
          expect(std).toBe(legacy);
        } else {
          expect(std).toBe(reportAlignedStandard(null, hazardType));
        }
      });
    }
  }

  it("names S500 for a water report with a BIOHAZARD stamp (Codex round 2)", () => {
    expect(reportStandard({ hazardType: "Water", claimType: "BIOHAZARD" })).toBe(
      "S500",
    );
    expect(reportStandard({ hazardType: null, claimType: "BIOHAZARD" })).toBe(
      "S500",
    );
  });

  it("keeps RA-8282: a FIRE stamp on water names S700, a MOULD-only stamp S520", () => {
    expect(reportStandard({ hazardType: "Water", claimType: "FIRE" })).toBe(
      "S700",
    );
    expect(reportStandard({ hazardType: null, claimType: "MOULD" })).toBe(
      "S520",
    );
    expect(reportStandard({ hazardType: null, claimType: "STORM" })).toBeNull();
  });

  it("a Biohazard report names S540 whatever the stamp", () => {
    for (const claimType of STAMPS) {
      expect(reportStandard({ hazardType: "Biohazard", claimType })).toBe(
        "S540",
      );
    }
  });
});
