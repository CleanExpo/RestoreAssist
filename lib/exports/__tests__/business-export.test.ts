import { describe, expect, it, vi } from "vitest";
import {
  EXPORT_PAGE_SIZE,
  fetchPhotoWithinLimits,
  isAllowedPhotoUrl,
  sanitiseRow,
  writeBusinessExport,
  type BusinessExportDb,
  type PagedDelegate,
} from "@/lib/exports/business-export";

type Row = Record<string, unknown> & { id: string };

/**
 * An in-memory model. `where` is matched for the two shapes the export uses:
 * the tenancy filter (rows carry the business they belong to as `biz`, and
 * the fake filter is { biz }) and `{ fk: { in: ids } }` for children.
 */
function table(rows: Row[]): PagedDelegate & { calls: object[] } {
  const calls: object[] = [];
  return {
    calls,
    async findMany({ where, take, cursor }) {
      calls.push(where);
      const w = where as Record<string, unknown>;
      let r = rows.filter((row) =>
        Object.entries(w).every(([k, v]) =>
          v && typeof v === "object" && "in" in (v as object)
            ? ((v as { in: string[] }).in).includes(String(row[k]))
            : row[k] === v,
        ),
      );
      r = r.sort((a, b) => (a.id < b.id ? -1 : 1));
      if (cursor) r = r.filter((x) => x.id > cursor.id);
      return r.slice(0, take);
    },
  };
}

function seed(): BusinessExportDb & Record<string, { calls: object[] }> {
  const pad = (n: number) => String(n).padStart(5, "0");
  const reports: Row[] = [];
  for (let i = 0; i < 1203; i++) reports.push({ id: `rep-${pad(i)}`, biz: "A", title: `Job ${i}`, createdAt: new Date("2026-12-01T00:00:00Z") });
  reports.push({ id: "rep-other", biz: "B", title: "Other business" });
  return {
    client: table([
      { id: "cli-1", biz: "A", name: "Smith", portalToken: "secret-portal-token" },
      { id: "cli-2", biz: "B", name: "Not ours" },
    ]),
    report: table(reports),
    inspection: table([
      { id: "ins-1", biz: "A" },
      { id: "ins-9", biz: "B" },
    ]),
    invoice: table([
      { id: "inv-1", biz: "A", total: 1100, publicToken: "tok" },
      { id: "inv-9", biz: "B", total: 5 },
    ]),
    estimate: table([
      { id: "est-1", reportId: "rep-00000" },
      { id: "est-9", reportId: "rep-other" },
    ]),
    invoiceLineItem: table([
      { id: "li-1", invoiceId: "inv-1" },
      { id: "li-9", invoiceId: "inv-9" },
    ]),
    invoicePayment: table([
      { id: "pay-1", invoiceId: "inv-1", amount: 1100 },
      { id: "pay-9", invoiceId: "inv-9", amount: 5 },
    ]),
    creditNote: table([]),
    jobAppointment: table([{ id: "apt-1", inspectionId: "ins-1" }]),
    moistureReading: table([
      { id: "mr-1", inspectionId: "ins-1" },
      { id: "mr-9", inspectionId: "ins-9" },
    ]),
    inspectionPhoto: table([
      { id: "ph-1", inspectionId: "ins-1", url: "https://res.cloudinary.com/x/p1.jpg" },
      { id: "ph-2", inspectionId: "ins-1", url: "https://evil.example.com/p2.png" },
      { id: "ph-9", inspectionId: "ins-9", url: "https://res.cloudinary.com/x/p9.jpg" },
    ]),
  } as unknown as BusinessExportDb & Record<string, { calls: object[] }>;
}

function collect() {
  const lines: Record<string, Record<string, unknown>[]> = {};
  const files: Record<string, Buffer> = {};
  return {
    lines,
    files,
    sink: {
      line: (f: string, r: Record<string, unknown>) => {
        (lines[f] ??= []).push(r);
      },
      file: (n: string, d: Buffer) => {
        files[n] = d;
      },
    },
  };
}

describe("whole-business export", () => {
  it("has no record cap: 1,203 reports come out across pages", async () => {
    const db = seed();
    const { lines, sink } = collect();
    await writeBusinessExport(db, sink, { reach: { biz: "A" }, includePhotos: false });
    expect(lines["reports.jsonl"]).toHaveLength(1203);
    expect(EXPORT_PAGE_SIZE).toBeLessThan(1203);
  });

  it("exports only this business: roots through the filter, children through those roots", async () => {
    const db = seed();
    const { lines, sink } = collect();
    await writeBusinessExport(db, sink, { reach: { biz: "A" }, includePhotos: false });
    const all = JSON.stringify(lines);
    for (const other of ["rep-other", "cli-2", "inv-9", "ins-9", "est-9", "li-9", "pay-9", "mr-9", "ph-9"]) {
      expect(all).not.toContain(other);
    }
    expect(lines["invoice-payments.jsonl"]).toEqual([{ id: "pay-1", invoiceId: "inv-1", amount: 1100 }]);
    expect(lines["estimates.jsonl"].map((r) => r.id)).toEqual(["est-1"]);
    expect(lines["moisture-readings.jsonl"].map((r) => r.id)).toEqual(["mr-1"]);
    expect(lines["job-appointments.jsonl"].map((r) => r.id)).toEqual(["apt-1"]);
  });

  it("refuses an empty filter, which would match every business", async () => {
    const { sink } = collect();
    await expect(
      writeBusinessExport(seed(), sink, { reach: {}, includePhotos: false }),
    ).rejects.toThrow(/empty tenancy filter/);
  });

  it("leaves link tokens and secrets out of every row", async () => {
    const db = seed();
    const { lines, sink } = collect();
    await writeBusinessExport(db, sink, { reach: { biz: "A" }, includePhotos: false });
    expect(JSON.stringify(lines)).not.toMatch(/secret-portal-token|publicToken|portalToken/);
    expect(sanitiseRow({ id: "x", passwordHash: "h", createdAt: new Date("2026-01-01T00:00:00Z") })).toEqual({
      id: "x",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
  });

  it("adds photo files and lists the ones it could not fetch", async () => {
    const db = seed();
    const { files, sink } = collect();
    const fetchPhoto = vi.fn(async (url: string) => (isAllowedPhotoUrl(url) ? Buffer.from("img") : null));
    const { missingPhotos } = await writeBusinessExport(db, sink, {
      reach: { biz: "A" },
      includePhotos: true,
      fetchPhoto,
    });
    expect(Object.keys(files)).toEqual(["photos/ins-1/ph-1.jpg"]);
    expect(missingPhotos).toEqual(["ph-2 (evil.example.com/p2.png)"]);
  });
});

describe("photo fetching", () => {
  it("only fetches https from known storage hosts", () => {
    expect(isAllowedPhotoUrl("https://res.cloudinary.com/a/b.jpg")).toBe(true);
    expect(isAllowedPhotoUrl("https://abc.supabase.co/storage/v1/x.jpg")).toBe(true);
    expect(isAllowedPhotoUrl("http://res.cloudinary.com/a/b.jpg")).toBe(false);
    expect(isAllowedPhotoUrl("https://169.254.169.254/latest")).toBe(false);
    expect(isAllowedPhotoUrl("https://files.example.com/x.jpg", ["files.example.com"])).toBe(true);
  });

  it("never calls out for a host outside the list", async () => {
    const send = vi.fn();
    expect(await fetchPhotoWithinLimits("https://internal.local/x", { send: send as unknown as typeof fetch })).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it("drops a photo that says it is too large", async () => {
    const send = vi.fn(async () => new Response("x", { headers: { "content-length": String(30 * 1024 * 1024) } }));
    expect(await fetchPhotoWithinLimits("https://res.cloudinary.com/a.jpg", { send: send as unknown as typeof fetch })).toBeNull();
  });
});
