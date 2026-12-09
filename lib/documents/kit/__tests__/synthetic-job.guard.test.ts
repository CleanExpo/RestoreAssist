import { describe, expect, it } from "vitest";
import { SYNTHETIC_JOB, findNonSyntheticValues } from "../testing/synthetic-job";

describe("RA-9029 synthetic fixture guard (AC-9)", () => {
  it("the shipped sample job holds only allow-listed names, emails, phones and addresses", () => {
    expect(findNonSyntheticValues(SYNTHETIC_JOB)).toEqual([]);
  });

  it("catches a planted name, by path and kind, without echoing the value", () => {
    const planted = { ...SYNTHETIC_JOB, clientName: "Planted Person" };
    const findings = findNonSyntheticValues(planted);
    expect(findings).toEqual([{ path: "$.clientName", kind: "name" }]);
    expect(JSON.stringify(findings)).not.toContain("Planted Person");
  });

  it("checks strings nested in an object under a sensitive key, not only direct values", () => {
    const planted = { ...SYNTHETIC_JOB, clientName: { first: "Planted", last: "Person" } };
    expect(findNonSyntheticValues(planted)).toEqual([
      { path: "$.clientName.first", kind: "name" },
      { path: "$.clientName.last", kind: "name" },
    ]);
    const deeper = { owner: { contact: { email: "x@real-domain.test" } }, people: [{ fullName: "Riley Placeholder" }] };
    expect(findNonSyntheticValues(deeper)).toEqual([{ path: "$.owner.contact.email", kind: "email" }]);
  });

  it("catches a planted email, phone and address, including inside nested arrays", () => {
    const planted = {
      ...SYNTHETIC_JOB,
      clientEmail: "someone@real-domain.test",
      businessPhone: "0412 345 678",
      contacts: [{ propertyAddress: "99 Other Road, Elsewhere QLD 4000" }],
    };
    expect(findNonSyntheticValues(planted)).toEqual([
      { path: "$.businessPhone", kind: "phone" },
      { path: "$.clientEmail", kind: "email" },
      { path: "$.contacts[0].propertyAddress", kind: "address" },
    ]);
  });
});
