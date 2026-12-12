/**
 * RA-9101: the three cost-library findings left over from the RA-8602 review.
 *
 *   1. Import accepted a negative price. Every rate write now goes through
 *      one rule (`lib/pricing/cost-item-rate-rule.ts`); a row that breaks it
 *      is named in `rejected` and never saved.
 *   2. Promote wrote to a different library when the named one was not the
 *      caller's. It now answers 404 and writes nothing.
 *   3. The screens offered write buttons to a technician. Both library GETs
 *      now say `canEditPrices`, from the same owner that hides the rates.
 *
 * The real money owner runs; only the database and idempotency are mocked.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/idempotency", () => ({
  withIdempotency: async (
    req: NextRequest,
    _scope: string,
    handler: (raw: string) => Promise<Response>,
  ) => handler(await req.text()),
}));

const db = vi.hoisted(() => ({
  userFindUnique: vi.fn(),
  libFindMany: vi.fn(),
  libFindFirst: vi.fn(),
  libCreate: vi.fn(),
  itemFindFirst: vi.fn(),
  itemCreate: vi.fn(),
  itemCreateMany: vi.fn(),
  itemUpdate: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: db.userFindUnique },
    costLibrary: {
      findMany: db.libFindMany,
      findFirst: db.libFindFirst,
      create: db.libCreate,
    },
    costItem: {
      findFirst: db.itemFindFirst,
      create: db.itemCreate,
      createMany: db.itemCreateMany,
      update: db.itemUpdate,
    },
  },
}));

import { getServerSession } from "next-auth";
import { GET as librariesGET } from "../route";
import { GET as libraryGET } from "../[id]/route";
import { POST as importPOST } from "../[id]/import/route";
import { POST as promotePOST } from "../promote/route";
import { POST as itemsPOST } from "../../cost-items/route";
import { PUT as itemPUT } from "../../cost-items/[id]/route";
import { parseCostLibraryCsv } from "@/lib/csv/cost-library-csv";

const mockSession = getServerSession as unknown as ReturnType<typeof vi.fn>;

const RATE = 4242.17;
const ITEM = {
  id: "item_1",
  libraryId: "lib_1",
  category: "Labour",
  description: "Technician hour",
  rate: RATE,
  unit: "hr",
};
const LIBRARY = {
  id: "lib_1",
  name: "Brisbane rates",
  region: "QLD",
  description: null,
  isDefault: true,
  userId: "u_1",
  items: [ITEM],
  _count: { items: 1 },
};

function userRow(role: string) {
  return {
    role,
    organizationId: "org_1",
    organizationLeftAt: null,
    organizationLeftId: null,
    organization: { ownerId: "owner_1" },
  };
}

const post = (path: string, body: unknown, method = "POST") =>
  new NextRequest(`http://localhost${path}`, {
    method,
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
const idParams = (id: string) => ({ params: Promise.resolve({ id }) });

const importRows = (items: unknown[]) =>
  importPOST(
    post("/api/cost-libraries/lib_1/import", { items }),
    idParams("lib_1"),
  );

beforeEach(() => {
  vi.clearAllMocks();
  mockSession.mockResolvedValue({ user: { id: "u_1" } });
  db.userFindUnique.mockResolvedValue(userRow("MANAGER"));
  db.libFindMany.mockResolvedValue([LIBRARY]);
  db.libFindFirst.mockResolvedValue(LIBRARY);
  db.libCreate.mockResolvedValue({ id: "lib_new" });
  db.itemFindFirst.mockResolvedValue(null);
  db.itemCreate.mockResolvedValue(ITEM);
  db.itemCreateMany.mockImplementation(async ({ data }) => ({
    count: data.length,
  }));
  db.itemUpdate.mockResolvedValue(ITEM);
});

describe("import: one rate rule, rejected rows named (finding 1)", () => {
  it("refuses a negative price and saves nothing for that row", async () => {
    const res = await importRows([
      { category: "Labour", description: "Bad price", rate: -99, unit: "hr" },
    ]);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ imported: 0, skipped: 1 });
    expect(body.rejected).toEqual([
      { row: 1, reason: "Rate must be a non-negative number up to 1,000,000" },
    ]);
    expect(db.itemCreateMany).not.toHaveBeenCalled();
  });

  it("keeps the good rows and names each bad one by its row number", async () => {
    const res = await importRows([
      { category: "Labour", description: "Hour", rate: 65, unit: "hr" },
      {
        category: "Labour",
        description: "Too much",
        rate: 1_000_001,
        unit: "hr",
      },
      { category: "Labour", description: "Text", rate: "12abc", unit: "hr" },
      { category: "Labour", description: "Waived", rate: 0, unit: "ea" },
      { category: "Labour", description: "As text", rate: "12.5", unit: "ea" },
      { category: "Labour", description: "", rate: 10, unit: "ea" },
      { category: "Labour", description: "No rate", unit: "ea" },
    ]);
    const body = await res.json();
    expect(body.imported).toBe(3);
    expect(body.rejected.map((r: { row: number }) => r.row)).toEqual([
      2, 3, 6, 7,
    ]);
    const saved = db.itemCreateMany.mock.calls[0][0].data;
    expect(saved.map((d: { rate: number }) => d.rate)).toEqual([65, 0, 12.5]);
    for (const d of saved) expect(d.libraryId).toBe("lib_1");
  });

  it("saves -0 as 0, never as a negative zero", async () => {
    await importRows([
      { category: "Labour", description: "Zero", rate: "-0", unit: "ea" },
    ]);
    const [row] = db.itemCreateMany.mock.calls[0][0].data;
    expect(Object.is(row.rate, 0)).toBe(true);
  });
});

describe("cost items: the same rule on create and edit (finding 1)", () => {
  const item = (rate: unknown) => ({
    libraryId: "lib_1",
    category: "Labour",
    description: "Hour",
    rate,
    unit: "hr",
  });

  it.each([-1, "12abc", 1_000_001, ""])(
    "POST /api/cost-items refuses rate %j",
    async (rate) => {
      const res = await itemsPOST(post("/api/cost-items", item(rate)));
      expect(res.status).toBe(400);
      expect(db.itemCreate).not.toHaveBeenCalled();
    },
  );

  it("PUT /api/cost-items/[id] refuses a negative rate", async () => {
    db.itemFindFirst.mockResolvedValue(ITEM);
    const res = await itemPUT(
      post("/api/cost-items/item_1", item(-5), "PUT"),
      idParams("item_1"),
    );
    expect(res.status).toBe(400);
    expect(db.itemUpdate).not.toHaveBeenCalled();
  });

  it("POST /api/cost-items saves a numeric string as a number", async () => {
    const res = await itemsPOST(post("/api/cost-items", item("12.5")));
    expect(res.status).toBeLessThan(300);
    expect(db.itemCreate.mock.calls[0][0].data.rate).toBe(12.5);
  });
});

describe("promote: a named library must be the caller's (finding 2)", () => {
  const promote = (body: Record<string, unknown>) =>
    promotePOST(
      post("/api/cost-libraries/promote", {
        category: "Labour",
        description: "Hour",
        rate: 99,
        unit: "hr",
        ...body,
      }),
    );

  it("answers 404 and writes nothing when the named library is not found", async () => {
    db.libFindFirst.mockResolvedValue(null);
    const res = await promote({ libraryId: "someone_elses_lib" });
    expect(res.status).toBe(404);
    expect(db.libCreate).not.toHaveBeenCalled();
    expect(db.itemCreate).not.toHaveBeenCalled();
    expect(db.itemUpdate).not.toHaveBeenCalled();
    // Only the one lookup, scoped to the caller: no fallback search.
    expect(db.libFindFirst).toHaveBeenCalledTimes(1);
    expect(db.libFindFirst.mock.calls[0][0].where).toEqual({
      id: "someone_elses_lib",
      userId: "u_1",
    });
  });

  it("writes into the named library when it is the caller's", async () => {
    const res = await promote({ libraryId: "lib_1" });
    expect(res.status).toBe(200);
    expect(db.itemCreate.mock.calls[0][0].data.libraryId).toBe("lib_1");
    expect((await res.json()).libraryId).toBe("lib_1");
  });

  it("still falls back to a default library when none is named", async () => {
    db.libFindFirst.mockResolvedValue(null);
    const res = await promote({});
    expect(res.status).toBe(200);
    expect(db.libCreate).toHaveBeenCalledTimes(1);
    expect(db.itemCreate.mock.calls[0][0].data.libraryId).toBe("lib_new");
  });

  it("refuses a rate above the limit with the shared rule", async () => {
    const res = await promote({ rate: 1_000_001 });
    expect(res.status).toBe(422);
    expect(db.itemCreate).not.toHaveBeenCalled();
  });
});

describe("GETs tell the screen whether it may offer price changes (finding 3)", () => {
  it("a technician gets canEditPrices false and no rate, on both GETs", async () => {
    db.userFindUnique.mockResolvedValue(userRow("USER"));
    const list = await (
      await librariesGET(new NextRequest("http://localhost/api/cost-libraries"))
    ).json();
    expect(list.canEditPrices).toBe(false);
    expect(JSON.stringify(list)).not.toContain(String(RATE));

    const one = await (
      await libraryGET(
        new NextRequest("http://localhost/api/cost-libraries/lib_1"),
        idParams("lib_1"),
      )
    ).json();
    expect(one.canEditPrices).toBe(false);
    expect(one.name).toBe("Brisbane rates");
    expect(JSON.stringify(one)).not.toContain(String(RATE));
  });

  it.each(["MANAGER", "ADMIN"])(
    "%s gets canEditPrices true and the rates",
    async (role) => {
      db.userFindUnique.mockResolvedValue(userRow(role));
      const list = await (
        await librariesGET(
          new NextRequest("http://localhost/api/cost-libraries"),
        )
      ).json();
      expect(list.canEditPrices).toBe(true);
      expect(list.libraries[0].items[0].rate).toBe(RATE);

      const one = await (
        await libraryGET(
          new NextRequest("http://localhost/api/cost-libraries/lib_1"),
          idParams("lib_1"),
        )
      ).json();
      expect(one.canEditPrices).toBe(true);
      expect(one.items[0].rate).toBe(RATE);
    },
  );
});

describe("discovery sweep findings (RA-9101 review)", () => {
  it("a CSV price that is not a number is refused, not saved as 0 (premature-rate-coercion)", async () => {
    const items = parseCostLibraryCsv(
      [
        "category,description,unit,rate",
        "Labour,Letters,hr,abc",
        "Labour,Trailing text,hr,12abc",
        "Labour,Blank,hr,",
        "Labour,Good,hr, 40 ",
      ].join("\n"),
    );
    const res = await importRows(items ?? []);
    const body = await res.json();
    expect(body.imported).toBe(1);
    expect(body.rejected.map((r: { row: number }) => r.row)).toEqual([1, 2, 3]);
    const saved = db.itemCreateMany.mock.calls[0][0].data;
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ description: "Good", rate: 40 });
  });

  it("import refuses rows whose text fields are not text or are blank (unvalidated-import-fields)", async () => {
    const res = await importRows([
      { category: {}, description: 42, unit: ["hr"], rate: 2 },
      { category: "Labour", description: "   ", unit: "   ", rate: 2 },
      { category: 7, description: "Hour", unit: "hr", rate: 2 },
      { category: " Hoses ", description: " hose ", unit: "each ", rate: 4 },
    ]);
    const body = await res.json();
    expect(body.rejected.map((r: { row: number }) => r.row)).toEqual([1, 2, 3]);
    const saved = db.itemCreateMany.mock.calls[0][0].data;
    // RA-8401: text is saved exactly as written, edge spaces included.
    expect(saved).toEqual([
      {
        libraryId: "lib_1",
        category: " Hoses ",
        description: " hose ",
        unit: "each ",
        rate: 4,
      },
    ]);
  });

  const promote = (body: Record<string, unknown>) =>
    promotePOST(
      post("/api/cost-libraries/promote", {
        category: "Labour",
        description: "Hour",
        rate: 99,
        unit: "hr",
        ...body,
      }),
    );

  it("promote accepts a numeric string like the other writers (inconsistent-rate-contract)", async () => {
    const res = await promote({ rate: "12.5", libraryId: "lib_1" });
    expect(res.status).toBe(200);
    expect(db.itemCreate.mock.calls[0][0].data.rate).toBe(12.5);
  });

  it.each(["-1", "abc", ""])(
    "promote refuses rate %j with 422",
    async (rate) => {
      const res = await promote({ rate });
      expect(res.status).toBe(422);
      expect(db.itemCreate).not.toHaveBeenCalled();
    },
  );

  it("promote with an empty libraryId is a named target: 404, no fallback (missing-target-validation)", async () => {
    db.libFindFirst.mockResolvedValue(null);
    const res = await promote({ libraryId: "" });
    expect(res.status).toBe(404);
    expect(db.libCreate).not.toHaveBeenCalled();
    expect(db.itemCreate).not.toHaveBeenCalled();
    expect(db.libFindFirst).toHaveBeenCalledTimes(1);
    expect(db.libFindFirst.mock.calls[0][0].where).toEqual({
      id: "",
      userId: "u_1",
    });
  });
});
