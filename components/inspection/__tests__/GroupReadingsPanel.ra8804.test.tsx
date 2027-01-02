// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { GroupReadingsPanel, type MoistureReadingLite } from "../GroupReadingsPanel";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const openGroups = async (loaded: MoistureReadingLite[], saved: MoistureReadingLite[]) => {
  vi.stubGlobal("fetch", async () =>
    Response.json({
      groups: [{ name: "Hall", locations: ["Hall"], readingIds: saved.map((r) => r.id) }],
      unsortedReadingIds: [],
      readings: saved,
    }),
  );
  render(<GroupReadingsPanel inspectionId="job-1" readings={loaded} />);
  fireEvent.click(screen.getByRole("button", { name: /Auto-group/ }));
};

it("the figures are those of the readings still ticked", async () => {
  const rows = [
    { id: "a", location: "Hall wall", moistureLevel: 40, unit: "PERCENT_MC" },
    { id: "b", location: "Hall floor", moistureLevel: 10, unit: "PERCENT_MC" },
  ];
  await openGroups(rows, rows);
  await screen.findByText("avg 25.0% MC");
  screen.getByText("1 elevated");

  fireEvent.click(screen.getByRole("checkbox", { name: "Hall wall · 40% MC" }));
  await screen.findByText("avg 10.0% MC");
  expect(screen.queryByText(/elevated/)).toBeNull();
});

it("a reading saved since the page loaded is shown and counted, on its own scale", async () => {
  const old = { id: "a", location: "Hall wall", moistureLevel: 2, unit: "PERCENT_MC" };
  await openGroups([old], [
    old,
    { id: "b", location: "Hall floor", moistureLevel: 40, unit: "PERCENT_MC" },
    { id: "c", location: "Hall skirting", moistureLevel: 28, unit: "WME" },
  ]);
  await screen.findByText("avg 28.0% WME and 21.0% MC");
  screen.getByText("1 elevated");
  screen.getByRole("checkbox", { name: "Hall floor · 40% MC" });
});
