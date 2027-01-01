import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { determineScopeItems } from "@/lib/nir-scope-determination";
import { CLIENT_REPORT_SELECT } from "../client-report-view";
import { MAX_WORK_ITEMS } from "../work-item-limit";

it("the largest job's scope fits in what the client's pages and PDFs read", () => {
  const unsure = (surfaceType: string) => ({ surfaceType, moistureLevel: 31, unconfirmed: true });
  const items = determineScopeItems({
    category: "1", class: "2", waterSource: "Clean Water",
    // 100 areas is the most one job can hold.
    affectedAreas: Array.from({ length: 100 }, (_, i) => ({
      roomZoneId: `Room ${i + 1}`, affectedSquareFootage: 12, materials: [unsure("Carpet"), unsure("Drywall")],
    })),
  } as Parameters<typeof determineScopeItems>[0]);
  expect(items.length).toBeGreaterThan(200);
  expect(items.length).toBeLessThan(MAX_WORK_ITEMS / 2);
  expect(CLIENT_REPORT_SELECT.inspection.select.scopeItems.take).toBe(MAX_WORK_ITEMS);
  // The other readers build their queries inside the request, so check they use the same limit.
  for (const file of ["lib/reports/render-report-pdf.ts", "app/api/portal/[token]/route.ts", "app/api/portal/[token]/pdf/route.ts"]) {
    const [, query] = /scopeItems: \{([\s\S]{0,250})/.exec(readFileSync(file, "utf8")) ?? [];
    expect(query, file).toContain("take: MAX_WORK_ITEMS");
  }
});
