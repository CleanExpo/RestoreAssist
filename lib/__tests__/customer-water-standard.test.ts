/**
 * D-06 (audit 2026-12-21) — founder ruling R3, Phill McGurk, 21/12/2026:
 * customer-facing pages may name the water standard as "AS-IICRC S500:2025",
 * and never "S500:2021". This resolves the RA-8844 conflict for the water
 * standard (AGENTS.md, founder rulings 14/12/2026 and 21/12/2026).
 *
 * Live /pricing said "Reports structured on IICRC S500:2021 sections".
 *
 * Scope of "customer surface" for this guard (stated so a green is not read
 * as more than it is): every page and component a restorer or their client can
 * open — app/ (except app/api), components/, lib/pricing.ts, the static files
 * in public/, and the help and resources articles in data/content/. Comment
 * lines are not shipped text and are skipped. Report-engine text, AI prompts
 * and API route strings under lib/ and app/api/ are NOT in scope here; they
 * are listed in the PR as a follow-up for the founder.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as standards from "@/lib/nir-standards-mapping";
import { PRICING_CONFIG } from "@/lib/pricing";

const repoRoot = join(__dirname, "..", "..");
const SURFACES = [
  "app",
  "components",
  "lib/pricing.ts",
  "public",
  "data/content/help",
  "data/content/resources",
];
const SKIP_DIRS = new Set(["node_modules", "__tests__", ".next", "api"]);
const EXT = /\.(tsx?|mdx?|json|html|txt)$/;

function files(path: string, acc: string[] = []): string[] {
  let st;
  try {
    st = statSync(path);
  } catch {
    return acc;
  }
  if (!st.isDirectory()) {
    if (EXT.test(path) && !/\.test\./.test(path)) acc.push(path);
    return acc;
  }
  for (const entry of readdirSync(path)) {
    // app/api is server routes; every other "api" folder name is kept.
    if (SKIP_DIRS.has(entry) && !(entry === "api" && !path.endsWith("/app")))
      continue;
    files(join(path, entry), acc);
  }
  return acc;
}

const OLD_EDITION = /\bS500[-:]2021\b/;
const AS_CITE = /\bAS[-\s]?IICRC\s+S500[-:](\d{4})\b/g;

function shippedLines(text: string): Array<[number, string]> {
  return text
    .split("\n")
    .map((line, i) => [i + 1, line] as [number, string])
    .filter(([, line]) => !/^\s*(\/\/|\/\*|\*|\{\s*\/\*)/.test(line));
}

describe("D-06 — founder ruling R3: customer pages name AS-IICRC S500:2025", () => {
  it("one owner supplies the customer-facing water standard", () => {
    const owner = (standards as Record<string, unknown>)
      .CUSTOMER_WATER_STANDARD;
    expect(owner).toBe(standards.applicableStandard("S500", "AU"));
    expect(owner).toBe("AS-IICRC S500:2025");
  });

  it("/pricing reads the standard from the owner", () => {
    const owner = (standards as Record<string, unknown>)
      .CUSTOMER_WATER_STANDARD;
    const bullets = [
      ...PRICING_CONFIG.free.features,
      ...PRICING_CONFIG.pricing.monthly.features,
    ].filter((f) => /S500/.test(f));
    expect(bullets.length).toBeGreaterThan(0);
    for (const b of bullets) expect(b).toContain(String(owner));
  });

  it("no customer surface shows S500:2021 in any form", () => {
    const offenders: string[] = [];
    for (const surface of SURFACES) {
      for (const file of files(join(repoRoot, surface))) {
        for (const [n, line] of shippedLines(readFileSync(file, "utf8"))) {
          if (OLD_EDITION.test(line)) {
            offenders.push(
              `${file.replace(`${repoRoot}/`, "")}:${n} ${line.trim().slice(0, 100)}`,
            );
          }
        }
      }
    }
    expect(
      offenders,
      `${offenders.length} lines:\n${offenders.join("\n")}`,
    ).toEqual([]);
  });

  it("every AS-IICRC S500 year on a customer surface matches the owner", () => {
    const want = standards.AS_IICRC_ADOPTIONS.S500.year;
    const offenders: string[] = [];
    for (const surface of SURFACES) {
      for (const file of files(join(repoRoot, surface))) {
        for (const [n, line] of shippedLines(readFileSync(file, "utf8"))) {
          for (const m of line.matchAll(AS_CITE)) {
            if (Number(m[1]) !== want)
              offenders.push(
                `${file.replace(`${repoRoot}/`, "")}:${n} ${m[0]}`,
              );
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("no customer surface builds the water citation at runtime from the ANSI registry", () => {
    // standardCite("S500") renders "S500:2021" at runtime, which a literal
    // scan cannot see. Customer pages use CUSTOMER_WATER_STANDARD or
    // customerStandardLabel(std) instead.
    const RUNTIME = /standardCite\(\s*["']S500["']|IICRC \$\{standardCite\(/;
    const offenders: string[] = [];
    for (const surface of ["app", "components"]) {
      for (const file of files(join(repoRoot, surface))) {
        if (file.includes(`${join("app", "dev")}/`)) continue; // internal canary pages
        for (const [n, line] of shippedLines(readFileSync(file, "utf8"))) {
          if (RUNTIME.test(line))
            offenders.push(`${file.replace(`${repoRoot}/`, "")}:${n}`);
        }
      }
    }
    expect(offenders).toEqual([]);
    expect(RUNTIME.test('Aligned to IICRC {standardCite("S500")}')).toBe(true);
  });

  it("the water option in the claim-type picker names the owner's standard", () => {
    const water = standards.CLAIM_TYPE_PICKER_OPTIONS.find(
      (o) => o.value === "WATER",
    );
    expect(water?.label).toContain(
      String((standards as Record<string, unknown>).CUSTOMER_WATER_STANDARD),
    );
    expect(standards.customerStandardLabel("S500")).toBe("AS-IICRC S500:2025");
    expect(standards.customerStandardLabel("S520")).toBe(
      `IICRC ${standards.standardCite("S520")}`,
    );
  });

  it("the scan sees each old form (negative control)", () => {
    for (const planted of [
      "Reports structured on IICRC S500:2021 sections",
      "ANSI/IICRC S500-2021",
      "S500:2021 §9.2",
    ]) {
      expect(OLD_EDITION.test(planted)).toBe(true);
    }
    expect(shippedLines("// S500:2021 §12.5 note")).toEqual([]);
  });

  it("the scan reaches the pricing owner and a public static page (positive control)", () => {
    const scanned = SURFACES.flatMap((s) => files(join(repoRoot, s))).map((f) =>
      f.replace(`${repoRoot}/`, ""),
    );
    expect(scanned).toContain("lib/pricing.ts");
    expect(scanned).toContain("components/pricing/TierComparison.tsx");
    expect(scanned).toContain("public/llms.txt");
    expect(scanned.some((f) => f.startsWith("app/api/"))).toBe(false);
  });
});
