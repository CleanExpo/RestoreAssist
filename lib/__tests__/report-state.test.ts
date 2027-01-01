import { describe, expect, it } from "vitest";
import { reportState } from "@/lib/report-state";

describe("reportState", () => {
  it.each([
    ["1 Victoria Street, Brisbane QLD 4000", null, "AU", "QLD"],
    ["5 Wattle Street, Hobart TAS 7000", null, "AU", "TAS"],
    ["5 Wattle Street, Hobart", "7000", "AU", "TAS"],
    ["12 Queensland Ave, Perth, Western Australia 6000, Australia", null, "AU", "WA"],
    ["1 Victoria Street, Brisbane 4000", null, null, "QLD"],
    ["3 Queen Street, Auckland 1010", "1010", "NZ", null],
    ["9 Unknown Road", null, "AU", null],
    ["4 Station Street, Mount Victoria 2786", null, "AU", "NSW"],
    ["4 Station Street, Victoria", null, "AU", "VIC"],
    ["4 Station Street, Mt Victoria", "2786", "AU", "NSW"],
    ["4 Station Street, Mount Victoria", null, "AU", null],
    ["4 Station Street, Mount Victoria, Victoria", null, "AU", "VIC"],
    ["1 Collins Street, Melbourne Victoria 2000", null, "AU", "VIC"],
    ["1 Collins Street, Melbourne VIC 2000", null, "AU", "VIC"],
    ["1 Queen Street, Brisbane QLD 4000 AU", null, "AU", "QLD"],
    ["1 Queen Street, Brisbane 4000 AU", null, "AU", "QLD"],
    ["1 Hay Street, Perth, Western  Australia", null, "AU", "WA"],
    ["1 King William Street, Adelaide, South Australia 5000, AUS", null, "AU", "SA"],
    ["2 Kent Terrace, Mount Victoria 6011", "6011", "NZ", null],
    // The address wins over a postcode left behind by an earlier address.
    ["1 Collins Street, Melbourne, Victoria", "2000", "AU", "VIC"],
    ["1 Collins Street, Melbourne, Victoria 3000", "2000", "AU", "VIC"],
    ["1 Queen Street, Brisbane, Queensland", "2000", "AU", "QLD"],
    ["1 Queen Street, Brisbane 4000", "2000", "AU", "QLD"],
    [null, null, "AU", null],
  ])("puts %s (%s, %s) in %s", (propertyAddress, propertyPostcode, country, state) => {
    expect(reportState({ propertyAddress, propertyPostcode, country })).toBe(state);
  });
});
