/**
 * Founder ruling R8, Phill McGurk, 21/12/2026: New Zealand mould work cites
 * the Australian adoption, AS-IICRC S520:2025, the same as Australia (as R7
 * already does for water). Through the one owner, lib/nir-standards-mapping.ts
 * (hasAsAdoption / applicableStandard / standardLabel and the report footer),
 * never a hand-typed designation.
 *
 * The guard: on every jurisdiction-aware surface, an NZ job names exactly what
 * an AU job names, so the US (ANSI) S520 edition cannot reappear on NZ
 * surfaces by a jurisdiction branch. Recorded as D-041.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import * as standards from "@/lib/nir-standards-mapping";
import { authorityTemplate, citedStandards } from "@/lib/documents/authority-catalogue";
import { formatStandardRef } from "@/lib/evidence/workflow-definitions";

const AS_S520 = "AS-IICRC S520:2025";
const ANSI_S520 = standards.STANDARDS_VERSIONS.S520.designation; // ANSI/IICRC S520-2024
const KEYS = Object.keys(standards.STANDARDS_VERSIONS) as standards.StandardKey[];
const repoRoot = join(__dirname, "..", "..");

describe("R8 — New Zealand mould cites AS-IICRC S520:2025, the same as Australia", () => {
  it("hasAsAdoption is true for S520 in NZ", () => {
    expect(standards.hasAsAdoption("S520", "NZ")).toBe(true);
  });

  it("applicableStandard gives NZ the Australian adoption for S520", () => {
    expect(standards.applicableStandard("S520", "NZ")).toBe(AS_S520);
    expect(standards.applicableStandard("S520", "AU")).toBe(AS_S520);
  });

  it("a mould clause on an NZ job is cited from the Australian adoption", () => {
    expect(formatStandardRef({ std: "S520", section: "7.3" } as never, "NZ")).toBe(
      `${AS_S520} §7.3`,
    );
  });

  it("an NZ certificate names AS-IICRC S520:2025, never the ANSI edition", () => {
    const nz = citedStandards(authorityTemplate("CERT_COMPLETION"), "NZ");
    const designations = nz.map((r) => r.designation);
    expect(designations).toContain(AS_S520);
    expect(designations).not.toContain(ANSI_S520);
  });

  it("an NZ report footer names AS-IICRC S520:2025, as the AU footer does", () => {
    const nz = standards.reportStandardsFooterLine("NZ");
    expect(nz).toContain(AS_S520);
    // Same standards as AU; NZ only drops the NCC (no NCC in New Zealand).
    const au = standards.reportStandardsFooterLine("AU", "QLD", "2026-12-21");
    expect(au.startsWith(nz)).toBe(true);
  });
});

describe("R8 guard — NZ names exactly what AU names, for every standard", () => {
  it("applicableStandard and hasAsAdoption agree for NZ and AU on every standard", () => {
    for (const k of KEYS) {
      expect(standards.applicableStandard(k, "NZ"), k).toBe(
        standards.applicableStandard(k, "AU"),
      );
      expect(standards.hasAsAdoption(k, "NZ"), k).toBe(standards.hasAsAdoption(k, "AU"));
    }
  });

  it("an NZ workflow clause matches the AU one for every standard", () => {
    for (const k of KEYS) {
      const ref = { std: k, section: "1" } as never;
      expect(formatStandardRef(ref, "NZ"), k).toBe(formatStandardRef(ref, "AU"));
    }
  });

  it("an NZ certificate matches the AU one", () => {
    const cert = authorityTemplate("CERT_COMPLETION");
    expect(citedStandards(cert, "NZ")).toEqual(citedStandards(cert, "AU"));
  });

  it("no shipped code chooses an S520 designation by country", () => {
    // The class of defect R8 closes: a branch on the job's country that picks
    // the mould standard (the footer's old `if (jurisdiction === "AU")
    // parts.push(...S520...)`). Jurisdiction comes into a citation only
    // through hasAsAdoption / applicableStandard.
    const branch =
      /(?:jurisdiction|country)\s*[!=]==?\s*["'](?:AU|NZ)["'][^\n]*S520|S520[^\n]*(?:jurisdiction|country)\s*[!=]==?\s*["'](?:AU|NZ)["']/;
    const narrowedNz = /jurisdiction\s*===?\s*["']NZ["']\)\s*return\s+std\s*===?\s*["']S500["']/;
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (name === "node_modules" || name === "__tests__" || name.startsWith(".")) continue;
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) {
          const src = readFileSync(p, "utf8");
          if (branch.test(src) || narrowedNz.test(src)) offenders.push(relative(repoRoot, p));
        }
      }
    };
    for (const d of ["lib", "app", "components"]) walk(join(repoRoot, d));
    expect(offenders).toEqual([]);
  });

  it("the guard is not vacuous: it catches the pre-R8 forms", () => {
    const branch =
      /(?:jurisdiction|country)\s*[!=]==?\s*["'](?:AU|NZ)["'][^\n]*S520|S520[^\n]*(?:jurisdiction|country)\s*[!=]==?\s*["'](?:AU|NZ)["']/;
    expect(
      branch.test('if (jurisdiction === "AU") parts.push(AS_IICRC_ADOPTIONS.S520.designation);'),
    ).toBe(true);
    expect(branch.test("parts.push(AS_IICRC_ADOPTIONS.S520.designation);")).toBe(false);
  });
});
