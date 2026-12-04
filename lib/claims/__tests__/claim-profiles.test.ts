/**
 * RA-8899 PR1 — claim profile registry, resolver and report number prefix.
 * Spec: .claude/done/spm/2026-12-04-forensic-job-type/spec.md §23.1, §23.2,
 * §24.1 and §24.6 (criterion 1 rows).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CLAIM_PROFILES,
  claimProfileById,
  generateReportNumber,
  reportNumberPrefix,
  resolveClaimProfile,
} from "@/lib/claims/claim-profiles";
import { CLAIM_TYPE_PICKER_OPTIONS } from "@/lib/nir-standards-mapping";

/** Every value of the Prisma ClaimType enum (prisma/schema.prisma). */
const PRISMA_CLAIM_TYPES = [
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
] as const;

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  warn.mockRestore();
});

function loggedEvents(): string[] {
  return warn.mock.calls.map((call) => {
    try {
      return (JSON.parse(String(call[0])) as { event?: string }).event ?? "";
    } catch {
      return "";
    }
  });
}

describe("registry", () => {
  it("has one profile per IICRC claim type, each labelled from the picker", () => {
    const ids = CLAIM_PROFILES.map((p) => p.id).sort();
    expect(ids).toEqual(["BIOHAZARD", "FIRE", "MOULD", "WATER"]);
    for (const profile of CLAIM_PROFILES) {
      const option = CLAIM_TYPE_PICKER_OPTIONS.find(
        (o) => o.value === profile.id,
      );
      expect(option, profile.id).toBeDefined();
      expect(profile.label).toBe(option!.label);
      expect(option!.label.startsWith(profile.shortLabel)).toBe(true);
    }
  });

  it("offers only the complete profiles (Water and Biohazard) in phase 1", () => {
    const offered = CLAIM_PROFILES.filter((p) => p.offeredInNewReport)
      .map((p) => p.id)
      .sort();
    expect(offered).toEqual(["BIOHAZARD", "WATER"]);
  });

  it("gives Biohazard its own prefix, standard and no water writers", () => {
    const bio = claimProfileById("BIOHAZARD");
    expect(bio.hazardType).toBe("Biohazard");
    expect(bio.reportPrefix).toBe("BH");
    expect(bio.standard).toBe("S540");
    expect(bio.aiWriters).toBe("unavailable");
    expect(bio.waterSteps).toBe(false);
    expect(bio.interviewJobType).toBeNull();
    expect(bio.shortLabel).toBe("Trauma / Biohazard");
  });

  it("keeps Water exactly as today", () => {
    const water = claimProfileById("WATER");
    expect(water.hazardType).toBe("Water");
    expect(water.reportPrefix).toBe("WD");
    expect(water.aiWriters).toBe("water");
    expect(water.waterSteps).toBe(true);
    expect(water.pdfSubtitle).toBe("Water Damage — Restorative Drying");
    expect(water.pdfClassification).toBe("water");
  });

  it("leaves Mould and Fire on today's water writers (RA-8284, RA-8276)", () => {
    expect(claimProfileById("MOULD").aiWriters).toBe("water");
    expect(claimProfileById("FIRE").aiWriters).toBe("water");
  });

  it("every profile's stored hazardType resolves back to that profile", () => {
    for (const profile of CLAIM_PROFILES) {
      expect(
        resolveClaimProfile({ hazardType: profile.hazardType }).profile.id,
      ).toBe(profile.id);
    }
    expect(loggedEvents()).toEqual([]);
  });
});

describe("resolveClaimProfile — hazardType first (spec §24.1)", () => {
  it.each(["Biohazard", "BIOHAZARD", "biohazard"])(
    "%s never resolves to Water",
    (hazardType) => {
      expect(resolveClaimProfile({ hazardType }).profile.id).toBe("BIOHAZARD");
    },
  );

  it.each([...PRISMA_CLAIM_TYPES, null])(
    "hazardType wins over Inspection.claimType %s",
    (claimType) => {
      expect(
        resolveClaimProfile({ hazardType: "Biohazard", claimType }).profile.id,
      ).toBe("BIOHAZARD");
      expect(
        resolveClaimProfile({ hazardType: "WATER", claimType }).profile.id,
      ).toBe("WATER");
    },
  );

  it("logs claim_profile_conflict when a profiled stamp disagrees", () => {
    const result = resolveClaimProfile({
      hazardType: "Biohazard",
      claimType: "WATER",
    });
    expect(result.profile.id).toBe("BIOHAZARD");
    expect(result.source).toBe("hazardType");
    expect(loggedEvents()).toContain("claim_profile_conflict");
  });

  it("does not log a conflict for a non-profile stamp", () => {
    resolveClaimProfile({ hazardType: "Biohazard", claimType: "CONTENTS" });
    expect(loggedEvents()).toEqual([]);
  });

  // Amendment 3 (Codex review round 1): an Inspection.claimType stamp never
  // decides the claim type. An assessment save stamps it (biohazard-assessment
  // route), so a legacy water job with no hazardType must stay Water.
  it.each(["BIOHAZARD", "MOULD", "FIRE", "CONTENTS"])(
    "a %s stamp with an empty hazardType stays Water and logs",
    (claimType) => {
      const result = resolveClaimProfile({ hazardType: "", claimType });
      expect(result.profile.id).toBe("WATER");
      expect(result.source).toBe("fallback");
      expect(loggedEvents()).toContain("claim_profile_unrecognised");
    },
  );

  it("a BIOHAZARD stamp with a null hazardType stays Water (legacy sewage job)", () => {
    expect(
      resolveClaimProfile({ hazardType: null, claimType: "BIOHAZARD" }).profile
        .id,
    ).toBe("WATER");
  });

  it.each([null, undefined, "", "   ", "Storm", "Asbestos"])(
    "hazardType %s with no claimType resolves to Water and logs",
    (hazardType) => {
      expect(resolveClaimProfile({ hazardType }).profile.id).toBe("WATER");
      expect(loggedEvents()).toContain("claim_profile_unrecognised");
    },
  );
});

describe("reportNumberPrefix (spec §23.2)", () => {
  it.each([
    "Water",
    "WATER",
    "water",
    "Water Damage",
    "WATER_DAMAGE",
    null,
  ])("legacy water spelling %s gives WD", (hazardType) => {
    expect(reportNumberPrefix(hazardType)).toBe("WD");
  });

  it("Biohazard gives BH, in any case", () => {
    expect(reportNumberPrefix("Biohazard")).toBe("BH");
    expect(reportNumberPrefix("BIOHAZARD")).toBe("BH");
  });

  it("ignores an inspection stamp when there is no hazardType", () => {
    expect(reportNumberPrefix(null, "BIOHAZARD")).toBe("WD");
  });

  it("formats a report number as PREFIX-YEAR-last six digits of the time", () => {
    const now = new Date("2026-12-04T07:00:00.000Z");
    expect(generateReportNumber("BH", now)).toBe(
      `BH-2026-${String(now.getTime()).slice(-6)}`,
    );
  });
});
