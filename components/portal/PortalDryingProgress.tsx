"use client";

/**
 * Homeowner drying progress: one plain-English status line and a day-by-day
 * chart per room of the share of readings at the dry standard. Customer
 * surface: no raw moisture values, no standard names, no meter details.
 * Colours come from the chart palette owner (lib/charts/palette.ts).
 */

import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { ClientPortalPanel } from "@/components/portal/ClientPortalPanel";
import {
  CHART_CHROME,
  CHART_TOOLTIP_STYLE,
  CHART_ACCENT,
} from "@/lib/charts/palette";
import type { PortalDryingRoom } from "@/lib/portal/drying-progress";

function dayLabel(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-AU", {
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  });
}

export function PortalDryingProgress({
  rooms,
}: {
  rooms: readonly PortalDryingRoom[];
}) {
  if (rooms.length === 0) return null;

  return (
    <ClientPortalPanel data-testid="portal-drying-progress">
      <h2 className="mb-1 text-sm font-semibold text-white/90">
        Day-by-day drying
      </h2>
      <p className="mb-4 text-sm text-slate-400">
        Each day, how many of the room&rsquo;s readings had reached the dry
        standard. When it reaches 100%, the room is dry.
      </p>
      <div className="space-y-6">
        {rooms.map((room) => {
          const data = room.days.map((d) => ({
            day: dayLabel(d.date),
            dry: d.pct,
          }));
          return (
            <section
              key={room.room}
              data-testid="portal-drying-room"
              aria-label={`Drying progress for ${room.room}`}
            >
              <p
                data-testid="portal-drying-summary"
                className="mb-2 text-sm text-slate-200"
              >
                {room.summary}
              </p>
              {data.length > 1 && (
                <div className="h-40 w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart data={data} margin={{ top: 4, right: 8, bottom: 0, left: -16 }}>
                      <CartesianGrid stroke={CHART_CHROME.grid} strokeDasharray="3 3" />
                      <XAxis dataKey="day" stroke={CHART_CHROME.axis} fontSize={11} />
                      <YAxis
                        stroke={CHART_CHROME.axis}
                        fontSize={11}
                        domain={[0, 100]}
                        ticks={[0, 50, 100]}
                        tickFormatter={(v: number) => `${v}%`}
                      />
                      <Tooltip
                        contentStyle={CHART_TOOLTIP_STYLE}
                        formatter={(v) => [`${v}%`, "At the dry standard"]}
                      />
                      <Line
                        type="stepAfter"
                        dataKey="dry"
                        name="At the dry standard"
                        stroke={CHART_ACCENT}
                        strokeWidth={2}
                        dot={{ r: 3 }}
                        isAnimationActive={false}
                      />
                    </LineChart>
                  </ResponsiveContainer>
                </div>
              )}
            </section>
          );
        })}
      </div>
    </ClientPortalPanel>
  );
}
