// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { trialSignupPath } from "@/lib/agent/trial-link";
import { ReportCheck } from "../report-check/ReportCheck";

afterEach(cleanup);

function answer(...choices: string[]) {
  const groups = screen.getAllByRole("group");
  choices.forEach((name, index) =>
    fireEvent.click(within(groups[index]).getByRole("radio", { name })),
  );
}

describe("Report check", () => {
  it("waits for every answer and offers a repeat check for a documented job", () => {
    render(<ReportCheck />);
    answer("Yes", "Yes");
    expect(screen.getByRole("status").textContent).toContain("2 of 3");
    expect(screen.queryByRole("link")).toBeNull();
    answer("Yes", "Yes", "Yes");
    expect(screen.getByRole("status").textContent).toContain("second technician");
    const trial = screen.getByRole("link", { name: /free trial/i });
    const url = new URL((trial as HTMLAnchorElement).href);
    expect(url.pathname).toBe("/start");
    expect(trialSignupPath(url.searchParams)).toBe("/signup?ref=report_check");
    expect(screen.getAllByRole("link")).toHaveLength(1);
  });

  it("matches the missing evidence and only suggests learning for an explicit gap", () => {
    render(<ReportCheck />);
    answer("Yes", "Missing", "Yes");
    expect(screen.getByRole("status").textContent).toContain("inaccessible");
    expect(screen.queryByText(/CARSI/)).toBeNull();
    answer("Need help", "Yes", "Missing");
    const result = screen.getByRole("status").textContent;
    expect(result).toContain("meter");
    expect(result).toContain("owner");
    expect(result).not.toContain("inaccessible");
    const learning = screen.getByRole("link", { name: /CARSI/ });
    expect(learning.getAttribute("href")).toBe(
      "https://carsi.com.au/pathways?utm_source=restoreassist&utm_medium=referral&utm_campaign=perspective_to_purchase&utm_content=report_proof",
    );
    fireEvent.click(screen.getByRole("button", { name: /start again/i }));
    expect(screen.queryAllByRole("radio", { checked: true })).toHaveLength(0);
    expect(screen.queryByRole("link")).toBeNull();
    expect(document.activeElement).toBe(screen.getAllByRole("radio")[0]);
  });

  it("uses the new pathway only after activation and sends no answers", () => {
    render(<ReportCheck pathwayLive />);
    answer("Yes", "Need help", "Yes");
    const link = screen.getByRole("link", { name: /CARSI/ }) as HTMLAnchorElement;
    const first = link.href;
    expect(new URL(first).pathname).toBe("/pathway");
    answer("Missing", "Missing", "Need help");
    expect(link.href).toBe(first);
    expect(link.getAttribute("referrerpolicy")).toBe("no-referrer");
  });
});
