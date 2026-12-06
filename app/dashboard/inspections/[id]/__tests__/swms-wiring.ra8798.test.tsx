import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// RA-8798: the job page is ~3,900 lines and not rendered in unit tests, so
// this guards that the page mounts the SWMS panel for the open job. The
// panel's behaviour is tested on the component.
const source = readFileSync(
  join(process.cwd(), "app/dashboard/inspections/[id]/page.tsx"),
  "utf8",
);

describe("RA-8798 job page wiring", () => {
  it("imports the SWMS panel", () => {
    expect(source).toMatch(
      /import \{ SwmsPanel \} from "@\/components\/inspection\/SwmsPanel";/,
    );
  });

  it("mounts it for this job, straight after the make-safe list", () => {
    expect(source).toMatch(
      /<MakeSafeChecklist inspectionId=\{inspection\.id\} autoSave \/>[\s\S]{0,700}<SwmsPanel inspectionId=\{inspection\.id\} \/>/,
    );
  });
});
