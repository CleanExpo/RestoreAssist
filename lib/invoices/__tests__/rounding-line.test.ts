import { describe, expect, it } from "vitest";
import { roundingLines } from "../rounding-line";

describe("roundingLines (RA-7650)", () => {
  it("puts an odd cent the GST rule cannot reach on a second, GST-free line", () => {
    // At 10%, no single line comes to 5c: 4c stays 4c and 5c becomes 6c.
    const lines = roundingLines(5, 10);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ unitPrice: 5, gstRate: 10, total: 6 });
    expect(lines[1]).toMatchObject({ unitPrice: -1, gstRate: 0, total: -1 });
  });

  it.each([10, 15])(
    "adds up to every difference from -500c to 500c at %i per cent GST",
    (rate) => {
      for (let cents = -500; cents <= 500; cents += 1) {
        const total = roundingLines(cents, rate).reduce(
          (sum, line) => sum + line.total,
          0,
        );
        expect(total, `${cents}c`).toBe(cents);
      }
    },
  );
});
