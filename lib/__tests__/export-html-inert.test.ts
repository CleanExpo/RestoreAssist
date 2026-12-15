// @vitest-environment jsdom
/**
 * RA-8772. The two exports put a built HTML string in the live page, so typed
 * text must never become markup. Every text field of the report types is found
 * by reading the types: a new field is tested without editing this file.
 */
import { describe, expect, it, vi } from "vitest";
import { capture } from "./export-html/capture";
import { typeFiller, type LeafKind } from "./export-html/fill-from-type";

vi.mock("jspdf", async () => ({
  default: (await import("./export-html/capture")).JsPdfMock,
}));
vi.mock("html2canvas", async () => ({
  default: (await import("./export-html/capture")).html2canvasMock,
}));

import { exportClaimsPDF } from "@/lib/claims-export";
import { exportInspectionPdf, type InspectionReportData } from "@/lib/pdf-export";

const BENIGN = "plain";
const MARK = "zqmark";
/** Tries an element, a way out of an attribute, and a way out of a tag. */
const HOSTILE = `<img src=x onerror=alert(1)>" onmouseover="alert(1)' x='</td></div><b>${MARK}`;
/** What lib/sanitize.ts stores when a person types: o'brien & sons "zqmark" */
const ENCODED = `o&#x27;brien &amp; sons &quot;${MARK}&quot;`;
const TYPED = `o'brien & sons "${MARK}"`;

type Target = { path: string; text: string } | null;
interface Surface {
  name: string;
  paths: string[];
  draw: (target: Target) => Promise<HTMLElement>;
}

const pick = (target: Target, path: string, otherwise: unknown) =>
  target?.path === path ? target.text : otherwise;

const job = typeFiller("lib/pdf-export.ts");
/** The job table splits on item type, so each branch is its own surface. */
const jobSurface = (itemType: string | null): Surface => ({
  name: `job PDF, item type ${itemType ?? "as typed"}`,
  // A number arrives as JSON too, and nothing checks it: treat it as text.
  paths: job
    .paths("InspectionReportData", ["string", "number"])
    .filter((p) => itemType === null || p !== "scopeItems[].itemType"),
  draw: (target) =>
    capture(() =>
      exportInspectionPdf(
        job.fill("InspectionReportData", (path, kind) =>
          path === "scopeItems[].itemType" && itemType !== null
            ? itemType
            : pick(target, path, kind === "number" ? 1 : BENIGN),
        ) as InspectionReportData,
      ),
    ),
});

const claims = typeFiller("lib/claims-export.ts");
const CLAIM_KINDS: LeafKind[] = ["string", "key"];
const claimsSurface: Surface = {
  name: "claims PDF",
  // Numbers here go through toFixed or are counts worked out by the page.
  paths: [
    ...claims.paths("ExportResult", CLAIM_KINDS).map((p) => `results[].${p}`),
    ...claims.paths("ExportSummary", CLAIM_KINDS).map((p) => `summary.${p}`),
    "summary.totalFiles",
    "summary.totalIssues",
    "summary.topIssues[].count",
    "folderName",
  ],
  draw: (target) => {
    const leaf = (prefix: string) => (path: string, kind: LeafKind) =>
      pick(target, prefix + path, kind === "number" ? 1 : BENIGN);
    type Args = Parameters<typeof exportClaimsPDF>;
    return capture(() =>
      exportClaimsPDF(
        [claims.fill("ExportResult", leaf("results[]."))] as Args[0],
        claims.fill("ExportSummary", leaf("summary.")) as Args[1],
        String(pick(target, "folderName", BENIGN)),
      ),
    );
  },
};

const SURFACES = [
  jobSurface(null),
  jobSurface("equipment"),
  jobSurface("dehumidifier"),
  jobSurface("air_mover"),
  claimsSurface,
];

/** Each element and the names of its attributes, in document order. */
const skeleton = (root: HTMLElement) =>
  Array.from(root.querySelectorAll("*"), (el) =>
    [el.tagName, ...el.getAttributeNames().sort()].join(" "),
  );

for (const surface of SURFACES) {
  describe(`${surface.name}: typed text stays text (RA-8772)`, () => {
    it.each(surface.paths)("%s", async (path) => {
      const plain = skeleton(await surface.draw(null));
      const hostile = await surface.draw({ path, text: HOSTILE });
      expect(plain.length).toBeGreaterThan(10);
      expect(hostile.querySelectorAll("img, b, [onerror], [onmouseover]")).toHaveLength(0);
      expect(skeleton(hostile)).toEqual(plain);
    });

    it.each(surface.paths)("%s reads as it was typed, raw or encoded", async (path) => {
      const read = async (text: string) =>
        (await surface.draw({ path, text })).textContent ?? "";
      const [raw, encoded] = [await read(TYPED), await read(ENCODED)];
      expect(encoded).toBe(raw);
      expect(encoded).not.toContain("&#x27;");
      // A field the template does not print has nothing to show.
      if (raw.includes(MARK)) expect(raw).toContain(TYPED);
    });

    it.each(surface.paths)("%s stored as &lt;img&gt; stays text", async (path) => {
      const root = await surface.draw({
        path,
        text: `&lt;img src=x onerror=alert(1)&gt;${MARK}`,
      });
      expect(root.querySelector("img")).toBeNull();
      const text = root.textContent ?? "";
      if (text.includes(MARK)) expect(text).toContain(`<img src=x onerror=alert(1)>${MARK}`);
    });

    it("decodes once: a value encoded twice shows its codes", async () => {
      const path = surface.paths.find((p) => /description|elementName/.test(p))!;
      const paths = surface === claimsSurface ? "results[].fileName" : path;
      const root = await surface.draw({ path: paths, text: "&amp;lt;i&amp;gt;" });
      expect(root.textContent).toContain("&lt;i&gt;");
    });
  });
}

describe("controls", () => {
  const printed = async (surface: Surface) => {
    const out: string[] = [];
    for (const path of surface.paths) {
      const root = await surface.draw({ path, text: MARK });
      if ((root.textContent ?? "").includes(MARK)) out.push(path);
    }
    return out;
  };

  it("the job PDF prints the fields the ticket names, so the checks above looked at them", async () => {
    expect(await printed(SURFACES[0])).toEqual(
      expect.arrayContaining([
        "inspection.inspectionNumber",
        "inspection.status",
        "inspection.propertyAddress",
        "inspection.technician.name",
        "inspection.technician.licenceNumber",
        "inspection.damageCategory",
        "inspection.damageClass",
        "inspection.notes",
        "areas[].roomName",
        "areas[].material",
        "areas[].damageCategory",
        "moistureReadings[].location",
        "moistureReadings[].material",
        "moistureReadings[].status",
        "scopeItems[].description",
        "scopeItems[].unit",
        "scopeItems[].iicrcReference",
      ]),
    );
    expect(await printed(SURFACES[1])).toEqual(
      expect.arrayContaining(["scopeItems[].description", "scopeItems[].unit"]),
    );
  });

  it("the claims PDF prints every typed or AI-written field it shows", async () => {
    expect(await printed(claimsSurface)).toEqual(
      expect.arrayContaining([
        "folderName",
        "results[].fileName",
        "results[].issues[].elementName",
        "results[].issues[].severity",
        "results[].issues[].standardReference",
        "summary.averageScores{key}",
        "summary.topIssues[].count",
        "summary.topIssues[].elementName",
        "summary.topIssues[].severity",
        "summary.totalFiles",
        "summary.totalIssues",
      ]),
    );
  });
});
