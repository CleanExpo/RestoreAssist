import { describe, expect, it } from "vitest";
import { resolveClientRecipient } from "../client-recipient";

const a = { id: "a", email: "report@example.test" };
const b = { id: "b", email: "job@example.test" };

describe("resolveClientRecipient", () => {
  it("prefers the report's client", () => {
    expect(
      resolveClientRecipient({ reportContactDetails: null, reportClient: a, inspectionClient: b }),
    ).toEqual({ client: a, email: "report@example.test" });
  });

  it("falls back to the job's client when the report has none", () => {
    expect(
      resolveClientRecipient({ reportContactDetails: null, reportClient: null, inspectionClient: b }),
    ).toEqual({ client: b, email: "job@example.test" });
  });

  it("never sends to the job's client when the report's client has no address", () => {
    for (const email of ["   ", "", null]) {
      expect(
        resolveClientRecipient({ reportContactDetails: null,
          reportClient: { id: "c", email },
          inspectionClient: b,
        }),
      ).toBeNull();
    }
  });

  it("trims the address", () => {
    expect(
      resolveClientRecipient({ reportContactDetails: null,
        reportClient: { id: "d", email: " x@example.test " },
      })?.email,
    ).toBe("x@example.test");
  });

  it("returns null when nobody has an address", () => {
    expect(
      resolveClientRecipient({ reportContactDetails: null,
        reportClient: { id: "e", email: null },
        inspectionClient: null,
      }),
    ).toBeNull();
  });

  it.each(["Someone, other@example.test", "email=other@example.test", "a/b@example.test", "x&#x27;job@example.test", "x&amp;#x27;job@example.test"])(
    "never sends a report written for %j to the job's client",
    (reportContactDetails) => {
      expect(resolveClientRecipient({ inspectionClient: b, reportContactDetails })).toBeNull();
    },
  );

  it("has no recipient when the report names the job's client and somebody else", () => {
    const reportContactDetails = "job@example.test, other@example.test";
    expect(resolveClientRecipient({ inspectionClient: b, reportContactDetails })).toBeNull();
  });

  it.each(["o&#X27;job@example.test", "o&apos;job@example.test"])("has no recipient when a code hides the address in %j", (reportContactDetails) => {
    expect(resolveClientRecipient({ inspectionClient: b, reportContactDetails })).toBeNull();
  });

  it.each(["0400 111 222", "Job@example.test, 0400 111 222", "job@example.test JOB@example.test"])("uses the job's client for %j", (reportContactDetails) => {
    expect(resolveClientRecipient({ inspectionClient: b, reportContactDetails })?.email).toBe("job@example.test");
  });
});
