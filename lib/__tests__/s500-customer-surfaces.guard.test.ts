/**
 * Customer and insurer surfaces cite AS-IICRC S500:2025 as a reference only.
 *
 * Founder ruling (AGENTS.md, Phill McGurk, 14/12/2026): where the water damage
 * standard is cited, it is AS-IICRC S500:2025, never the older 5th-edition
 * ANSI year.
 * Owner ruling (Phill McGurk, 17/12/2026): customer and insurer surfaces show
 * "Reference standard: AS-IICRC S500:2025" with no compliance claim.
 *
 * This guard covers the files that render what customers and insurers read:
 * the insurer portal, the client report, the PDFs, the dispute pack, the
 * exports, quotes, invoices and the report email. The repo-wide sweep of the
 * remaining internal citations is a separate change.
 *
 * The forbidden year is assembled from pieces so this file never matches it.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  currentS500Citations,
  customerStandardDesignation,
} from "@/lib/nir-standards-mapping";
import {
  reportPdfFooterLine,
  reportPdfHeaderStrap,
} from "@/lib/generate-iicrc-report-pdf";
import { distinctClauseRefs } from "@/lib/generate-forensic-report-pdf";

const REPO_ROOT = resolve(__dirname, "../..");

const CUSTOMER_SURFACES = [
  "app/portal/insurer/[token]/page.tsx",
  "app/dashboard/reports/[id]/page.tsx",
  "app/dashboard/quote/page.tsx",
  "components/reports/damage-report-view.tsx",
  "components/RestorationInspectionReportViewer.tsx",
  "components/VisualScopeOfWorksViewer.tsx",
  "components/IICRCReportBuilder.tsx",
  "components/restoration/RestorationInvoiceForm.tsx",
  "lib/dispute-pack.ts",
  "lib/generate-iicrc-report-pdf.ts",
  "lib/generate-forensic-report-pdf.ts",
  "lib/export/scope-narrative.ts",
  "lib/export/guidewire-report-output.ts",
  "lib/email-templates.ts",
  "lib/restoration-invoice-types.ts",
  "lib/nir-guidewire-integration.ts",
];

const STD = ["S", "500"].join("");
const OLD_YEAR = ["20", "21"].join("");

const OLD_EDITION = new RegExp(
  `\\b${STD}\\s*(?:[:\\-_,]|\\(|\\s)\\s*\\(?\\s*${OLD_YEAR}\\b`,
  "i",
);

const CLAIM_PHRASES = [
  ["in", "accordance", "with"],
  ["prepared", "per"],
  ["compliant", "with"],
  ["complies", "with"],
  ["comply", "with"],
  ["conforms", "to"],
  ["performed", "to"],
  ["performed", "per"],
  ["dried", "to", "the"],
  ["follows"],
  ["meets"],
].map((w) => w.join("\\s+"));

const CLAIM = new RegExp(
  `\\b(?:${CLAIM_PHRASES.join("|")})\\b[^.\\n]{0,60}\\b${STD}\\b`,
  "i",
);

/** Join "..." +\n "..." concatenations and wrapped JSX text into one line. */
function collapse(text: string): string {
  return text
    .replace(/["'`]\s*\+\s*\r?\n\s*["'`]/g, "")
    .replace(/\{\s*["']\s["']\s*\}/g, " ")
    .replace(/\s*\r?\n\s*/g, " ");
}

function read(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf8");
}

describe("customer and insurer surfaces (owner rulings 14/12 and 17/12/2026)", () => {
  it("name AS-IICRC S500:2025 as the water damage reference", () => {
    expect(customerStandardDesignation("S500")).toBe("AS-IICRC S500:2025");
    expect(reportPdfHeaderStrap("S500")).toContain("AS-IICRC S500:2025");
    expect(reportPdfFooterLine("S500")).toContain("AS-IICRC S500:2025");
  });

  it("rewrite stored S500 citations to the current designation", () => {
    expect(
      currentS500Citations(`Drying per ANSI/IICRC ${STD}-${OLD_YEAR} §12.2`),
    ).toBe("Drying per AS-IICRC S500:2025 §12.2");
    expect(currentS500Citations(`IICRC ${STD}:${OLD_YEAR} §10.4.1`)).toBe(
      "AS-IICRC S500:2025 §10.4.1",
    );
    expect(currentS500Citations(null)).toBeUndefined();
  });

  it("lists a clause saved under the old edition once in the forensic PDF", () => {
    expect(
      distinctClauseRefs([
        { clauseRef: `${STD}:${OLD_YEAR} §7.1` },
        { clauseRef: ` IICRC ${STD}:${OLD_YEAR} §12.2 ` },
        { clauseRef: "S520:2024 §5.1" },
        {},
      ]),
    ).toEqual([
      "AS-IICRC S500:2025 §10.1",
      "AS-IICRC S500:2025 §12.2",
      "AS-IICRC S500:2025 §7.1",
      "S520:2024 §5.1",
    ]);
  });

  it("the patterns catch what they are meant to catch", () => {
    expect(OLD_EDITION.test(`IICRC ${STD}:${OLD_YEAR}`)).toBe(true);
    expect(OLD_EDITION.test(`ANSI/IICRC ${STD}: ${OLD_YEAR}`)).toBe(true);
    expect(OLD_EDITION.test("AS-IICRC S500:2025")).toBe(false);
    expect(
      CLAIM.test(
        collapse(
          `"This report has been prepared in accordance with " +\n  "IICRC ${STD}:2025."`,
        ),
      ),
    ).toBe(true);
    expect(CLAIM.test("Reference standard: AS-IICRC S500:2025")).toBe(false);
  });

  it.each(CUSTOMER_SURFACES)("%s cites no older S500 edition", (rel) => {
    const hits = read(rel)
      .split(/\r?\n/)
      .map((line, i) => `${i + 1}: ${line.trim()}`)
      .filter((line) => OLD_EDITION.test(line));
    expect(hits).toEqual([]);
  });

  it.each(CUSTOMER_SURFACES)("%s makes no S500 compliance claim", (rel) => {
    const m = CLAIM.exec(collapse(read(rel)));
    expect(m?.[0] ?? null).toBeNull();
  });
});
