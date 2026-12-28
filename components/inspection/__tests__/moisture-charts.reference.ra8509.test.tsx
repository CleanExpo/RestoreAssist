// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cloneElement, isValidElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

// jsdom has no layout, so ResponsiveContainer would draw nothing. Give the
// chart a fixed size so its goal lines render.
vi.mock("recharts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("recharts")>();
  return {
    ...actual,
    ResponsiveContainer: ({ children }: { children: ReactNode }) => (
      <div style={{ width: 800, height: 300 }}>
        {isValidElement(children)
          ? cloneElement(children as React.ReactElement<{ width: number; height: number }>, {
              width: 800,
              height: 300,
            })
          : children}
      </div>
    ),
  };
});

import MoistureTrendChart from "@/components/inspection/MoistureTrendChart";
import DryingProgressChart from "@/components/inspection/DryingProgressChart";
import MoistureMappingCanvas from "@/components/inspection/MoistureMappingCanvas";
import { dryingDayNumber } from "@/lib/drying/day-number";
import { DRYING_GOAL_BASIS_SHORT, STATUS_COLORS } from "@/lib/iicrc-dry-standards";

afterEach(cleanup);

// RA-8509. Timber guide: dry at 19%. The job's reference reading from
// unaffected timber in the same building: 12%. A 14% timber reading is at or
// below the guide but still above the job's own drying goal.
const REFERENCES = { timber: 12 };

const trendReadings = [
  { id: "t1", location: "Hall floor", surfaceType: "timber", moistureLevel: 22, recordedAt: "2026-11-18T09:00:00Z" },
  { id: "t2", location: "Hall floor", surfaceType: "timber", moistureLevel: 14, recordedAt: "2026-11-20T09:00:00Z" },
];

describe("MoistureTrendChart (RA-8509)", () => {
  it("judges the latest reading against the reference reading and draws the reference line", () => {
    const { container } = render(
      <MoistureTrendChart readings={trendReadings} references={REFERENCES} />,
    );
    expect(screen.getByText(/1 location above\s+their drying goal/)).toBeInTheDocument();
    expect(screen.getByText("Caution")).toBeInTheDocument();
    expect(screen.queryByText(/At or below guide/)).not.toBeInTheDocument();
    expect(container.textContent).toContain("Reference timber ≤12%");
    expect(container.textContent).not.toContain("Guide ≤19%");
  });

  it("clean twin: with no reference reading it keeps the guide line and wording", () => {
    const { container } = render(<MoistureTrendChart readings={trendReadings} />);
    expect(screen.getByText(/At or below guide/)).toBeInTheDocument();
    expect(container.textContent).toContain("Guide ≤19%");
    expect(container.textContent).not.toContain("Reference timber");
  });
});

it("the trend chart judges mixed materials each by its own guide, with no shared line", () => {
  const { container } = render(
    <MoistureTrendChart
      readings={[
        { ...trendReadings[1], id: "a" },
        { ...trendReadings[1], id: "b", location: "Lounge wall", surfaceType: "Drywall", moistureLevel: 8 },
      ]}
    />,
  );
  expect(screen.getByText(/1 location above/)).toBeInTheDocument();
  expect(container.textContent).toContain("Lounge wall (guide ≤1.5%)");
  expect(container.textContent).not.toContain("Guide ≤19%");
});

it("the trend chart dates a visit where the business works", () => {
  // 08:00 on 2 November in Brisbane; still 1 November in Los Angeles.
  const readings = [{ ...trendReadings[0], recordedAt: "2026-11-01T22:00:00Z" }];
  for (const [timeZone, day] of [["Australia/Brisbane", "2 Nov"], ["America/Los_Angeles", "1 Nov"]]) {
    const { container, unmount } = render(<MoistureTrendChart readings={readings} timeZone={timeZone} />);
    expect(container.textContent).toMatch(new RegExp(`(^|\\D)${day}`));
    unmount();
  }
});

it("days without a visit still count, across a month and a year end", () => {
  expect(dryingDayNumber("2026-11-01", "2026-11-01")).toBe(1);
  expect(dryingDayNumber("2026-11-03", "2026-11-01")).toBe(3);
  expect(dryingDayNumber("2027-01-01", "2026-12-31")).toBe(2);
});

it("the progress chart's table names the material that was recorded", () => {
  render(<DryingProgressChart readings={progressReadings.map((r) => ({ ...r, surfaceType: "Plywood" }))} />);
  expect(screen.getByRole("cell", { name: "Plywood" })).toBeInTheDocument();
});

it("the progress chart draws no shared line across materials with different guides", () => {
  const { container } = render(
    <DryingProgressChart
      readings={[
        { ...progressReadings[0], id: "a" },
        { ...progressReadings[1], id: "b", location: "Lounge wall", surfaceType: "Drywall", moistureLevel: 8 },
      ]}
    />,
  );
  expect(container.textContent).toContain("Guide: each material's own");
  expect(container.textContent).not.toContain("Guide ≤");
});

it("both charts count the wetter of two readings taken at the same time", () => {
  const at = "2026-11-20T09:00:00Z";
  const pair = [10, 30].map((moistureLevel, i) => ({ ...progressReadings[0], id: `s${i}`, recordedAt: at, moistureLevel }));
  for (const readings of [pair, [...pair].reverse()]) {
    const trend = render(<MoistureTrendChart readings={readings} references={REFERENCES} />);
    expect(screen.getByText(/1 location above/)).toBeInTheDocument();
    trend.unmount();
    const progress = render(<DryingProgressChart readings={readings} references={REFERENCES} />);
    expect(screen.getByRole("row", { name: /Hall floor/ })).toHaveTextContent("30%");
    progress.unmount();
  }
});

it("the progress chart keeps one line for a point whose material was typed two ways", () => {
  render(
    <DryingProgressChart
      readings={[
        { ...progressReadings[0], point: "Hall floor", surfaceType: "Drywall" },
        { ...progressReadings[1], point: "Hall floor", surfaceType: "Gyprock", moistureLevel: 1 },
      ]}
    />,
  );
  expect(screen.getAllByRole("row", { name: /Hall floor/ })).toHaveLength(1);
  expect(screen.getByText(/1 location dry/)).toBeInTheDocument();
  expect(screen.queryByText(/still wet/)).not.toBeInTheDocument();
});

it("both charts judge a reading by the goal the report gives it", () => {
  // The job's own goal for timber is 9%, well under the guide's 19%.
  const withGoal = <T extends object>(rows: T[]) => rows.map((r) => ({ ...r, target: 9 }));
  const trend = render(<MoistureTrendChart readings={withGoal(trendReadings)} />);
  expect(trend.container.textContent).toContain("Hall floor (guide ≤9%)");
  expect(trend.container.textContent).toContain("Guide ≤9%");
  trend.unmount();
  const progress = render(<DryingProgressChart readings={withGoal(progressReadings)} />);
  const line = screen.getByRole("row", { name: /Hall floor/ });
  expect(line).toHaveTextContent("≤9%");
  expect(line).toHaveTextContent("Drying");
  expect(progress.container.textContent).toContain("Guide ≤9%");
  expect(progress.container.textContent).not.toContain("≤19%");
  progress.unmount();
  // A reference reading still wins over it.
  render(<MoistureTrendChart readings={withGoal(trendReadings)} references={REFERENCES} />);
  expect(screen.getByText(/Hall floor \(reference ≤12%\)/)).toBeInTheDocument();
});

const progressReadings = [
  { id: "p1", location: "Hall floor", surfaceType: "timber", moistureLevel: 22, depth: "Surface", recordedAt: "2026-11-18T09:00:00Z" },
  { id: "p2", location: "Hall floor", surfaceType: "timber", moistureLevel: 14, depth: "Surface", recordedAt: "2026-11-20T09:00:00Z" },
];

describe("DryingProgressChart (RA-8509)", () => {
  it("uses the reference reading for the target, status and goal line", () => {
    const { container } = render(
      <DryingProgressChart readings={progressReadings} references={REFERENCES} />,
    );
    const row = screen.getByRole("row", { name: /Hall floor/ });
    expect(row).toHaveTextContent("≤12%");
    expect(row).toHaveTextContent("(reference)");
    expect(row).toHaveTextContent("Drying");
    expect(container.textContent).toContain("Reference timber ≤12%");
    expect(container.textContent).not.toContain("Guide ≤19%");
  });

  it("clean twin: with no reference reading it shows the guide target and line", () => {
    const { container } = render(<DryingProgressChart readings={progressReadings} />);
    const row = screen.getByRole("row", { name: /Hall floor/ });
    expect(row).toHaveTextContent("≤19%");
    expect(row).toHaveTextContent("(guide)");
    expect(row).toHaveTextContent("Dry");
    expect(container.textContent).toContain("Guide ≤19%");
  });
});

const mapReadings = [
  { id: "m1", location: "Hall floor", surfaceType: "timber", moistureLevel: 14, depth: "Surface", notes: null },
];

/** Unaffected timber in the same building, read at 12%. */
const mapReference = { id: "ref", location: "Study", surfaceType: "timber", moistureLevel: 12, depth: "Surface", notes: null, isBaseline: true };

function readingBadge() {
  return screen.getByText("14%", { selector: "span" });
}

describe("MoistureMappingCanvas (RA-8509)", () => {
  it("colours a reading against its material's reference reading", () => {
    render(<MoistureMappingCanvas readings={[...mapReadings, mapReference]} />);
    expect(readingBadge()).toHaveStyle({ backgroundColor: STATUS_COLORS.drying.dot });
    expect(screen.getByText(DRYING_GOAL_BASIS_SHORT)).toBeInTheDocument();
  });

  it("labels the selected reading against the reference", () => {
    render(
      <MoistureMappingCanvas
        readings={[...mapReadings, mapReference]}
        initialPoints={[{ id: "m1", x: 100, y: 100, reading: mapReadings[0] }]}
      />,
    );
    fireEvent.click(screen.getByTestId("moisture-marker-m1"));
    expect(screen.getByText("Above goal (reference ≤12%)")).toBeInTheDocument();
  });

  it("clean twin: with no reference reading it colours and labels against the guide", () => {
    render(
      <MoistureMappingCanvas
        readings={mapReadings}
        initialPoints={[{ id: "m1", x: 100, y: 100, reading: mapReadings[0] }]}
      />,
    );
    fireEvent.click(screen.getByTestId("moisture-marker-m1"));
    expect(screen.getByText("At goal (guide ≤19%)")).toBeInTheDocument();
    expect(screen.queryByText(DRYING_GOAL_BASIS_SHORT)).not.toBeInTheDocument();
  });
});

it("the map gives a reference, a withdrawn or a humidity reading no verdict", () => {
  const rows = [
    mapReference,
    { ...mapReadings[0], id: "old", moistureLevel: 30, invalidatedAt: "2026-11-20T09:00:00Z" },
    { ...mapReadings[0], id: "rh", moistureLevel: 80, unit: "RH" },
  ];
  for (const [i, says] of ["Reference reading", "Withdrawn", "Not a moisture reading"].entries()) {
    const reading = rows[i];
    const view = render(<MoistureMappingCanvas readings={rows} initialPoints={[{ id: reading.id, x: 100, y: 100, reading }]} />);
    fireEvent.click(screen.getByTestId(`moisture-marker-${reading.id}`));
    expect(screen.getAllByText(says).length).toBeGreaterThan(0);
    expect(screen.queryByText(/At goal \(|Above goal \(|Wet \(/)).toBeNull();
    view.unmount();
  }
});

describe("two meter scales (RA-8804)", () => {
  const on = (id: string, location: string, unit: string, moistureLevel: number) =>
    ({ id, location, point: location, surfaceType: "Timber", depth: "Surface", unit, moistureLevel, recordedAt: "2026-11-20T09:00:00Z" });
  const both = [on("a", "Hall", "WME", 25), on("b", "Den", "PERCENT_MC", 14)];

  it.each([
    ["trend", MoistureTrendChart],
    ["progress", DryingProgressChart],
  ])("the %s chart says which scale each limit and reading is on", (_name, Chart) => {
    const { container } = render(<Chart readings={both} references={{ "timber (WME)": 10, "timber (% MC)": 15 }} />);
    for (const text of ["Reference Timber (WME) ≤10%", "Reference Timber (% MC) ≤15%", "25% WME", "14% MC"]) {
      expect(container.textContent).toContain(text);
    }
  });

  it.each([
    ["trend", MoistureTrendChart],
    ["progress", DryingProgressChart],
  ])("the %s chart never calls a reading dry when its reference is on the other scale", (_name, Chart) => {
    const { container } = render(<Chart readings={both} references={{ "timber (WME)": 30 }} />);
    expect(screen.getByText("Can't compare")).toBeInTheDocument();
    expect(container.textContent).toMatch(/a matching reference is needed|not yet comparable/);
    expect(container.textContent).not.toMatch(/2 locations dry|All 2\/2/);
  });
});

describe("a material with nothing to hold it to (RA-8804)", () => {
  const at = (id: string, surfaceType: string, moistureLevel: number) =>
    ({ id, location: id, point: id, surfaceType, depth: "Surface", unit: null, moistureLevel, recordedAt: "2026-11-20T09:00:00Z" });

  it.each([
    ["trend", MoistureTrendChart],
    ["progress", DryingProgressChart],
  ])("the %s chart draws no guide line and never calls it dry", (_name, Chart) => {
    const { container } = render(<Chart readings={[at("Hall", "Timber", 10), at("Bath", "Ceramic tile", 2)]} references={{}} />);
    expect(container.textContent).toContain("Some readings need a reference reading first");
    expect(container.textContent).not.toMatch(/Guide ≤|2 locations dry|All 2\/2/);
  });
});
