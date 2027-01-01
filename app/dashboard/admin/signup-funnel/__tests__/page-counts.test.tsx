// @vitest-environment jsdom
/**
 * The admin table counts in the database. It used to load the newest 5,000
 * rows, with page views and trials sharing that cap, so a busy week of views
 * turned an older week's trial into a zero that looked real.
 */
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

type Row = { eventName: string; referrerHost: string; createdAt: Date };

const NOW = new Date("2026-12-16T12:00:00.000Z"); // a Wednesday
const thisWeek = new Date("2026-12-15T09:00:00.000Z");
const threeWeeksAgo = new Date("2026-11-24T09:00:00.000Z");

const rows: Row[] = [
  ...Array.from({ length: 5_001 }, () => ({
    eventName: "signup_viewed",
    referrerHost: "direct",
    createdAt: thisWeek,
  })),
  { eventName: "signup_succeeded", referrerHost: "chatgpt.com", createdAt: threeWeeksAgo },
];

function mondayOf(d: Date): string {
  const day = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const wd = day.getUTCDay();
  day.setUTCDate(day.getUTCDate() - (wd === 0 ? 6 : wd - 1));
  return day.toISOString().slice(0, 10);
}

vi.mock("@/lib/admin-auth", () => ({ requirePlatformSupportPage: async () => undefined }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    publicFunnelEvent: {
      // Behaves like the database: newest first, then the cap.
      findMany: async (args: { take?: number }) =>
        [...rows]
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
          .slice(0, args.take ?? rows.length),
    },
    // Behaves like the GROUP BY: one count per week, source and event.
    $queryRaw: async () => {
      const groups = new Map<string, { weekStart: string; referrerHost: string; eventName: string; count: number }>();
      for (const r of rows) {
        const weekStart = mondayOf(r.createdAt);
        const key = `${weekStart}|${r.referrerHost}|${r.eventName}`;
        const g = groups.get(key) ?? { weekStart, referrerHost: r.referrerHost, eventName: r.eventName, count: 0 };
        g.count += 1;
        groups.set(key, g);
      }
      return [...groups.values()];
    },
  },
}));

describe("sign-up funnel admin table", () => {
  it("still counts an older week's trial when more than 5,000 newer views exist", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const { default: SignupFunnelPage } = await import("../page");
    render(await SignupFunnelPage());
    vi.useRealTimers();

    const older = screen.getByText("2026-11-23").closest("tr")!;
    const headers = screen.getAllByRole("row")[0].querySelectorAll("th") && Array.from(screen.getAllByRole("row")[0].querySelectorAll("th")).map((h) => h.textContent);
    const cells = Array.from(older.querySelectorAll("td"));
    const chatgpt = cells[headers.indexOf("chatgpt.com") - 1];
    expect(chatgpt.textContent).toMatch(/^1\b/);

    const newest = screen.getByText("2026-12-14").closest("tr")!;
    const direct = Array.from(newest.querySelectorAll("td"))[headers.indexOf("direct") - 1];
    expect(direct.textContent).toContain("(5001)");
  });
});
