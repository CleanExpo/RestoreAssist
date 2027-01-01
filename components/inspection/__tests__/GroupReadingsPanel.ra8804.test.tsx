// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { GroupReadingsPanel } from "../GroupReadingsPanel";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("the figures are those of the readings still ticked", async () => {
  vi.stubGlobal("fetch", async () =>
    Response.json({ groups: [{ name: "Hall", locations: ["Hall"], readingIds: ["a", "b"] }], unsortedReadingIds: [] }),
  );
  render(
    <GroupReadingsPanel
      inspectionId="job-1"
      readings={[
        { id: "a", location: "Hall wall", moistureLevel: 40, unit: "PERCENT_MC" },
        { id: "b", location: "Hall floor", moistureLevel: 10, unit: "PERCENT_MC" },
      ]}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: /Auto-group/ }));
  await screen.findByText("avg 25.0% MC");
  screen.getByText("1 elevated");

  fireEvent.click(screen.getByRole("checkbox", { name: "Hall wall · 40% MC" }));
  await screen.findByText("avg 10.0% MC");
  expect(screen.queryByText(/elevated/)).toBeNull();
});
