import { describe, expect, it } from "vitest";
import { storageRefBelongsTo } from "../media-binding";

// The signer's own tests (ra-8929-signer-binding.test.ts) cover the other
// refusals. These two rules had no test of their own.
describe("storageRefBelongsTo (RA-8929)", () => {
  const belongs = (path: string) =>
    storageRefBelongsTo({ bucket: "evidence", path }, { inspectionId: "job-1" });

  it("accepts the job's own file", () => {
    expect(belongs("org/job-1/a.jpg")).toBe(true);
  });

  it.each([
    ["a still-encoded step", "org/job-1/%2e%2e/job-2/a.jpg"],
    ["an archive, even one filed under this job's id", "closures/job-1/a.zip"],
  ])("refuses %s", (_name, path) => {
    expect(belongs(path)).toBe(false);
  });
});
