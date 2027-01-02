/** The dates of a report are the same ones in its workbook, its PDF and the client portal. */
import { describe, expect, it } from "vitest";
import { PDFParse } from "pdf-parse";
import { generateExcelWorkbook, generateSingleReportExcel } from "@/lib/excel-export";
import { fmtDate, generateIICRCReportPDF } from "@/lib/generate-iicrc-report-pdf";
import { zoneOfDate, zoneOfTyped } from "@/lib/locale/format";
import { toClientPortalReportDetail, toClientPortalReportListItem } from "@/lib/portal/client-safe-report";

const report = {
  id: "r1",
  title: "T",
  status: "COMPLETED",
  clientName: "C",
  propertyAddress: "1 Test St",
  hazardType: "WATER",
  createdAt: new Date("2026-03-01T02:00:00Z"),
  updatedAt: new Date("2026-03-20T02:00:00Z"),
  lastEditedAt: new Date("2026-03-12T02:00:00Z") as Date | null,
  completionDate: new Date("2026-03-11T02:00:00Z") as Date | null,
  inspectionDate: null as Date | string | null,
};
type Report = typeof report;

async function workbookCells(given: Report, timeZone?: string) {
  const book = await generateSingleReportExcel(given, { timeZone });
  const cells = new Map<string, string>();
  book.eachSheet((sheet) =>
    sheet.eachRow((row) => cells.set(String(row.getCell(1).value), String(row.getCell(2).value))),
  );
  return cells;
}
async function pdfText(given: Report, timeZone?: string) {
  const data = await generateIICRCReportPDF(given as never, { timeZone });
  return (await new PDFParse({ data }).getText()).text.replace(/\s+/g, " ");
}

describe("the day a date is", () => {
  const cases: Array<[string, Date | string, string, string, string]> = [
    ["just after midnight", new Date("2026-03-10T13:30:05Z"), "Australia/Sydney", "11/03/2026", "11 March 2026"],
    ["the same moment further west", new Date("2026-03-10T13:30:05Z"), "Australia/Perth", "10/03/2026", "10 March 2026"],
    ["the first hour of a year", new Date("2026-12-31T14:30:05Z"), "Australia/Brisbane", "01/01/2027", "01 January 2027"],
    ["an afternoon somebody typed", new Date("2026-03-11T14:30:00Z"), "Australia/Brisbane", "11/03/2026", "11 March 2026"],
    ["an evening in New Zealand", new Date("2026-03-11T18:00:00Z"), "Pacific/Auckland", "11/03/2026", "11 March 2026"],
    ["a day without a time", new Date("2026-03-11T00:00:00Z"), "Australia/Sydney", "11/03/2026", "11 March 2026"],
    ["a day in words", "2026-03-11", "Pacific/Auckland", "11/03/2026", "11 March 2026"],
  ];
  it.each(cases)("is the business's own: %s", async (_name, inspectionDate, timeZone, short, long) => {
    const given = { ...report, inspectionDate };
    expect(fmtDate(inspectionDate, timeZone, zoneOfTyped)).toBe(long);
    expect(await pdfText(given, timeZone)).toContain(`Date of Inspection: ${long}`);
    expect((await workbookCells(given, timeZone)).get("Inspection Date")).toBe(short);

    const written: string[] = [];
    (await generateExcelWorkbook([given], { timeZone })).eachSheet((sheet) =>
      sheet.eachRow((row) => row.eachCell((cell) => written.push(String(cell.value)))),
    );
    expect(written).toContain(short);
  });

  it.each([
    ["Australia/Sydney", "11 March 2026"],
    ["Australia/Perth", "10 March 2026"],
  ])("is the business's own in the client portal too: %s", (timeZone, made) => {
    const moment = new Date("2026-03-10T13:30:00Z");
    const given = {
      ...report, createdAt: moment, completionDate: moment, lastEditedAt: moment, approvals: [], client: null, user: {},
    } as never;
    for (const shown of [toClientPortalReportDetail(given, timeZone), toClientPortalReportListItem(given, timeZone)]) {
      expect(shown).toMatchObject({ createdOn: made, completedOn: made });
    }
  });

  it("is a moment when something happened at midnight in UTC, and a day when somebody chose one", async () => {
    const midnight = new Date("2026-03-11T00:00:00Z");
    const cells = await workbookCells({ ...report, createdAt: midnight, inspectionDate: midnight }, "Australia/Sydney");
    expect(cells.get("Created At")).toBe("11/03/2026 11:00");
    expect(cells.get("Inspection Date")).toBe("11/03/2026");
  });

  it("is the one typed for the other dates of the job", async () => {
    const typed = new Date("2026-03-11T14:30:00Z");
    const cells = await workbookCells(
      { ...report, incidentDate: typed, technicianAttendanceDate: typed, phase1StartDate: typed } as Report,
      "Australia/Brisbane",
    );
    expect([...cells.values()].filter((value) => value === "11/03/2026").length).toBeGreaterThanOrEqual(3);
    expect([...cells.values()]).not.toContain("12/03/2026");
  });

  it("has its time beside it where a time is printed", async () => {
    const given = { ...report, createdAt: new Date("2026-03-10T13:05:00Z") };
    expect((await workbookCells(given, "Australia/Sydney")).get("Created At")).toBe("11/03/2026 00:05");
  });

  it("is Sydney's for a business without a time zone we know", () => {
    const moment = new Date("2026-03-10T13:30:00Z");
    expect(zoneOfDate(moment)).toBe("Australia/Sydney");
    expect(zoneOfDate(moment, "Mars/Olympus")).toBe("Australia/Sydney");
  });
});

describe("the day a report was finished", () => {
  /** Whether it is the day, or what else is shown in its place. */
  const day = (shown: string | null) => (shown === null ? false : shown === "11 March 2026" || shown);
  const shown = async (given: Report) => {
    const portal = { ...given, approvals: [], client: null, user: {} } as never;
    const sheet = (await workbookCells(given, "Australia/Sydney")).get("Completion Date");
    return {
      pdf: (await pdfText(given, "Australia/Sydney")).includes("Completion Date: 11 March 2026"),
      workbook: sheet === "N/A" ? false : sheet === "11/03/2026" || sheet,
      detail: day(toClientPortalReportDetail(portal, "Australia/Sydney").completedOn),
      list: day(toClientPortalReportListItem(portal, "Australia/Sydney").completedOn),
    };
  };
  const everywhere = (yes: boolean) => ({ pdf: yes, workbook: yes, detail: yes, list: yes });

  it("shows everywhere", async () => {
    expect(await shown(report)).toEqual(everywhere(true));
  });
  it("shows nowhere when it is only the day the work was due", async () => {
    expect(await shown({ ...report, lastEditedAt: new Date("2026-03-05T02:00:00Z") })).toEqual(everywhere(false));
  });
  it("shows nowhere once the report is a draft again", async () => {
    expect(await shown({ ...report, status: "DRAFT" })).toEqual(everywhere(false));
  });
  it("isn't taken from a change the system made", async () => {
    expect(await shown({ ...report, lastEditedAt: null })).toEqual(everywhere(false));
  });
});
