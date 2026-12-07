import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

const applyRateLimit = vi.fn();
const templateCount = vi.fn();

vi.mock("@/lib/rate-limiter", () => ({
  applyRateLimit: (...args: unknown[]) => applyRateLimit(...args),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    authorityFormTemplate: {
      count: (...args: unknown[]) => templateCount(...args),
    },
  },
}));

import { GET } from "../route";

function probe() {
  return GET(new NextRequest("http://localhost/api/health/reference-data"));
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  applyRateLimit.mockResolvedValue(null);
  templateCount.mockResolvedValue(10);
});

describe("GET /api/health/reference-data (RA-8959)", () => {
  it("answers 200 ok with the count when active templates exist", async () => {
    const response = await probe();

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe(
      "no-store, must-revalidate",
    );
    expect(await response.json()).toEqual({
      status: "ok",
      counts: { activeAuthorityFormTemplates: 10 },
      missing: [],
    });
  });

  it("goes red (503 missing) when there are zero active templates", async () => {
    templateCount.mockResolvedValue(0);

    const response = await probe();

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      status: "missing",
      counts: { activeAuthorityFormTemplates: 0 },
      missing: ["activeAuthorityFormTemplates"],
    });
  });

  it("counts only active templates, the same filter the customer's dialog uses", async () => {
    await probe();

    expect(templateCount).toHaveBeenCalledWith({ where: { isActive: true } });
  });

  it("reports a failed read as unknown, never as ok or as zero", async () => {
    templateCount.mockRejectedValue(new Error("connection refused"));

    const response = await probe();
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.status).toBe("unknown");
    expect(body).not.toHaveProperty("counts");
    expect(JSON.stringify(body)).not.toContain("connection refused");
  });

  it("uses memory-only rate limiting and returns the limiter's answer before counting", async () => {
    applyRateLimit.mockResolvedValue(
      NextResponse.json({ error: "Too many requests" }, { status: 429 }),
    );

    const response = await probe();

    expect(response.status).toBe(429);
    expect(applyRateLimit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ memoryOnly: true }),
    );
    expect(templateCount).not.toHaveBeenCalled();
  });
});
