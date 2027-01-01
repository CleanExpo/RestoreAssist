/**
 * RA-7090 round 4 (MUST-FIX A): END-TO-END rendering test for the dispute
 * pack. Adapted from the review harness.
 *
 * Why this exists and why it does NOT test the helper: round 3 asserted on
 * signedCaptureLabel's RETURN VALUE, which passed while the rendered page
 * showed nothing — sanitize() flattened the newline and the 80pt Timestamp
 * column truncated the receipt time away, so the only "Rec:" in the whole
 * document was the legend telling the reader to look for a marker the table
 * never printed. That is the false-green class this suite is meant to kill.
 *
 * These tests therefore generate a REAL PDF, inflate the content streams and
 * assert on the strings actually drawn on the page.
 */
import { describe, it, expect, vi } from "vitest";
import { inflateSync } from "zlib";
import { matches } from "./helpers/where-matches";
import { generateDisputePack } from "../dispute-pack";
import { generateIICRCReportPDF } from "../generate-iicrc-report-pdf";
import { buildEstimateLines } from "../estimate-lines";
import { estimateCosts, type CostEstimateResult } from "../nir-cost-estimation";

vi.mock("@/lib/auth/own-records", () =>
  import("@/lib/auth/__tests__/helpers/own-records-current-member"),
);

// A 29-day backdate: INSIDE the MAX_CAPTURE_BACKDATE_MS bound, so a signed
// manifest carrying it is legitimately accepted — which is exactly why the
// reader must also see when the server received the bytes.
const CAPTURED = new Date("2026-06-26T02:30:00.000Z");
const RECEIVED = new Date("2026-07-25T09:15:00.000Z");

function inspectionFixture(evidenceOverrides: Record<string, unknown> = {}) {
  return {
    id: "i1",
    inspectionNumber: "INS-0001",
    propertyAddress: "1 Test St, Sydney",
    propertyPostcode: "2000",
    technicianName: "Tech One",
    inspectionDate: RECEIVED,
    status: "SUBMITTED",
    createdAt: RECEIVED,
    submittedAt: RECEIVED,
    processedAt: RECEIVED,
    userId: "u1",
    classifications: [],
    affectedAreas: [],
    moistureReadings: [],
    scopeItems: [],
    costEstimates: [],
    evidenceItems: [
      {
        evidenceClass: "PHOTO_DAMAGE",
        title: "front-room.jpg",
        description: "signed capture",
        capturedByName: "Tech One",
        capturedAt: CAPTURED,
        createdAt: RECEIVED,
        capturedLat: -33.8688,
        capturedLng: 151.2093,
        hashSha256: "a".repeat(64),
        structuredData: JSON.stringify({ signedManifestVerified: true }),
        ...evidenceOverrides,
      },
    ],
  };
}

function fakePrisma(inspection: unknown) {
  return {
    // Gives back what the query asks for, and no more, as the database would.
    inspection: { findUnique: async (query: Query) => asked(inspection as Record<string, unknown>, query) },
  } as never;
}

interface Query { select?: Record<string, true | Query>; where?: Record<string, unknown> }
function asked(row: Record<string, unknown>, { select }: Query): Record<string, unknown> {
  if (!select) return row;
  return Object.fromEntries(
    Object.entries(select).map(([key, of]) => {
      const value = row[key];
      if (of === true || value == null) return [key, value];
      const rows = [value].flat() as Array<Record<string, unknown>>;
      const found = rows.filter((r) => matches(r, "where" in of && Array.isArray(value) ? of.where : {})).map((r) => asked(r, of));
      return [key, Array.isArray(value) ? found : found[0]];
    }),
  );
}

/** Pull every literal drawn by pdf-lib out of the Flate-compressed streams. */
function extractDrawnText(bytes: Uint8Array): string[] {
  const buf = Buffer.from(bytes);
  const out: string[] = [];
  const collect = (text: string) => {
    const re = /<([0-9A-Fa-f]+)>\s*Tj/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      out.push(Buffer.from(m[1], "hex").toString("latin1"));
    }
  };
  collect(buf.toString("latin1"));
  const marker = Buffer.from("stream");
  let idx = buf.indexOf(marker);
  while (idx !== -1) {
    let start = idx + marker.length;
    if (buf[start] === 0x0d) start++;
    if (buf[start] === 0x0a) start++;
    const end = buf.indexOf(Buffer.from("endstream"), start);
    if (end === -1) break;
    try {
      collect(inflateSync(buf.subarray(start, end)).toString("latin1"));
    } catch {
      /* not a Flate stream */
    }
    idx = buf.indexOf(marker, end + 9);
  }
  return out;
}

async function drawnTextFor(inspection: unknown, prices = true): Promise<string[]> {
  const bytes = await generateDisputePack("i1", "u1", fakePrisma(inspection), { prices });
  return extractDrawnText(bytes);
}

describe("the report PDF's completion date", () => {
  const ago = (days: number) => new Date(Date.now() - days * 86_400_000);
  it.each([
    ["finished", "COMPLETED", ago(2), ago(2), "Completion Date:"],
    ["reopened", "DRAFT", ago(2), ago(1), null],
    ["sent back", "PENDING", ago(2), ago(1), null],
    ["past the day it was due", "COMPLETED", ago(2), ago(5), null],
    ["still to be finished", "DRAFT", ago(-5), ago(1), "Expected Completion:"],
  ])("is right for a report that is %s", async (_what, status, completionDate, lastEditedAt, label) => {
    const drawn = extractDrawnText(
      await generateIICRCReportPDF({ id: "r1", hazardType: "Water", status, completionDate, lastEditedAt, updatedAt: new Date() }),
    );
    expect(drawn.length).toBeGreaterThan(20);
    expect(drawn.filter((text) => /Complet(ion|ed)( Date)?:/.test(text))).toEqual(label ? [label] : []);
  });
});

describe("dispute pack rendering — server receipt time (MUST-FIX A)", () => {
  it("RENDERS the receipt time on the page for a backdated signed capture", async () => {
    const drawn = await drawnTextFor(inspectionFixture());

    // The receipt time is actually drawn — not merely returned by a helper.
    const receiptCells = drawn.filter((t) => t.includes("Rec:"));
    expect(receiptCells.length).toBeGreaterThan(0);

    // And it is a DATA cell carrying the real receipt date, not just the
    // legend sentence that explains the marker.
    const receiptDataCell = receiptCells.find(
      (t) => t.includes("25 July 2026") && !t.includes("received the evidence"),
    );
    expect(receiptDataCell).toBeDefined();
    // Nothing truncated it away.
    expect(receiptDataCell).not.toContain("...");
  });

  it("still prints the device-claimed capture date, so the two are comparable", async () => {
    const drawn = await drawnTextFor(inspectionFixture());
    expect(drawn.some((t) => t.includes("26 June 2026"))).toBe(true);
    expect(drawn.some((t) => t.includes("25 July 2026"))).toBe(true);
  });

  it("draws the capture cell in full — the 80pt column no longer truncates it", async () => {
    const drawn = await drawnTextFor(inspectionFixture());
    const captureCell = drawn.find((t) => /^26 June 2026, \d{2}:\d{2}$/.test(t));
    expect(captureCell).toBeDefined();
    expect(captureCell).not.toContain("...");
  });

  it("keeps the legend's promise honest — the marker it describes is on the page", async () => {
    const drawn = await drawnTextFor(inspectionFixture());
    const joined = drawn.join(" ");
    expect(joined).toContain("received the evidence");
    // The legend describes "Rec:"; a data cell must actually show it.
    const dataCells = drawn.filter((t) => !t.includes("received the evidence"));
    expect(dataCells.some((t) => t.includes("Rec:"))).toBe(true);
  });

  it("omits the receipt line when capture and receipt render identically", async () => {
    const drawn = await drawnTextFor(
      inspectionFixture({ capturedAt: RECEIVED, createdAt: RECEIVED }),
    );
    const dataCells = drawn.filter((t) => !t.includes("received the evidence"));
    // No redundant second line when there is nothing to distinguish.
    expect(dataCells.some((t) => t.includes("Rec:"))).toBe(false);
    expect(drawn.some((t) => t.includes("25 July 2026"))).toBe(true);
  });

  it("still renders the custody hash and GPS alongside both times", async () => {
    const drawn = await drawnTextFor(inspectionFixture());
    const joined = drawn.join(" ");
    // Short custody hash (first 8 of the sha256) and the GPS fix.
    expect(joined).toContain("aaaaaaaa");
    expect(joined).toContain("-33.8688");
  });
});

describe("dispute pack rendering: prices", () => {
  const priced = {
    ...inspectionFixture(),
    costEstimates: [{
      category: "Labour", description: "Extract water", quantity: 3, unit: "hr",
      rate: 111, subtotal: 333, total: 333,
    }],
  };

  it("prints them for a reader who may see them", async () => {
    const joined = (await drawnTextFor(priced)).join(" ");
    expect(joined).toContain("$111.00");
    expect(joined).toContain("Total (inc GST)");
  });

  it("leaves every one out for a reader who may not, and says so", async () => {
    const joined = (await drawnTextFor(priced, false)).join(" ");
    expect(joined).toContain("Extract water");
    expect(joined).toContain("Prices are left out of this copy.");
    expect(joined).not.toMatch(/rates sourced|quantities, rates/i);
    expect(joined).not.toMatch(/\$|111|333|Total \(inc GST\)|Estimated Value/);
  });
});

describe("dispute pack rendering: reasons beside each cost", () => {
  const scope = (id: string, description: string, justification: string) => ({
    id, itemType: "X", description, quantity: 1, unit: "ea", justification, isSelected: true,
  });
  const cost = (description: string, scopeItemId: string | null) => ({
    scopeItemId, category: "Labour", description, quantity: 1, unit: "ea", rate: 1, subtotal: 1, total: 1,
  });
  const kitchen = scope("s1", "Remove wet plasterboard in kitchen", "Kitchen reason");
  const laundry = scope("s2", "Remove wet plasterboard in laundry", "Laundry reason");
  const reasons = async (scopeItems: unknown[], costEstimates: unknown[]) =>
    (await drawnTextFor({ ...inspectionFixture(), scopeItems, costEstimates })).filter((t) => /^\w+ reason$/.test(t));

  it("gives a cost the reason of the item it was made for", async () => {
    expect(await reasons([kitchen, laundry], [cost(laundry.description, "s2"), cost(kitchen.description, "s1")]))
      .toEqual(["Laundry reason", "Kitchen reason"]);
  });

  it("goes by the item a cost names, not by its words", async () => {
    // Renamed since it was priced.
    expect(await reasons([kitchen, laundry], [cost("Take out plasterboard", "s2")])).toEqual(["Laundry reason"]);
    // Two items with the same words, and a cost whose words are the other item's.
    const twin = { ...kitchen, id: "s3", justification: "Hallway reason" };
    expect(await reasons([kitchen, twin], [cost(kitchen.description, "s3"), cost(kitchen.description, "s1")]))
      .toEqual(["Hallway reason", "Kitchen reason"]);
    expect(await reasons([kitchen, laundry], [cost(laundry.description, "s1")])).toEqual(["Kitchen reason"]);
  });

  it("gives a cost that names no item a reason only when one item is plainly its own", async () => {
    expect(await reasons([kitchen, laundry], [cost("Remove wet plasterboard", null)])).toEqual([]);
    expect(await reasons([kitchen, laundry], [cost(laundry.description, null)])).toEqual(["Laundry reason"]);
    expect(await reasons([kitchen, { ...kitchen, id: "s3", justification: "Other reason" }], [cost(kitchen.description, null)]))
      .toEqual([]);
    expect(await reasons([kitchen], [cost(kitchen.description, "no longer selected")])).toEqual([]);
  });
});

describe("dispute pack rendering: what it says about custody hashes", () => {
  const withItems = (...items: Record<string, unknown>[]) => {
    const inspection = inspectionFixture();
    const [first] = inspection.evidenceItems;
    return { ...inspection, evidenceItems: items.map((item) => ({ ...first, ...item })) };
  };

  it("says every item is hashed when every item is", async () => {
    const joined = (await drawnTextFor(withItems({}, {}))).join(" ");
    expect(joined).toContain("Every evidence item is cryptographically hashed");
    expect(joined).not.toContain("No hash is recorded for");
  });

  it("counts the hashed items and names the one without a hash", async () => {
    const joined = (
      await drawnTextFor(withItems({}, { title: "older-photo.jpg", hashSha256: null }))
    ).join(" ");
    expect(joined).toContain("1 of 2 evidence items are cryptographically hashed");
    expect(joined).toContain("No hash is recorded for: item 2, older-photo.jpg.");
    expect(joined).not.toContain("Every evidence item is cryptographically hashed");
  });

  it("doesn't call an item nameless because its name can't be drawn", async () => {
    const joined = (
      await drawnTextFor(withItems({ title: "房屋", hashSha256: null }, { title: "Māori hall", hashSha256: null }))
    ).join(" ");
    expect(joined).toMatch(/an item whose name can't be shown here \(captured [^)]+\); item 2, Maori hall \(captured/);
    expect(joined).not.toContain("an item with no name");
  });

  it("names an item with a blank or very long title so that it fits", async () => {
    const joined = (
      await drawnTextFor(
        withItems({ title: " ", hashSha256: null }, { title: "x".repeat(300), hashSha256: null }),
      )
    ).join(" ");
    expect(joined).toContain("item 1, an item with no name");
    expect(joined).toContain(`${"x".repeat(57)}...`);
  });
});

it("names every hashed item in both tables, and marks a name that isn't all there", async () => {
  const inspection = inspectionFixture();
  const [first] = inspection.evidenceItems;
  const drawn = await drawnTextFor({
    ...inspection, evidenceItems: ["房屋", "Hall 房", " "].map((title) => ({ ...first, title })),
  });
  for (const name of ["1. Name can't be shown here", "2. [In part] Hall", "3. No name"]) {
    expect(drawn.filter((text) => text === name), name).toHaveLength(2);
  }
});

it("claims for a hash only what was received, not what was captured", async () => {
  const text = (await drawnTextFor(inspectionFixture())).join(" ");
  expect(text).toContain("Each was worked out from the file RestoreAssist received");
  expect(text).not.toContain("since capture");
});

it("tells apart evidence items that share a name, by their number in the timeline", async () => {
  const inspection = inspectionFixture();
  const [first] = inspection.evidenceItems;
  const drawn = await drawnTextFor({
    ...inspection,
    evidenceItems: [null, "b".repeat(64), null].map((hashSha256) => ({ ...first, title: "photo.jpg", hashSha256 })),
  });
  expect(drawn.join(" ")).toContain("No hash is recorded for: item 1, photo.jpg; item 3, photo.jpg.");
  expect(drawn.filter((text) => /^\d\. photo\.jpg$/.test(text))).toEqual([
    "1. photo.jpg", "2. photo.jpg", "3. photo.jpg", "2. photo.jpg",
  ]);
});

describe("dispute pack rendering: an estimate and the scope it was made for", () => {
  const item = (id: string, over: Record<string, unknown> = {}) => ({
    id, itemType: "remove_carpet", description: `Remove carpet ${id}`, quantity: 4, unit: "m²",
    justification: `${id} reason`, isSelected: true, updatedAt: RECEIVED, ...over,
  });
  const PRICED = new Date(RECEIVED.getTime() + 60_000);
  const LATER = new Date(RECEIVED.getTime() + 120_000);
  /** The rows a real estimate of these items is saved as. */
  const estimateOf = async (items: ReturnType<typeof item>[]) =>
    buildEstimateLines((await estimateCosts(items)) as CostEstimateResult)
      .map((line) => ({ ...line, createdAt: PRICED }));
  const pack = async (scopeItems: unknown[], costEstimates: unknown[], prices = true) =>
    (await drawnTextFor({ ...inspectionFixture(), scopeItems, costEstimates }, prices)).join(" ");
  const STALE = "The scope of works has changed since this estimate was saved";

  it("names on every line, priced or not, the item it was made for", async () => {
    const items = [item("hall"), item("den", { description: "Remove carpet hall" }), item("odd", { itemType: "nobody_prices_this" })];
    const lines = await estimateOf(items);
    expect(lines.map((line) => line.scopeItemId)).toEqual(["hall", "den", "odd", null]);
    // Two items with the same words each keep their own reason.
    const text = await pack(items, lines);
    expect(text).toContain("hall reason");
    expect(text).toContain("den reason");
    expect(text).toContain("All selected scope items");
    expect(text).not.toContain(STALE);
    expect(text).not.toMatch(/not recorded|Not in the current scope|Estimated Value \(/);
  });

  it("says the estimate is out of date when other work was selected since", async () => {
    for (const prices of [true, false]) {
      const text = await pack([item("repair")], await estimateOf([item("extract")]), prices);
      expect(text).toContain(STALE);
      expect(text).toContain("Not in the current scope");
      expect(text).toContain("In the current scope, but not in this estimate");
      expect(text).toContain("- Remove carpet repair (4 m²)");
      expect(text).not.toContain("All selected scope items");
      expect(text.includes("Estimated Value (saved before the scope changed)")).toBe(prices);
    }
  });

  it.each([
    ["its quantity", { quantity: 9 }],
    ["its description", { description: "Lift carpet" }],
    ["its unit", { unit: "hours", updatedAt: LATER }],
    ["its quantity cleared", { quantity: null }],
    ["its quantity set to zero", { quantity: 0 }],
  ])("marks a line whose item has had %s changed", async (_what, change) => {
    const text = await pack([item("hall", change)], await estimateOf([item("hall")]));
    expect(text).toContain(STALE);
    expect(text).toContain("Item changed since this estimate");
  });

  it.each([
    ["a quantity the estimate filled in", { quantity: null }],
    ["a unit the estimate had already seen", { unit: "rolls" }],
    ["the same unit typed another way", { unit: "square metres", updatedAt: LATER }],
  ])("doesn't call an item changed over %s", async (_what, given) => {
    const items = [item("hall", given)];
    expect(await pack(items, await estimateOf(items))).not.toContain(STALE);
  });

  it("prints a total that is its subtotal and GST added together", async () => {
    // GST on $0.75 is 7.5 cents: rounded on its own it is $0.08, and $0.825 was $0.82.
    const [line] = await estimateOf([item("hall")]);
    const text = await pack([item("hall")], [
      { ...line, rate: 0.25, subtotal: 0.75, total: 0.75 },
    ]);
    expect(text).toContain("$0.75");
    expect(text).toContain("$0.08");
    expect(text).toContain("$0.83");
    expect(text).not.toContain("$0.82");
  });

  it("prints every part of a cent a rate has, so that the line adds up", async () => {
    const [line] = await estimateOf([item("hall")]);
    const text = await pack([item("hall")], [{ ...line, rate: 65.004, quantity: 5, subtotal: 325.02, total: 325.02 }]);
    expect(text).toContain("$65.004");
    expect(text).toContain("$325.02");
  });

  it("prints a line of $50.65 with its GST as $55.72, in the table and in the summary", async () => {
    const [line] = await estimateOf([item("hall")]);
    const text = await pack([item("hall")], [{ ...line, rate: 50.65, quantity: 4, subtotal: 50.65, total: 50.65 }]);
    // GST on $50.65 is 6.5 hundredths over $5.00, which rounds up.
    expect(text).toContain("$5.07");
    expect(text.match(/\$55\.72/g)!.length).toBeGreaterThanOrEqual(2);
    expect(text).not.toContain("$55.71");
  });

  it("leaves out work that isn't selected, though it was priced", async () => {
    const items = [item("hall"), item("den", { isSelected: false })];
    const text = await pack(items, await estimateOf(items));
    expect(text).toContain("Not in the current scope");
    expect(text).not.toContain("den reason");
  });

  it("gives an item's quantity of none, and says when it has no reason, before it is priced", async () => {
    const text = await pack([item("hall", { quantity: 0, justification: null }), item("den", { quantity: null })], []);
    expect(text).toContain("- Remove carpet hall (0 m²)");
    expect(text).toContain("Justification: Not recorded");
    expect(text).toContain("- Remove carpet den");
    expect(text).not.toContain("Remove carpet den (");
  });

  it("says when a unit can't be shown in full, with or without an estimate", async () => {
    const items = [item("hall", { unit: "卷" })];
    const lines = (await estimateOf([item("hall")])).map((line) => ({ ...line, unit: "卷" }));
    for (const costs of [[], lines]) {
      expect((await pack(items, costs)).replace(/\s+/g, " ")).toContain("Some characters here can't be shown");
    }
  });

  it("breaks a very long run with no spaces without measuring it once for every letter", async () => {
    const started = performance.now();
    const drawn = await drawnTextFor({
      ...inspectionFixture(), scopeItems: [item("hall", { justification: "i".repeat(40_000) })], costEstimates: await estimateOf([item("hall")]),
    });
    expect(drawn.join("").match(/i{20,}/g)!.join("").length).toBeGreaterThanOrEqual(40_000);
    expect(performance.now() - started).toBeLessThan(8000);
  });

  it("invents no reason for an item that has none", async () => {
    for (const justification of [null, "  "]) {
      const items = [item("hall", { justification })];
      const drawn = await drawnTextFor({ ...inspectionFixture(), scopeItems: items, costEstimates: await estimateOf(items) });
      expect(drawn).toContain("Not recorded");
      expect(drawn).not.toContain("IICRC S500:2021");
    }
  });

  it("keeps the signs in a reason, and says when it can't show every letter", async () => {
    const signs = await pack([item("hall", { justification: "Moisture ≥ 16%" })], await estimateOf([item("hall")]));
    expect(signs).toContain("Moisture >= 16%");
    expect(signs).not.toContain("can't be shown");
    const letters = [item("hall", { justification: "Wall 房 wet" })];
    expect((await pack(letters, await estimateOf(letters))).replace(/\s+/g, " ")).toContain("Some characters here can't be shown");
    expect(await pack(letters, [])).toContain("Some characters here can't be shown");
  });

  it("promises no rates before there is an estimate, and has no price columns in a copy without prices", async () => {
    const items = [item("hall")];
    const unpriced = await pack(items, []);
    expect(unpriced).toContain("All selected scope items with quantities and the reason");
    expect(unpriced).not.toMatch(/rates/i);
    const columns = async (prices: boolean) =>
      (await drawnTextFor({ ...inspectionFixture(), scopeItems: items, costEstimates: await estimateOf(items) }, prices))
        .filter((text) => ["Item", "Qty", "Unit", "Rate", "Total", "Reason"].includes(text));
    expect(await columns(true)).toEqual(["Item", "Qty", "Unit", "Rate", "Total", "Reason"]);
    expect(await columns(false)).toEqual(["Item", "Qty", "Unit", "Reason"]);
  });

  it("breaks a word too long for the page, and loses none of it", async () => {
    const long = "W".repeat(200);
    const drawn = await drawnTextFor({
      ...inspectionFixture(), scopeItems: [item("hall", { description: long, justification: long })], costEstimates: [],
    });
    const pieces = drawn.filter((text) => text.includes("WWW"));
    expect(pieces.join("").match(/W/g)).toHaveLength(400);
    // 495 points across at 8 point, where a W is 7.55 wide.
    expect(Math.max(...pieces.map((piece) => piece.length))).toBeLessThan(80);
  });

  it("leaves a charge for the whole job unmarked", async () => {
    const lines = await estimateOf([item("hall")]);
    expect(lines.at(-1)!.description).toContain("Contingency");
    expect(await pack([item("hall")], lines)).not.toMatch(/Not in the current scope/);
  });

  it("accounts for older lines by their words, and marks the ones it can't place", async () => {
    const items = [item("hall"), item("den")];
    const older = (await estimateOf(items)).map((line) => ({ ...line, scopeItemId: null }));
    const plain = await pack(items, older);
    expect(plain).not.toContain(STALE);
    expect(plain).toContain("den reason");

    const twins = [item("hall"), item("den", { description: "Remove carpet hall" })];
    const unclear = await pack(twins, (await estimateOf(twins)).map((line) => ({ ...line, scopeItemId: null })));
    expect(unclear).not.toContain(STALE);
    expect(unclear).toContain("Which item this is for was not");
    expect(unclear).not.toMatch(/hall reason|den reason/);
    // Three lines can't be for two items.
    const three = [older[0], older[0], older[1]];
    expect(await pack(items, three)).toContain("Not in the current scope");
  });

  it("prints a long reason in full, with the headings again on each page it reaches", async () => {
    const words = Array.from({ length: 900 }, (_, i) => `w${i}`);
    const items = [item("hall", { justification: words.join(" ") })];
    const drawn = await drawnTextFor({ ...inspectionFixture(), scopeItems: items, costEstimates: await estimateOf(items) });
    const all = drawn.join(" ").split(" ");
    expect(words.filter((word) => !all.includes(word))).toEqual([]);
    expect(drawn.filter((text) => text === "Reason").length).toBeGreaterThan(1);
  });
});
