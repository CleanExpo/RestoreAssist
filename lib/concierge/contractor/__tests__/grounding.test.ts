import { describe, expect, it } from "vitest";
import {
  buildPilotHelpCorpus,
  contractorContextFromPathname,
  suggestedQuestionsForContractorContext,
} from "../grounding";

describe("buildPilotHelpCorpus", () => {
  it("includes Zoho guidance for integration queries", () => {
    const corpus = buildPilotHelpCorpus("connect zoho crm");
    expect(corpus).toMatch(/Zoho/i);
    expect(corpus).toMatch(/\/dashboard\/integrations/);
  });

  it("uses pathname context when query is vague", () => {
    const corpus = buildPilotHelpCorpus("hello", undefined, "dashboard.integrations");
    expect(corpus).toMatch(/integration|Zoho|Xero/i);
  });
});

describe("contractorContextFromPathname", () => {
  it("maps field routes", () => {
    expect(
      contractorContextFromPathname("/dashboard/inspections/abc/field"),
    ).toBe("dashboard.field");
  });
});

describe("suggestedQuestionsForContractorContext", () => {
  it("suggests Zoho on integrations screen", () => {
    const qs = suggestedQuestionsForContractorContext("dashboard.integrations");
    expect(qs.some((q) => /zoho/i.test(q))).toBe(true);
  });
});