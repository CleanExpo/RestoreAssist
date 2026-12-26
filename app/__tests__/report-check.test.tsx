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
    expect(trial.getAttribute("href")).toBe("/start?ref=report_check");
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
      "https://carsi.com.au/pathway?utm_source=restoreassist&utm_medium=referral&utm_campaign=perspective_to_purchase&utm_content=report_proof",
    );
    fireEvent.click(screen.getByRole("button", { name: /start again/i }));
    expect(screen.queryAllByRole("radio", { checked: true })).toHaveLength(0);
    expect(screen.queryByRole("link")).toBeNull();
    expect(document.activeElement).toBe(screen.getAllByRole("radio")[0]);
  });

  it("links to the pathway without sending any answers", () => {
    render(<ReportCheck />);
    const choices = ["Yes", "Missing", "Need help"];
    // Changing an answer can unmount the training link. Inspect the current DOM each time.
    for (const reading of choices) {
      for (const limits of choices) {
        for (const next of choices) {
          answer(reading, limits, next);
          const trial = screen.getByRole("link", { name: /free trial/i });
          expect(trial.getAttribute("href")).toBe("/start?ref=report_check");
          expect(trial.getAttribute("referrerpolicy")).toBe("no-referrer");
          const learning = screen.queryByRole("link", { name: /CARSI/ });
          if ([reading, limits, next].includes("Need help")) {
            expect(learning?.getAttribute("href")).toBe(
              "https://carsi.com.au/pathway?utm_source=restoreassist&utm_medium=referral&utm_campaign=perspective_to_purchase&utm_content=report_proof",
            );
            expect(learning?.getAttribute("referrerpolicy")).toBe("no-referrer");
          } else {
            expect(learning).toBeNull();
          }
        }
      }
    }
  });
});

describe("Accessible report check", () => {
  it("keeps the check disabled until the page can record input", async () => {
    const { renderToString } = await import("react-dom/server");
    const container = document.createElement("div");
    document.body.appendChild(container);
    container.innerHTML = renderToString(<ReportCheck />);
    expect(container.querySelectorAll("fieldset[disabled]")).toHaveLength(3);
    container.querySelector("input")!.click();
    expect(container.querySelector("input:checked")).toBeNull();
    render(<ReportCheck />, { container, hydrate: true });
    expect(container.querySelectorAll("fieldset[disabled]")).toHaveLength(0);
    answer("Need help", "Missing", "Yes");
    expect(screen.getByRole("status").textContent).toContain("3 of 3");
    fireEvent.click(screen.getByRole("button", { name: /start again/i }));
    expect(screen.queryAllByRole("radio", { checked: true })).toHaveLength(0);
  });

  it("announces training changes", () => {
    render(<ReportCheck />);
    answer("Missing", "Yes", "Yes");
    expect(screen.getByRole("status").textContent).not.toContain("CARSI");
    answer("Need help");
    expect(screen.getByRole("status").textContent).toContain("CARSI");
    answer("Missing");
    expect(screen.getByRole("status").textContent).not.toContain("CARSI");
  });
});
