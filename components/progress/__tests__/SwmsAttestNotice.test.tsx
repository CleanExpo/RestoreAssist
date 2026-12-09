// @vitest-environment jsdom
/**
 * RA-8798: the Claims page notice that explains the "Attest stabilisation"
 * refusal and links to the job's SWMS panel.
 */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { SwmsAttestNotice } from "../SwmsAttestNotice";
import { SWMS_PANEL_ANCHOR, swmsPanelHref } from "@/lib/swms/panel-anchor";

afterEach(cleanup);

describe("SwmsAttestNotice", () => {
  it("no SWMS yet: says so and links to the job's SWMS panel", () => {
    render(<SwmsAttestNotice inspectionId="job 1" hasDraft={false} />);
    expect(screen.getByRole("status").textContent).toContain("needs a signed SWMS");
    expect(screen.getByRole("status").textContent).toContain("This job has no SWMS yet.");
    const link = screen.getByRole("link") as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe("/dashboard/inspections/job%201#swms");
    expect(link.textContent).toBe("Open the job to create and sign its SWMS");
  });

  it("SWMS not signed: says so and links to sign it", () => {
    render(<SwmsAttestNotice inspectionId="job-2" hasDraft />);
    expect(screen.getByRole("status").textContent).toContain(
      "This job's SWMS has not been signed yet.",
    );
    const link = screen.getByRole("link") as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe("/dashboard/inspections/job-2#swms");
    expect(link.textContent).toBe("Open the job's SWMS to sign it");
  });

  it("the link and the panel share one anchor", () => {
    expect(SWMS_PANEL_ANCHOR).toBe("swms");
    expect(swmsPanelHref("abc")).toBe(`/dashboard/inspections/abc#${SWMS_PANEL_ANCHOR}`);
  });
});
