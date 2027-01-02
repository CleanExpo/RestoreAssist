/**
 * RA-9363: a report asks the database whether any reading on the job names its
 * meter scale. Real query, real database. Runs only with DATABASE_URL.
 */
import { afterAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/prisma";
import { CLIENT_REPORT_SELECT, toClientReportView } from "@/lib/portal/client-report-view";

const S = `ra9363-${Date.now().toString(36)}`;

describe.skipIf(!process.env.DATABASE_URL)("RA-9363: scales named on the job", () => {
  afterAll(async () => {
    await prisma.inspection.deleteMany({ where: { inspectionNumber: { startsWith: S } } });
    await prisma.report.deleteMany({ where: { title: { startsWith: S } } });
    await prisma.user.deleteMany({ where: { email: `${S}@example.com` } });
  });

  it("counts a withdrawn reading's scale, however it was typed, and never loads the reading", async () => {
    const user = await prisma.user.create({ data: { email: `${S}@example.com`, name: S } });
    const statusWith = async (tag: string, unit: string | null) => {
      const job = { propertyAddress: "1 Drying St, Brisbane QLD" };
      const report = await prisma.report.create({
        data: { ...job, userId: user.id, title: `${S} ${tag}`, clientName: "Client", hazardType: "WATER", insuranceType: "Building" },
      });
      const { id: inspectionId } = await prisma.inspection.create({
        data: { ...job, userId: user.id, reportId: report.id, inspectionNumber: `${S}-${tag}`, propertyPostcode: "4000" },
      });
      const timber = { inspectionId, location: "Hall", surfaceType: "timber", depth: "Surface" };
      await prisma.moistureReading.createMany({
        data: [
          { ...timber, moistureLevel: 10 },
          { ...timber, moistureLevel: 33, unit, invalidatedAt: new Date() },
        ],
      });
      const found = await prisma.report.findUniqueOrThrow({ where: { id: report.id }, select: CLIENT_REPORT_SELECT });
      return toClientReportView(found).moistureReadings.map((r) => [r.moistureLevel, r.status]);
    };
    for (const unit of ["WME", "wme", "% mc", "PERCENT_MC"]) expect(await statusWith(unit, unit), unit).toEqual([[10, "—"]]);
    for (const unit of [null, "RH", "%"]) expect(await statusWith(String(unit), unit), String(unit)).toEqual([[10, "WITHIN GOAL"]]);
  });
});
