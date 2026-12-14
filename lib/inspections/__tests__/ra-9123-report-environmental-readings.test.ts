import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { PDFParse } from "pdf-parse";
import {
  makeTwoWorkspaces,
  project,
} from "@/lib/reports/__tests__/two-workspace-fixture";
import {
  formatReportReading,
  reportReadingCells,
  toNirEnvironmentalData,
} from "@/lib/inspections/latest-environmental-reading";

// RA-9123: the report printed "undefined°C" and "undefined%" for stored field
// readings. The database stores EnvironmentalData rows (an ARRAY) with the
// fields ambientTemperature, humidityLevel and dewPoint; the report code read
// ambientTemperatureCelsius, humidityPercent and dewPointCelsius off the array.
// These tests enter at the route with rows shaped exactly as Prisma returns
// them, so they fail on the old route and cannot pass by feeding the PDF
// writer a hand-built object. All data below is invented.

const getServerSession = vi.fn();
vi.mock("next-auth", () => ({
  getServerSession: (...a: unknown[]) => getServerSession(...a),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));

const inspectionFindFirst = vi.fn();
const userFindUnique = vi.fn();
vi.mock("@/lib/prisma", () => ({
  prisma: {
    inspection: {
      findFirst: (...a: unknown[]) => inspectionFindFirst(...a),
    },
    user: {
      findUnique: (...a: unknown[]) => userFindUnique(...a),
    },
  },
}));

vi.mock("@/lib/reports/claim-sketch-floors", () => ({
  claimSketchesToFloors: vi.fn().mockResolvedValue([]),
}));
vi.mock("@/lib/reports/append-sketch-pages", () => ({
  appendSketchPages: vi.fn(async (bytes: Uint8Array) => bytes),
}));
vi.mock("@/lib/api-errors", () => ({
  apiError: (_r: unknown, o: { status: number }) =>
    new Response("e", { status: o.status }),
  fromException: (_r: unknown, e: unknown) => {
    throw e;
  },
}));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  assertInspectionReadable: vi.fn().mockResolvedValue({ ok: true }),
  resolveInspectionFinancialReach: vi
    .fn()
    .mockResolvedValue({ ok: true, data: {} }),
}));

import { GET } from "@/app/api/inspections/[id]/report/route";

const ctx = { params: Promise.resolve({ id: "insp-1" }) };
const req = (format: string) =>
  new NextRequest(`http://localhost/api/inspections/insp-1/report?format=${format}`);

type Row = Record<string, unknown>;

// A stored row as Prisma returns it for the route's select: database names.
function row(extra: Row): Row {
  return {
    id: "env-1",
    ambientTemperature: 24.5,
    humidityLevel: 61,
    dewPoint: 16.8,
    airCirculation: true,
    recordedAt: new Date("2026-12-01T09:00:00.000Z"),
    createdAt: new Date("2026-12-01T09:00:00.000Z"),
    ...extra,
  };
}

type FindArgs = {
  include?: {
    environmentalData: { select: Record<string, unknown> };
    report: { include: { user: { select: Record<string, unknown> } } };
  };
};

function serveInspection(environmentalData: unknown) {
  const fixture = makeTwoWorkspaces();
  inspectionFindFirst.mockImplementation(async (args: FindArgs) => {
    if (args.include === undefined) return { id: "insp-1" };
    return {
      id: "insp-1",
      inspectionNumber: "NIR-1",
      propertyAddress: "1 Test Street",
      propertyPostcode: "2000",
      status: "COMPLETED",
      // As Prisma returns it: only the fields the route's own select asks for,
      // so a dropped field in the route's query shows up as a missing value here.
      environmentalData: project(
        environmentalData,
        args.include.environmentalData.select,
      ),
      moistureReadings: [],
      affectedAreas: [],
      scopeItems: [],
      classifications: [],
      costEstimates: [],
      photos: [],
      claimSketches: [],
      floorPlanImageUrl: null,
      report: {
        id: "r1",
        user: project(
          fixture.userRow("owner-a"),
          args.include.report.include.user.select,
        ),
      },
    };
  });
}

async function pdfText(): Promise<string> {
  const res = await GET(req("pdf"), ctx);
  expect(res.status).toBe(200);
  const bytes = new Uint8Array(await res.arrayBuffer());
  const result = await new PDFParse({ data: bytes }).getText();
  return result.text.replace(/\s+/g, " ");
}

beforeEach(() => {
  getServerSession.mockReset();
  inspectionFindFirst.mockReset();
  userFindUnique.mockReset();
  getServerSession.mockResolvedValue({ user: { id: "owner-a" } });
  userFindUnique.mockImplementation(
    async ({ where }: { where: { id: string } }) =>
      makeTwoWorkspaces().userRow(where.id),
  );
});

describe("report PDF prints the stored environmental reading (RA-9123)", () => {
  it("prints temperature, humidity and dew point saved under the database names", async () => {
    serveInspection([row({})]);
    const text = await pdfText();
    expect(text).toContain("Ambient temperature: 24.5°C");
    expect(text).toContain("Relative humidity: 61%");
    expect(text).toContain("Dew point: 16.8°C");
    expect(text).toContain("Temperature: 24.5°C, Humidity: 61%");
    expect(text).not.toMatch(/undefined/i);
  });

  it("prints the latest of several readings, whatever order the rows arrive in", async () => {
    serveInspection([
      row({
        id: "env-new",
        ambientTemperature: 21.2,
        humidityLevel: 48,
        dewPoint: 9.7,
        recordedAt: new Date("2026-12-03T09:00:00.000Z"),
      }),
      row({ id: "env-old" }),
    ]);
    const text = await pdfText();
    expect(text).toContain("Ambient temperature: 21.2°C");
    expect(text).toContain("Relative humidity: 48%");
    expect(text).not.toContain("24.5°C");
    expect(text).not.toMatch(/undefined/i);
  });

  it("prints a saved dew point beside a missing temperature value as saved, not as Not recorded", async () => {
    serveInspection([row({ ambientTemperature: null })]);
    const text = await pdfText();
    expect(text).toContain("Ambient temperature: Not recorded");
    expect(text).toContain("Relative humidity: 61%");
    expect(text).toContain("Dew point: 16.8°C");
  });

  it("gives the same reading for tied rows whatever order they arrive in", async () => {
    const same = new Date("2026-12-01T09:00:00.000Z");
    const a = row({ id: "env-a", ambientTemperature: 10, recordedAt: same, createdAt: same });
    const b = row({ id: "env-b", ambientTemperature: 30, recordedAt: same, createdAt: same });
    serveInspection([a, b]);
    const first = await pdfText();
    serveInspection([b, a]);
    const second = await pdfText();
    expect(first).toContain("Ambient temperature: 30°C");
    expect(second).toContain("Ambient temperature: 30°C");
  });

  it("says Not recorded, with no bare unit, when the saved row has no humidity", async () => {
    serveInspection([row({ humidityLevel: null, dewPoint: null })]);
    const text = await pdfText();
    expect(text).toContain("Ambient temperature: 24.5°C");
    expect(text).toContain("Relative humidity: Not recorded");
    expect(text).toContain("Dew point: Not recorded");
    expect(text).toContain(
      "Temperature: 24.5°C, Humidity: Not recorded, Dew point: Not recorded",
    );
    expect(text).not.toMatch(/undefined|null|NaN/i);
  });

  it("prints no reading and calls the conditions not recorded when no row was saved", async () => {
    serveInspection([]);
    const text = await pdfText();
    expect(text).not.toContain("Ambient temperature");
    expect(text).toContain("Not recorded");
    expect(text).not.toMatch(/undefined|null|NaN/i);
  });
});

describe("report JSON and Excel use the same reading (RA-9123)", () => {
  it("JSON carries the saved values under the report's existing key names", async () => {
    serveInspection([row({})]);
    const res = await GET(req("json"), ctx);
    const body = (await res.json()) as { environmentalData: Row | null };
    expect(body.environmentalData).toEqual({
      ambientTemperatureCelsius: 24.5,
      humidityPercent: 61,
      dewPointCelsius: 16.8,
      airCirculation: true,
    });
  });

  it("JSON has no environmental block when nothing was saved", async () => {
    serveInspection([]);
    const res = await GET(req("json"), ctx);
    const body = (await res.json()) as { environmentalData: Row | null };
    expect(body.environmentalData).toBeNull();
  });

  it("Excel has the saved values and a unit only beside a value", async () => {
    serveInspection([row({ humidityLevel: null, dewPoint: null })]);
    const res = await GET(req("excel"), ctx);
    expect(res.status).toBe(200);
    const ExcelJS = (await import("exceljs")).default;
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(await res.arrayBuffer());
    const sheet = workbook.getWorksheet("Environmental Data");
    expect(sheet).toBeDefined();
    const cells: string[][] = [];
    sheet!.eachRow((r) =>
      cells.push([1, 2, 3].map((c) => String(r.getCell(c).value ?? ""))),
    );
    expect(cells).toContainEqual(["Ambient Temperature", "24.5", "°C"]);
    expect(cells).toContainEqual(["Relative Humidity", "Not recorded", ""]);
    expect(cells).toContainEqual(["Dew Point", "Not recorded", ""]);
    expect(JSON.stringify(cells)).not.toMatch(/undefined/i);
  });
});

describe("toNirEnvironmentalData — the one owner of the mapping (RA-9123)", () => {
  it("maps database names to the report names", () => {
    expect(toNirEnvironmentalData(row({}) as never)).toEqual({
      ambientTemperatureCelsius: 24.5,
      humidityPercent: 61,
      dewPointCelsius: 16.8,
      airCirculation: true,
    });
  });

  it("is null for no rows, a null, or rows with no measured value", () => {
    expect(toNirEnvironmentalData([])).toBeNull();
    expect(toNirEnvironmentalData(null)).toBeNull();
    expect(toNirEnvironmentalData(undefined)).toBeNull();
    expect(
      toNirEnvironmentalData([
        row({ ambientTemperature: null, humidityLevel: null, dewPoint: null }),
      ] as never),
    ).toBeNull();
  });

  it("a newer row with no measured value does not hide an older row that has one", () => {
    const mapped = toNirEnvironmentalData([
      row({
        id: "blank",
        ambientTemperature: null,
        humidityLevel: null,
        dewPoint: null,
        recordedAt: new Date("2026-12-09T00:00:00.000Z"),
      }),
      row({}),
    ] as never);
    expect(mapped?.ambientTemperatureCelsius).toBe(24.5);
  });

  it("breaks a recordedAt tie by createdAt, not by arrival order", () => {
    const same = new Date("2026-12-01T09:00:00.000Z");
    const early = row({
      id: "a",
      ambientTemperature: 10,
      recordedAt: same,
      createdAt: new Date("2026-12-01T09:00:01.000Z"),
    });
    const late = row({
      id: "b",
      ambientTemperature: 30,
      recordedAt: same,
      createdAt: new Date("2026-12-01T09:00:02.000Z"),
    });
    expect(
      toNirEnvironmentalData([early, late] as never)?.ambientTemperatureCelsius,
    ).toBe(30);
    expect(
      toNirEnvironmentalData([late, early] as never)?.ambientTemperatureCelsius,
    ).toBe(30);
  });

  it("breaks a full tie (recordedAt and createdAt equal) by row id, in either order", () => {
    const same = new Date("2026-12-01T09:00:00.000Z");
    const a = row({ id: "env-a", ambientTemperature: 10, recordedAt: same, createdAt: same });
    const b = row({ id: "env-b", ambientTemperature: 30, recordedAt: same, createdAt: same });
    expect(toNirEnvironmentalData([a, b] as never)?.ambientTemperatureCelsius).toBe(30);
    expect(toNirEnvironmentalData([b, a] as never)?.ambientTemperatureCelsius).toBe(30);
  });

  it("formats a missing value as Not recorded with no unit", () => {
    expect(formatReportReading(null, "°C")).toBe("Not recorded");
    expect(formatReportReading(undefined, "%")).toBe("Not recorded");
    expect(formatReportReading(Number.NaN, "%")).toBe("Not recorded");
    expect(formatReportReading(0, "°C")).toBe("0°C");
    expect(reportReadingCells(null, "°C")).toEqual({
      value: "Not recorded",
      unit: "",
    });
    expect(reportReadingCells(22, "°C")).toEqual({ value: 22, unit: "°C" });
  });
});
