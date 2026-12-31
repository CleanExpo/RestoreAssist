// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cloneElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

// jsdom has no layout and no pointer position, so the tooltip is drawn as it
// would be while hovering over the last point.
vi.mock("recharts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("recharts")>();
  return {
    ...actual,
    ResponsiveContainer: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    LineChart: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    ComposedChart: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    CartesianGrid: () => null,
    XAxis: () => null,
    YAxis: () => null,
    Line: () => null,
    Legend: () => null,
    ReferenceLine: () => null,
    Tooltip: ({ content }: { content: ReactNode }) =>
      isValidElement(content)
        ? cloneElement(content as ReactElement<Record<string, unknown>>, {
            active: true,
            label: "Day 3",
            payload: [{ dataKey: "Hall (north) (timber)", value: 15, color: "#000000" }],
          })
        : null,
  };
});

import DryingProgressChart from "@/components/inspection/DryingProgressChart";
import { STATUS_COLORS } from "@/lib/iicrc-dry-standards";

afterEach(cleanup);

const readings = (target?: number) =>
  [22, 15].map((moistureLevel, i) => ({
    id: `r${i}`,
    location: "Hall (north)",
    surfaceType: "timber",
    moistureLevel,
    depth: "Surface",
    recordedAt: `2026-11-${18 + 2 * i}T09:00:00Z`,
    target,
  }));

describe("DryingProgressChart tooltip (RA-9240)", () => {
  it("judges a point against the report's own target, not a looser guide", () => {
    render(<DryingProgressChart readings={readings(12)} />);
    expect(screen.getByText(/guide ≤\s*12%/)).toBeInTheDocument();
    const value = screen.getAllByText("15%").find((el) => el.className.includes("font-bold"));
    expect(value).not.toHaveClass(...STATUS_COLORS.dry.text.split(" "));
  });

  it("clean twin: with no report target it uses the guide, and 15% timber is dry", () => {
    render(<DryingProgressChart readings={readings()} />);
    expect(screen.getByText(/guide ≤\s*19%/)).toBeInTheDocument();
    const value = screen.getAllByText("15%").find((el) => el.className.includes("font-bold"));
    expect(value).toHaveClass(...STATUS_COLORS.dry.text.split(" "));
  });
});
