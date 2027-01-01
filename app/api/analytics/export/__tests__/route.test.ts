/**
 * The export cap (5 / window) guards expensive ExcelJS/jsPDF generation and
 * must be keyed on the authenticated userId, not the client IP: an IP-keyed
 * cap is a cost-DoS vector under IP rotation (CLAUDE.md rule 8).
 *
 * The retries run the real idempotency wrapper over a small ledger, so a file
 * that were stored and handed back as text would be seen here.
 */
import ExcelJS from "exceljs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// RA-8494: the caller here may see money; the money rule is proven in
// technician-no-money.test.ts (see lib/auth/__mocks__/redact-money.ts).
vi.mock("@/lib/auth/redact-money");
vi.mock("next-auth", () => ({
  getServerSession: async () => ({ user: { id: "u1", email: "owner@example.com" } }),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/auth/own-records", () => ({ ownRecords: async (userId: string) => ({ userId }) }));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: vi.fn(async () => null) }));

const db = vi.hoisted(() => ({
  ledger: new Map<string, Record<string, unknown>>(),
  findMany: vi.fn(),
}));
vi.mock("@/lib/prisma", () => {
  const same = (row: Record<string, unknown>, where: Record<string, unknown>) =>
    Object.entries(where).every(([key, value]) => typeof value === "object" || row[key] === value);
  const prisma = {
    $transaction: (run: (tx: unknown) => unknown) => run(prisma),
    report: { findMany: db.findMany },
    idempotencyRecord: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const key = data.cacheKey as string;
        if (db.ledger.has(key)) throw Object.assign(new Error("taken"), { code: "P2002" });
        const row = { id: `row-${db.ledger.size}`, ...data };
        db.ledger.set(key, row);
        return row;
      },
      findUnique: async ({ where }: { where: { cacheKey: string } }) => db.ledger.get(where.cacheKey) ?? null,
      updateMany: async ({ where, data }: Record<"where" | "data", Record<string, unknown>>) => {
        const row = db.ledger.get(where.cacheKey as string);
        if (!row || !same(row, where)) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      },
      deleteMany: async ({ where }: { where: Record<string, unknown> }) => {
        const row = where.cacheKey && db.ledger.get(where.cacheKey as string);
        // The sweep of expired rows names no key; nothing here has expired.
        if (!row || !same(row, where)) return { count: 0 };
        db.ledger.delete(where.cacheKey as string);
        return { count: 1 };
      },
    },
  };
  return { prisma };
});

import { applyRateLimit } from "@/lib/rate-limiter";
import { POST } from "../route";

const report = (n: number, over: Record<string, unknown> = {}) => ({
  id: `cmexportedreportnumber${String(n).padStart(4, "0")}`,
  createdAt: new Date("2026-01-01T12:00:00Z"),
  title: `Job ${n}`,
  clientId: null,
  clientName: "Client",
  client: null,
  hazardType: "Water",
  insuranceType: null,
  status: "DRAFT",
  totalCost: 100,
  estimates: [],
  ...over,
});
const send = async (format: string) => {
  const response = await POST(
    new NextRequest("http://localhost/api/analytics/export", {
      method: "POST",
      headers: { "Idempotency-Key": "one-key-for-every-try" },
      body: JSON.stringify({ format, dateRange: { from: "2026-01-01", to: "2026-01-02" }, timeZone: "UTC" }),
    }),
  );
  return { response, bytes: Buffer.from(await response.arrayBuffer()) };
};

beforeEach(() => {
  vi.clearAllMocks();
  db.ledger.clear();
  db.findMany.mockReset().mockResolvedValue([report(1)]);
});

describe("POST /api/analytics/export", () => {
  it("keys the rate limit on the authenticated userId", async () => {
    await send("csv");
    expect(applyRateLimit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ key: "u1" }));
  });

  it.each(["csv", "excel", "pdf"])("makes a %s file again on a retry, from what is there now", async (format) => {
    const first = await send(format);
    expect(first.response.status).toBe(200);
    db.findMany.mockResolvedValue([report(1, { title: "Renamed job" }), report(2)]);
    const second = await send(format);
    expect(second.response.status).toBe(200);
    expect(second.response.headers.get("Idempotent-Replayed")).toBeNull();
    expect(db.findMany).toHaveBeenCalledTimes(4); // this period and the one before, each time
    if (format === "excel") {
      const book = new ExcelJS.Workbook();
      await book.xlsx.load(second.bytes as never);
      expect(book.getWorksheet("Reports")!.getCell("C2").value).toBe("Renamed job");
    } else {
      expect(second.bytes.toString("latin1")).toContain("Renamed job");
    }
    if (format === "pdf") expect(second.bytes.subarray(0, 5).toString()).toBe("%PDF-");
  });

  it("doesn't hand back a file an earlier version of the route stored", async () => {
    db.ledger.set("idem:u1:one-key-for-every-try", {
      id: "old", cacheKey: "idem:u1:one-key-for-every-try", status: "COMPLETE", responseStatus: 200,
      responseBody: "old file", expiresAt: new Date(Date.now() + 60_000),
    });
    const { response, bytes } = await send("csv");
    expect(response.status).toBe(200);
    expect(bytes.toString()).toContain("Job 1");
  });
});

describe("the PDF", () => {
  /** Each piece of text drawn, with where it starts, page by page. */
  const drawn = (bytes: Buffer) =>
    bytes.toString("latin1").split("endstream").map((page) =>
      [...page.matchAll(/([\d.]+) ([\d.]+) Td\s*(?:<[^>]*>|\(((?:\\.|[^\\)])*)\)) Tj((?:\s*T\*\s*\((?:\\.|[^\\)])*\) Tj)*)/g)].map(
        ([, x, y, text]) => ({ x: Number(x), y: Number(y), text: text ?? "" }),
      ),
    ).filter((page) => page.length > 0);

  it("lists every report, with the headings on each page", async () => {
    db.findMany.mockResolvedValue(Array.from({ length: 90 }, (_, i) => report(i)));
    const pages = drawn((await send("pdf")).bytes);
    expect(pages.length).toBeGreaterThan(1);
    const all = pages.flat().map((t) => t.text);
    for (let i = 0; i < 90; i++) expect(all).toContain(`Job ${i}`);
    for (const page of pages) expect(page.map((t) => t.text)).toContain("Title");
    for (const { y } of pages.flat()) expect(y).toBeGreaterThan(20);
  });

  it("wraps long text inside its own column", async () => {
    const title = "Water damage throughout the ground floor including the kitchen and laundry ".repeat(3).trim();
    db.findMany.mockResolvedValue([report(1, { title, clientName: "A very long client name Pty Ltd as trustee for the family" })]);
    const [page] = drawn((await send("pdf")).bytes);
    const heading = (text: string) => page.find((t) => t.text === text)!;
    const inColumn = page.filter((t) => t.x === heading("Title").x && t.y < heading("Title").y);
    expect(inColumn.length).toBeGreaterThan(2);
    expect(inColumn.map((t) => t.text.trim()).join(" ")).toBe(title);
    const { default: JsPDF } = await import("jspdf");
    const ruler = new JsPDF({ unit: "pt" }).setFontSize(8);
    for (const { text } of inColumn) {
      expect(heading("Title").x + ruler.getTextWidth(text)).toBeLessThan(heading("Client").x);
    }
  });

  it("marks a name it can't draw in full, and says where to find it", async () => {
    db.findMany.mockResolvedValue([
      report(1, { title: "Māori hall", clientName: "房屋" }), report(2, { title: "Café “Olé” – front" }),
    ]);
    const text = drawn((await send("pdf")).bytes).flat().map((t) => t.text);
    expect(text).toContain("Maori hall *");
    expect(text.join(" ")).toContain("can't be shown\\) *");
    expect(text.some((t) => /^Caf/.test(t) && t.includes("*"))).toBe(false);
    expect(text.at(-1)).toMatch(/^\* Some letters can't be shown in this PDF/);
    expect(text.join("")).not.toMatch(/[\x00-\x1f]/);
    db.findMany.mockResolvedValue([report(3)]);
    expect((await send("pdf")).bytes.toString("latin1")).not.toContain("Some letters");
  });

  it("says so when there are no reports", async () => {
    db.findMany.mockResolvedValue([]);
    expect((await send("pdf")).bytes.toString("latin1")).toContain("No reports in this period.");
  });
});
