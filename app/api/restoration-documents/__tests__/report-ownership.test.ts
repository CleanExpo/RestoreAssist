/**
 * RA-8887 (same kind as RA-8886) — a restoration document can only be linked to
 * a report the caller can link to. `reportId` comes from the request body and
 * is stored on a real foreign key, so before the fix business A could attach a
 * document to business B's report. These tests drive the real routes against a
 * small in-memory store and read back what was stored.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

type Row = Record<string, unknown>;

const store = {
  reports: [] as Row[],
  documents: [] as Row[],
};

function resetStore() {
  store.reports = [
    { id: "rep_a", userId: "user_a" },
    { id: "rep_b", userId: "user_b" },
  ];
  store.documents = [
    { id: "doc_a", userId: "user_a", reportId: null, documentNumber: "N-1" },
  ];
}

const prismaMock = {
  restorationDocument: {
    create: vi.fn(async ({ data }: { data: Row }) => {
      const row = { id: `doc_${store.documents.length + 1}`, ...data };
      store.documents.push(row);
      return row;
    }),
    findFirst: vi.fn(async ({ where }: { where: Row }) => {
      return (
        store.documents.find(
          (d) => d.id === where.id && d.userId === where.userId,
        ) ?? null
      );
    }),
    update: vi.fn(async ({ where, data }: { where: Row; data: Row }) => {
      const row = store.documents.find(
        (d) => d.id === where.id && d.userId === where.userId,
      );
      if (!row) throw new Error("not found");
      Object.assign(row, data);
      return row;
    }),
  },
};

vi.mock("@/lib/auth/own-records", () =>
  import("@/lib/auth/__tests__/helpers/own-records-current-member"),
);
vi.mock("next-auth", () => ({
  getServerSession: vi.fn(async () => ({ user: { id: "user_a" } })),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/idempotency", () => ({
  withIdempotency: async (
    request: { text: () => Promise<string> },
    _userId: string,
    cb: (raw: string) => Promise<unknown>,
  ) => cb(await request.text()),
}));
// A getter, so the store above is read when the route runs, not when the
// hoisted mock is first built.
vi.mock("@/lib/prisma", () => ({
  get prisma() {
    return prismaMock;
  },
}));
// Link reach is modelled by owner id, the rule these tests pin.
vi.mock("@/lib/auth/assert-tenancy", () => ({
  canLinkRecord: vi.fn(
    async (
      session: { user: { id: string } },
      kind: string,
      id: unknown,
    ) =>
      kind === "report" &&
      store.reports.some((r) => r.id === id && r.userId === session.user.id),
  ),
}));

import { POST } from "../route";
import { PUT } from "../[id]/route";

function post(body: Record<string, unknown>) {
  return POST(
    new NextRequest("http://localhost/api/restoration-documents", {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    }),
  );
}

function put(body: Record<string, unknown>) {
  return PUT(
    new NextRequest("http://localhost/api/restoration-documents/doc_a", {
      method: "PUT",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    }),
    { params: Promise.resolve({ id: "doc_a" }) },
  );
}

const newDoc = {
  documentType: "ESTIMATE",
  documentNumber: "QTE-1",
  data: { source: "quote" },
};

beforeEach(() => {
  vi.clearAllMocks();
  resetStore();
});

describe("POST /api/restoration-documents - report ownership (RA-8887)", () => {
  it("404s and stores nothing for another business's report", async () => {
    const res = await post({ ...newDoc, reportId: "rep_b" });
    expect(res.status).toBe(404);
    expect(store.documents).toHaveLength(1);
  });

  it("stores a document linked to the caller's own report", async () => {
    const res = await post({ ...newDoc, reportId: "rep_a" });
    expect(res.status).toBe(200);
    expect(store.documents).toHaveLength(2);
    expect(store.documents[1]).toMatchObject({
      userId: "user_a",
      reportId: "rep_a",
    });
  });

  it.each([0, 1, false, ["rep_a"], { id: "rep_a" }])(
    "400s and stores nothing for a malformed reportId (%j)",
    async (reportId) => {
      const res = await post({ ...newDoc, reportId });
      expect(res.status).toBe(400);
      expect(store.documents).toHaveLength(1);
    },
  );

  it("stores a document with no report", async () => {
    const res = await post(newDoc);
    expect(res.status).toBe(200);
    expect(store.documents[1]).toMatchObject({ reportId: null });
  });
});

describe("PUT /api/restoration-documents/[id] - report ownership (RA-8887)", () => {
  it("404s and changes nothing for another business's report", async () => {
    const res = await put({ reportId: "rep_b", title: "Renamed" });
    expect(res.status).toBe(404);
    expect(store.documents[0].reportId).toBeNull();
    expect(store.documents[0].title).toBeUndefined();
  });

  it("links the caller's own report", async () => {
    const res = await put({ reportId: "rep_a" });
    expect(res.status).toBe(200);
    expect(store.documents[0].reportId).toBe("rep_a");
  });

  it.each([0, true, ["rep_a"]])(
    "400s and changes nothing for a malformed reportId (%j)",
    async (reportId) => {
      store.documents[0].reportId = "rep_a";
      const res = await put({ reportId, title: "Renamed" });
      expect(res.status).toBe(400);
      expect(store.documents[0].reportId).toBe("rep_a");
      expect(store.documents[0].title).toBeUndefined();
    },
  );

  it("an empty reportId still clears the link", async () => {
    store.documents[0].reportId = "rep_a";
    const res = await put({ reportId: "" });
    expect(res.status).toBe(200);
    expect(store.documents[0].reportId).toBeNull();
  });
});
