/**
 * @vitest-environment jsdom
 */
// RA-9007: the standards checks are advisory. They show the check and the
// job's citation, and offer nothing to tick, so they cannot gate a step.
import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { StageChecksPanel } from "../stage-checks-panel";

afterEach(cleanup);

const guide = {
  citations: ["AS-IICRC S500:2025 §10.6.3"],
  checks: [
    {
      checkKey: "source_stopped",
      title: "Water source stopped",
      detail: "Find the source and stop it before restoration.",
      citation: "AS-IICRC S500:2025 §12.2.5",
    },
  ],
};

describe("StageChecksPanel", () => {
  it("shows each check with its citation and nothing to tick", () => {
    render(<StageChecksPanel guide={guide} />);
    expect(
      screen.getByRole("heading", { name: "Standards checks (advisory)" }),
    ).toBeTruthy();
    expect(screen.getByText("Water source stopped")).toBeTruthy();
    expect(screen.getByText("AS-IICRC S500:2025 §12.2.5")).toBeTruthy();
    expect(
      screen.getByText("Step reference: AS-IICRC S500:2025 §10.6.3"),
    ).toBeTruthy();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("renders nothing without a guide or with nothing in it", () => {
    const { container: none } = render(<StageChecksPanel guide={null} />);
    expect(none.innerHTML).toBe("");
    cleanup();
    const { container: empty } = render(
      <StageChecksPanel guide={{ citations: [], checks: [] }} />,
    );
    expect(empty.innerHTML).toBe("");
  });
});
