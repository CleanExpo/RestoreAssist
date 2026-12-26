import { describe, expect, it } from "vitest";
import { toClientPortalReportDetail } from "../client-safe-report";

const now = new Date("2026-12-27T00:00:00.000Z");
const detail = (approvalType: string, amount: number | null, country: string | null) =>
  toClientPortalReportDetail({
    id: "r_1",
    title: "Report",
    status: "DRAFT",
    propertyAddress: "12 Example Street",
    hazardType: "Water",
    createdAt: now,
    updatedAt: now,
    completionDate: null,
    client: null,
    user: {
      name: "Mary",
      businessName: null,
      businessPhone: null,
      businessEmail: null,
      organization: country === null ? null : { country },
    },
    approvals: [
      {
        id: "ap_1",
        approvalType,
        amount,
        status: "PENDING",
        requestedAt: now,
        respondedAt: null,
        clientComments: null,
      },
    ],
  });

describe("what a client is shown of the price", () => {
  it.each(["AU", "NZ", null])("shows the total asked for (%s)", (country) => {
    expect(detail("COST_ESTIMATE", 2677.14, country).approvals[0].price).toEqual({
      totalCents: 267714,
      totalText: "$2,677.14",
    });
  });

  it("shows no price where none was asked", () => {
    expect(detail("COST_ESTIMATE", null, "AU").approvals[0].price).toBeNull();
    expect(detail("SCOPE_OF_WORK", 2677.14, "AU").approvals[0].price).toBeNull();
  });

  it("sends the total and nothing else about the price or the business", () => {
    const sent = detail("COST_ESTIMATE", 2677.14, "NZ");
    expect(sent.approvals[0]).not.toHaveProperty("amount");
    expect(sent.user).not.toHaveProperty("organization");
  });
});
