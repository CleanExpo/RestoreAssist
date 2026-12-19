/**
 * RA-8602 (acceptance criterion 5): a cost library is a price list. Every
 * line carries a `rate`. A technician (USER inside a business) must not read
 * those rates and must not create, change, import, promote or delete them.
 *
 * The real money owner (`lib/auth/redact-money.ts`) runs here; only the
 * database and the idempotency store are mocked. Each write is refused before
 * any query, so a refused caller learns nothing, not even whether a library
 * exists.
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
  libUpdate: vi.fn(),
  libUpdateMany: vi.fn(),
  libDelete: vi.fn(),
  itemFindFirst: vi.fn(),
  itemCreate: vi.fn(),
  itemCreateMany: vi.fn(),
  itemUpdate: vi.fn(),
  itemDelete: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: db.userFindUnique },
    costLibrary: {
      findMany: db.libFindMany,
      findFirst: db.libFindFirst,
      create: db.libCreate,
      update: db.libUpdate,
      updateMany: db.libUpdateMany,
      delete: db.libDelete,
    },
    costItem: {
      findFirst: db.itemFindFirst,
      create: db.itemCreate,
      createMany: db.itemCreateMany,
      update: db.itemUpdate,
      delete: db.itemDelete,
    },
  },
}));

import { getServerSession } from "next-auth";
import { GET as librariesGET, POST as librariesPOST } from "../route";
import {
  GET as libraryGET,
  PUT as libraryPUT,
  DELETE as libraryDELETE,
} from "../[id]/route";
import { POST as importPOST } from "../[id]/import/route";
import { POST as promotePOST } from "../promote/route";
import { POST as itemsPOST } from "../../cost-items/route";
import {
  PUT as itemPUT,
  DELETE as itemDELETE,
} from "../../cost-items/[id]/route";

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
  userId: "u_tech",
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

const json = (body: unknown) => ({
  body: JSON.stringify(body),
  headers: { "content-type": "application/json" },
});
const url = (p: string) => `http://localhost${p}`;
const idParams = (id: string) => ({ params: Promise.resolve({ id }) });

/** Every write handler, with a valid body, so a 403 can only be the role. */
const WRITES: Array<[string, () => Promise<Response>]> = [
  [
    "POST /api/cost-libraries",
    () =>
      librariesPOST(
        new NextRequest(url("/api/cost-libraries"), {
          method: "POST",
          ...json({ name: "Mine", region: "QLD", isDefault: true }),
        }),
      ),
  ],
  [
    "PUT /api/cost-libraries/[id]",
    () =>
      libraryPUT(
        new NextRequest(url("/api/cost-libraries/lib_1"), {
          method: "PUT",
          ...json({ name: "Mine", region: "QLD", isDefault: true }),
        }),
        idParams("lib_1"),
      ),
  ],
  [
    "DELETE /api/cost-libraries/[id]",
    () =>
      libraryDELETE(
        new NextRequest(url("/api/cost-libraries/lib_1"), { method: "DELETE" }),
        idParams("lib_1"),
      ),
  ],
  [
    "POST /api/cost-libraries/[id]/import",
    () =>
      importPOST(
        new NextRequest(url("/api/cost-libraries/lib_1/import"), {
          method: "POST",
          ...json({
            items: [
              { category: "Labour", description: "Hour", rate: 99, unit: "hr" },
            ],
          }),
        }),
        idParams("lib_1"),
      ),
  ],
  [
    "POST /api/cost-libraries/promote",
    () =>
      promotePOST(
        new NextRequest(url("/api/cost-libraries/promote"), {
          method: "POST",
          ...json({
            category: "Labour",
            description: "Hour",
            rate: 99,
            unit: "hr",
          }),
        }),
      ),
  ],
  [
    "POST /api/cost-items",
    () =>
      itemsPOST(
        new NextRequest(url("/api/cost-items"), {
          method: "POST",
          ...json({
            libraryId: "lib_1",
            category: "Labour",
            description: "Hour",
            rate: 99,
            unit: "hr",
          }),
        }),
      ),
  ],
  [
    "PUT /api/cost-items/[id]",
    () =>
      itemPUT(
        new NextRequest(url("/api/cost-items/item_1"), {
          method: "PUT",
          ...json({
            category: "Labour",
            description: "Hour",
            rate: 99,
            unit: "hr",
          }),
        }),
        idParams("item_1"),
      ),
  ],
  [
    "DELETE /api/cost-items/[id]",
    () =>
      itemDELETE(
        new NextRequest(url("/api/cost-items/item_1"), { method: "DELETE" }),
        idParams("item_1"),
      ),
  ],
];

const DB_WRITES = [
  "libCreate",
  "libUpdate",
  "libUpdateMany",
  "libDelete",
  "itemCreate",
  "itemCreateMany",
  "itemUpdate",
  "itemDelete",
] as const;

beforeEach(() => {
  vi.clearAllMocks();
  mockSession.mockResolvedValue({ user: { id: "u_tech" } });
  db.libFindMany.mockResolvedValue([LIBRARY]);
  db.libFindFirst.mockResolvedValue(LIBRARY);
  db.libCreate.mockResolvedValue(LIBRARY);
  db.libUpdate.mockResolvedValue(LIBRARY);
  db.libUpdateMany.mockResolvedValue({ count: 1 });
  db.libDelete.mockResolvedValue(LIBRARY);
  db.itemFindFirst.mockResolvedValue(ITEM);
  db.itemCreate.mockResolvedValue(ITEM);
  db.itemCreateMany.mockResolvedValue({ count: 1 });
  db.itemUpdate.mockResolvedValue(ITEM);
  db.itemDelete.mockResolvedValue(ITEM);
});

describe("cost libraries and cost items, for a technician (USER in a business)", () => {
  beforeEach(() => {
    db.userFindUnique.mockResolvedValue(userRow("USER"));
  });

  it.each(WRITES)("%s answers 403 and writes nothing", async (_name, call) => {
    const res = await call();
    expect(res.status).toBe(403);
    for (const w of DB_WRITES) expect(db[w]).not.toHaveBeenCalled();
    expect(JSON.stringify(await res.json())).not.toContain(String(RATE));
  });

  it.each(WRITES)(
    "%s reads no cost library before refusing",
    async (_name, call) => {
      await call();
      expect(db.libFindFirst).not.toHaveBeenCalled();
      expect(db.itemFindFirst).not.toHaveBeenCalled();
    },
  );

  it("GET /api/cost-libraries answers without any rate", async () => {
    const res = await librariesGET(new NextRequest(url("/api/cost-libraries")));
    expect(res.status).toBe(200);
    const text = JSON.stringify(await res.json());
    expect(text).toContain("Brisbane rates");
    expect(text).not.toContain(String(RATE));
  });

  it("GET /api/cost-libraries/[id] answers without any rate", async () => {
    const res = await libraryGET(
      new NextRequest(url("/api/cost-libraries/lib_1")),
      idParams("lib_1"),
    );
    expect(res.status).toBe(200);
    const text = JSON.stringify(await res.json());
    expect(text).toContain("Technician hour");
    expect(text).not.toContain(String(RATE));
  });
});

describe("cost libraries and cost items, for an owner or manager (positive control)", () => {
  it.each(["MANAGER", "ADMIN"])(
    "%s still reads rates on both GETs",
    async (role) => {
      db.userFindUnique.mockResolvedValue(userRow(role));
      const list = await librariesGET(
        new NextRequest(url("/api/cost-libraries")),
      );
      expect(JSON.stringify(await list.json())).toContain(String(RATE));
      const one = await libraryGET(
        new NextRequest(url("/api/cost-libraries/lib_1")),
        idParams("lib_1"),
      );
      expect(JSON.stringify(await one.json())).toContain(String(RATE));
    },
  );

  it.each(WRITES)("%s is not refused for a MANAGER", async (_name, call) => {
    db.userFindUnique.mockResolvedValue(userRow("MANAGER"));
    const res = await call();
    expect(res.status).not.toBe(403);
    expect(res.status).toBeLessThan(300);
  });
});

describe("cost libraries without a session", () => {
  it.each(WRITES)("%s is 401", async (_name, call) => {
    mockSession.mockResolvedValue(null);
    const res = await call();
    expect(res.status).toBe(401);
  });
});
