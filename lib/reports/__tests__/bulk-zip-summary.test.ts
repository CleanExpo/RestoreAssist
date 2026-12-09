import { describe, expect, it } from "vitest";
import {
  BULK_ZIP_SUMMARY_HEADER,
  bulkZipMissingCount,
  bulkZipResultMessage,
  encodeBulkZipSummary,
  readBulkZipSummary,
  type BulkZipSummary,
} from "@/lib/reports/bulk-zip-summary";

const headersWith = (value: string | null) => ({
  get: (name: string) => (name === BULK_ZIP_SUMMARY_HEADER ? value : null),
});

const partial: BulkZipSummary = {
  requested: 25,
  included: 22,
  failed: [
    { label: "R-2 (O'Brien & Söhne)", reason: "the PDF could not be generated" },
    { label: "R-3 (Acme)", reason: "the report no longer exists" },
  ],
  notAvailable: 1,
};

describe("bulk ZIP summary (RA-8773 criterion 4)", () => {
  it("survives the header: plain ASCII out, the same summary back", () => {
    const encoded = encodeBulkZipSummary(partial);
    expect(encoded).toMatch(/^[\x21-\x7e]+$/);
    expect(readBulkZipSummary(headersWith(encoded))).toEqual(partial);
    // Through a real Headers object too.
    const real = new Headers({ [BULK_ZIP_SUMMARY_HEADER]: encoded });
    expect(readBulkZipSummary(real)).toEqual(partial);
  });

  it("counts failed and unavailable reports as missing", () => {
    expect(bulkZipMissingCount(partial)).toBe(3);
  });

  it.each([
    ["no header", null],
    ["not JSON", "%7Bnope"],
    ["bad percent-encoding", "%E0%A4%A"],
    ["a JSON string", encodeURIComponent('"x"')],
    ["a missing count", encodeURIComponent('{"requested":1,"failed":[],"notAvailable":0}')],
    ["a negative count", encodeURIComponent('{"requested":1,"included":-1,"failed":[],"notAvailable":0}')],
    ["failed is not a list", encodeURIComponent('{"requested":1,"included":1,"failed":"x","notAvailable":0}')],
    ["a failed row without a reason", encodeURIComponent('{"requested":1,"included":0,"failed":[{"label":"R"}],"notAvailable":0}')],
  ])("reads %s as no summary", (_name, value) => {
    expect(readBulkZipSummary(headersWith(value))).toBeNull();
  });
});

describe("the sentence on the Reports page counts what was received (RA-8773 criterion 4)", () => {
  it("a complete ZIP", () => {
    expect(
      bulkZipResultMessage({ requested: 3, included: 3, failed: [], notAvailable: 0 }),
    ).toEqual({ complete: true, message: "Downloaded 3 reports as ZIP." });
    expect(
      bulkZipResultMessage({ requested: 1, included: 1, failed: [], notAvailable: 0 }),
    ).toEqual({ complete: true, message: "Downloaded 1 report as ZIP." });
  });

  it("a partial ZIP says how many arrived and where the list is", () => {
    expect(bulkZipResultMessage(partial)).toEqual({
      complete: false,
      message:
        "Downloaded 22 of 25 reports. 3 could not be included: see MISSING-REPORTS.txt inside the ZIP.",
    });
  });

  it("never claims a count the server did not give", () => {
    const result = bulkZipResultMessage(null);
    expect(result.complete).toBe(false);
    expect(result.message).not.toMatch(/\d/);
  });
});
