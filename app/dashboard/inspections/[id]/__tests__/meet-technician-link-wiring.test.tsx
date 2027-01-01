import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// The job page is too large to render in a unit test, so this guards the wiring:
// both homeowner links sit side by side, and the technician link button starts
// fresh for each job so one job's link is never shown on another.
it("the job page offers the technician link beside the client portal link", () => {
  const page = readFileSync(join(process.cwd(), "app/dashboard/inspections/[id]/page.tsx"), "utf8");
  expect(page).toMatch(
    /<ClientPortalLinkButton[^>]*moneyWithheld=\{moneyWithheld\}[^>]*\/>\s*<MeetTechnicianLinkButton\s+key=\{inspection\.id\}\s+inspectionId=\{inspection\.id\}\s*\/>/,
  );
});
