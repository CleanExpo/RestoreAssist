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

function readingBadge() {
  return screen.getByText("14%", { selector: "span" });
}

describe("MoistureMappingCanvas (RA-8509)", () => {
  it("colours a reading against its material's reference reading", () => {
    render(<MoistureMappingCanvas readings={mapReadings} references={REFERENCES} />);
    expect(readingBadge()).toHaveStyle({ backgroundColor: STATUS_COLORS.drying.dot });
    expect(screen.getByText(DRYING_GOAL_BASIS_SHORT)).toBeInTheDocument();
  });

  it("labels the selected reading against the reference", () => {
    render(
      <MoistureMappingCanvas
        readings={mapReadings}
        references={REFERENCES}
        initialPoints={[{ id: "m1", x: 100, y: 100, reading: mapReadings[0] }]}
      />,
    );
    fireEvent.click(screen.getByTestId("moisture-marker-m1"));
    expect(screen.getByText("Drying (above reference 12%)")).toBeInTheDocument();
  });

  it("clean twin: with no reference reading it colours and labels against the guide", () => {
    render(
      <MoistureMappingCanvas
        readings={mapReadings}
        initialPoints={[{ id: "m1", x: 100, y: 100, reading: mapReadings[0] }]}
      />,
    );
    fireEvent.click(screen.getByTestId("moisture-marker-m1"));
    expect(screen.getByText("Dry (guide ≤19%)")).toBeInTheDocument();
    expect(screen.queryByText(DRYING_GOAL_BASIS_SHORT)).not.toBeInTheDocument();
  });
});

// RA-9240: both charts judge the reading that stands, never just the newest, and
// never treat humidity or temperature as moisture.
describe.each([
  ["MoistureTrendChart", MoistureTrendChart],
  ["DryingProgressChart", DryingProgressChart],
] as const)("%s judges the standing moisture reading (RA-9240)", (_name, Chart) => {
  const at = (id: string, moistureLevel: number, recordedAt: string, extra: Record<string, unknown> = {}) => ({
    id, location: "Hall floor", surfaceType: "timber", moistureLevel, depth: "Surface", recordedAt,
    unit: null as string | null, ...extra,
  });
  const dryClaims = () => screen.queryAllByText(/^All .* at or below|At or below guide|^Dry$| dry$/);

  it("a later dry reading in the same visit does not hide the wet one", () => {
    render(<Chart readings={[at("w", 30, "2026-11-20T09:00:00Z"), at("d", 10, "2026-11-20T09:20:00Z")]} />);
    expect(screen.getByRole("row", { name: /Hall floor/ })).toHaveTextContent("30%");
    expect(dryClaims()).toEqual([]);
  });

  it("clean twin: two dry readings are dry", () => {
    render(<Chart readings={[at("a", 11, "2026-11-20T09:00:00Z"), at("d", 10, "2026-11-20T09:20:00Z")]} />);
    expect(dryClaims().length).toBeGreaterThan(0);
  });

  it("lists a material with only a humidity reading as not assessed, and claims nothing for it", () => {
    render(
      <Chart
        readings={[
          at("a", 11, "2026-11-20T09:00:00Z"),
          at("d", 10, "2026-11-20T09:20:00Z"),
          at("h", 5, "2026-11-20T09:30:00Z", { location: "Bathroom", unit: "RH" }),
        ]}
      />,
    );
    const row = screen.getByRole("row", { name: /Bathroom/ });
    expect(row).toHaveTextContent("5% RH");
    expect(row).toHaveTextContent("Not assessed");
    expect(row).not.toHaveTextContent("≤");
    expect(screen.queryByText(/^All /)).not.toBeInTheDocument();
  });

  it("shows no chart when nothing recorded is a moisture reading", () => {
    render(
      <Chart
        readings={[
          at("h1", 5, "2026-11-20T09:00:00Z", { unit: "RH" }),
          at("h2", 6, "2026-11-21T09:00:00Z", { unit: "CELSIUS" }),
        ]}
      />,
    );
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(dryClaims()).toEqual([]);
  });

  it("is never looser than the target the report gives the reading", () => {
    render(
      <Chart
        readings={[
          at("a", 16, "2026-11-19T09:00:00Z", { target: 12 }),
          at("d", 15, "2026-11-20T09:20:00Z", { target: 12 }),
        ]}
      />,
    );
    expect(dryClaims()).toEqual([]);
  });
});

describe("MoistureTrendChart keeps two materials in one room apart (RA-9240)", () => {
  it("a dry material does not stand in for a wet one", () => {
    const base = { location: "Hall floor", recordedAt: "2026-11-20T09:00:00Z", unit: null };
    render(
      <MoistureTrendChart
        readings={[
          { ...base, id: "c", surfaceType: "concrete", moistureLevel: 10 },
          { ...base, id: "t", surfaceType: "timber", moistureLevel: 10 },
        ]}
      />,
    );
    expect(screen.getByRole("row", { name: /concrete/ })).toHaveTextContent("Wet");
    expect(screen.getByRole("row", { name: /timber/ })).toHaveTextContent("At or below guide");
    expect(screen.queryByText(/^All /)).not.toBeInTheDocument();
  });
});

describe("MoistureMappingCanvas (RA-9240)", () => {
  it("labels a humidity reading as not assessed, in its own unit", () => {
    const reading = { ...mapReadings[0], moistureLevel: 5, unit: "RH" };
    render(
      <MoistureMappingCanvas
        readings={[reading]}
        initialPoints={[{ id: "m1", x: 100, y: 100, reading }]}
      />,
    );
    fireEvent.click(screen.getByTestId("moisture-marker-m1"));
    expect(screen.getByText("Not assessed")).toBeInTheDocument();
    expect(screen.getAllByText("5% RH").length).toBeGreaterThan(0);
  });
});
