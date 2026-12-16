import { describe, expect, it } from "vitest";
import {
  buildClientPortalInviteEmailHtml,
  clientPortalInviteSubject,
} from "../client-portal-invite-email";

describe("client-portal-invite-email", () => {
  it("builds contractor-branded subject and escaped HTML", () => {
    expect(clientPortalInviteSubject("Acme Resto")).toBe(
      "Acme Resto — your secure job page",
    );
    const html = buildClientPortalInviteEmailHtml({
      url: "https://app.test/portal/abc<script>",
      contractorName: "Acme & Co",
      businessPhone: "07 5555 1234",
      expiresAt: new Date("2026-01-01T14:00:00Z"),
      clientName: "Sam <test>",
      inspectionNumber: "RA-1",
      propertyAddress: "1 Main St",
    });
    expect(html).toContain("Questions? Call Acme &amp; Co on 07 5555 1234.");
    expect(html).toContain("This link works until 02/01/2026.");
    expect(html).toContain("Open your job page");
    expect(html).toContain("You do not need to create an account.");
    expect(html).not.toContain("<script>");
    expect(html).toContain("Sam &lt;test&gt;");
    expect(html).toContain("https://app.test/portal/abc&lt;script&gt;");
  });
});
