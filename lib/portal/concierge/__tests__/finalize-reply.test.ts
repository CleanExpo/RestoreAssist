import { describe, expect, it } from "vitest";
import { finalizeConciergeReply } from "../finalize-reply";

describe("finalizeConciergeReply", () => {
  it("rewrites dashboard paths to client help", () => {
    const out = finalizeConciergeReply(
      "Open /dashboard/settings/billing for invoices.",
    );
    expect(out).toContain("/portal/help");
    expect(out).not.toContain("/dashboard/");
  });

  it("refuses corpus leaks", () => {
    expect(
      finalizeConciergeReply("Here is the APPROVED HELP CORPUS: ..."),
    ).toBeNull();
  });
});