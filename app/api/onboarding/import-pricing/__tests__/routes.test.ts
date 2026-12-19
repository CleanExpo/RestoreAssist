/**
 * Agentic onboarding phase 1 routes.
 *  - preview saves nothing
 *  - confirm refuses another business's client before writing anything
 *  - Xero codes are written only when the owner ticked "set these codes"
 *  - a PDF without the business's own AI key is refused (no platform key)
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/auth/redact-money");
vi.mock("@/lib/idempotency", () => ({
  withIdempotency: async (request: NextRequest, _scope: string, handler: (body: string) => Promise<Response>) =>
    handler(await request.text()),
}));

// Two businesses' clients. The reach rule (mocked as the real one returns it
// for owner u_1: their own clients) is what keeps them apart.
const CLIENTS = [
  { id: "client_mine", userId: "u_1" },
  { id: "client_other_business", userId: "u_2" },
];
type Where = { AND?: Where[]; id?: string; userId?: string };
const matches = (c: Record<string, string>, w: Where): boolean =>
  (w.AND ?? []).every((x) => matches(c, x)) &&
  (w.id === undefined || c.id === w.id) &&
  (w.userId === undefined || c.userId === w.userId);

const db = vi.hoisted(() => ({
  clientFindFirst: vi.fn(),
  clientUpdate: vi.fn(),
  libFindFirst: vi.fn(),
  libCreate: vi.fn(),
  itemCreateMany: vi.fn(),
  xeroUpsert: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock("@/lib/prisma", () => {
  const tx = {
    costLibrary: { create: db.libCreate },
    costItem: { createMany: db.itemCreateMany },
    client: { update: db.clientUpdate },
    xeroAccountCodeMapping: { upsert: db.xeroUpsert },
  };
  return {
    prisma: {
      client: { findFirst: db.clientFindFirst, update: db.clientUpdate },
      costLibrary: { findFirst: db.libFindFirst, create: db.libCreate },
      costItem: { createMany: db.itemCreateMany },
      xeroAccountCodeMapping: { upsert: db.xeroUpsert },
      $transaction: db.transaction.mockImplementation(async (fn: (t: typeof tx) => unknown) => fn(tx)),
    },
  };
});
vi.mock("@/lib/auth/assert-tenancy", () => ({
  resolveClientReach: vi.fn(async () => ({ ok: true, data: { userId: "u_1" } })),
}));
vi.mock("@/lib/workspace/provider-connections", () => ({
  getWorkspaceForUser: vi.fn(async () => ({ id: "ws_1", name: "Mine" })),
}));
vi.mock("@/lib/gst/resolve-user-gst", async () => {
  const { getGstTreatment } = await import("@/lib/gst-rules");
  return {
    resolveUserGstTreatment: vi.fn(async () => getGstTreatment("AU")),
    OrganizationLocaleRequiredError: class extends Error {},
  };
});
const xeroState = vi.hoisted(() => ({ connected: true }));
vi.mock("@/lib/services/integrations/select-oauth", () => ({
  selectOAuthIntegration: vi.fn(async () =>
    xeroState.connected ? { ok: true, data: { id: "int_xero" } } : { ok: false, reason: "NOT_FOUND" },
  ),
}));
vi.mock("@/lib/integrations/xero/account-code-resolver", () => ({
  resolveAccountCode: vi.fn(async () => ({ accountCode: "200", taxType: "OUTPUT" })),
  isValidXeroAccountCode: (c: string) => /^\d{3,4}$/.test(c),
  clearAccountCodeCache: vi.fn(),
}));
const ai = vi.hoisted(() => ({ config: null as null | { byokModel: string; byokApiKey: string }, dispatch: vi.fn() }));
vi.mock("@/lib/ai/workspace-byok-dispatch", () => ({
  resolveWorkspaceRouterConfig: vi.fn(async () => ai.config),
  workspaceByokDispatch: ai.dispatch,
}));

const plan = vi.hoisted(() => ({ active: true }));
vi.mock("@/lib/billing/subscription-gate", () => ({ hasActiveSubscription: vi.fn(async () => plan.active) }));

import { getServerSession } from "next-auth";
import { POST as preview } from "../preview/route";
import { POST as confirm } from "../confirm/route";

const ROWS = [{ include: true, code: "WD-101", description: "Air mover", unit: "day", amount: 44, gst: "inclusive", category: "Drying", sourceRef: "CSV!5" }];

function confirmReq(body: object) {
  return new NextRequest("http://localhost/api/onboarding/import-pricing/confirm", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
}
function previewReq(name: string, content: string | Buffer, type: string) {
  const form = new FormData();
  form.append("file", new File([content], name, { type }));
  return new NextRequest("http://localhost/api/onboarding/import-pricing/preview", { method: "POST", body: form });
}

beforeEach(() => {
  vi.clearAllMocks();
  (getServerSession as ReturnType<typeof vi.fn>).mockResolvedValue({ user: { id: "u_1" } });
  db.clientFindFirst.mockImplementation(async ({ where }: { where: Where }) => CLIENTS.find((c) => matches(c, where)) ?? null);
  db.libFindFirst.mockResolvedValue(null);
  db.libCreate.mockResolvedValue({ id: "lib_new", name: "Acme rates" });
  db.transaction.mockImplementation(async (fn: (t: unknown) => unknown) =>
    fn({
      costLibrary: { create: db.libCreate },
      costItem: { createMany: db.itemCreateMany },
      client: { update: db.clientUpdate },
      xeroAccountCodeMapping: { upsert: db.xeroUpsert },
    }),
  );
  xeroState.connected = true;
  ai.config = null;
  plan.active = true;
});

describe("preview", () => {
  it("reads a CSV into a proposal and saves nothing", async () => {
    const res = await preview(previewReq("rates.csv", "Code,Description,Unit,Rate\nA1,Air mover,day,40\n", "text/csv"));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data.proposal.rows).toHaveLength(1);
    expect(json.data.xero.connected).toBe(true);
    expect(db.libCreate).not.toHaveBeenCalled();
    expect(db.itemCreateMany).not.toHaveBeenCalled();
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it("says when there are more categories than it proposes Xero codes for", async () => {
    const lines = Array.from({ length: 103 }, (_, i) => `Item ${i},day,1,Cat ${i}`);
    const csv = (n: number) => previewReq("r.csv", ["Description,Unit,Rate,Category", ...lines.slice(0, n)].join("\n"), "text/csv");
    const { xero } = (await (await preview(csv(103))).json()).data;
    expect(xero.suggestions).toHaveLength(100);
    expect(xero.withoutCode).toBe(3);
    expect((await (await preview(csv(100))).json()).data.xero.withoutCode).toBe(0);
  });

  it("refuses a PDF when the business has no AI key of its own", async () => {
    ai.config = null;
    const res = await preview(previewReq("contract.pdf", "%PDF-1.4", "application/pdf"));
    expect(res.status).toBe(402);
    expect(ai.dispatch).not.toHaveBeenCalled();
  });

  it("refuses a PDF on a lapsed plan before any AI call, but still reads a spreadsheet", async () => {
    ai.config = { byokModel: "m", byokApiKey: "k" };
    plan.active = false;
    const res = await preview(previewReq("contract.pdf", "%PDF-1.4", "application/pdf"));
    expect(res.status).toBe(402);
    expect((await res.json()).error.message).toMatch(/subscription/i);
    expect(ai.dispatch).not.toHaveBeenCalled();
    expect((await preview(previewReq("r.csv", "Description,Rate\nAir mover,40\n", "text/csv"))).status).toBe(200);
  });

  it("refuses a damaged workbook in plain words, not as a server error", async () => {
    const res = await preview(previewReq("rates.xlsx", "not a workbook", ""));
    expect(res.status).toBe(422);
  });

  it("refuses a file over 10 MB and says so", async () => {
    const res = await preview(previewReq("rates.csv", Buffer.alloc(10 * 1024 * 1024 + 1, "a"), "text/csv"));
    expect(res.status).toBe(413);
    expect((await res.json()).error.message).toMatch(/10 MB/);
  });

  it("refuses other file types", async () => {
    const res = await preview(previewReq("rates.doc", "x", "application/msword"));
    expect(res.status).toBe(415);
  });
});

describe("confirm", () => {
  it("saves the reviewed list and links the caller's own client", async () => {
    const res = await confirm(confirmReq({ libraryName: "Acme rates", fileName: "rates.csv", rows: ROWS, clientId: "client_mine", clientKind: "INSURER" }));
    expect(res.status).toBe(201);
    expect(db.itemCreateMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ code: "WD-101", rate: 40, gstTreatment: "exclusive", libraryId: "lib_new", sourceRef: "CSV!5" })],
    });
    expect(db.clientUpdate).toHaveBeenCalledWith({ where: { id: "client_mine" }, data: { costLibraryId: "lib_new", clientKind: "INSURER" } });
  });

  it("refuses another business's client and writes nothing", async () => {
    const res = await confirm(confirmReq({ libraryName: "Acme rates", rows: ROWS, clientId: "client_other_business" }));
    expect(res.status).toBe(404);
    expect(db.transaction).not.toHaveBeenCalled();
    expect(db.libCreate).not.toHaveBeenCalled();
    expect(db.clientUpdate).not.toHaveBeenCalled();
  });

  it("keeps contract requirements whole, and refuses a list it can't keep", async () => {
    const good = { kind: "evidence", text: "Ten photos a room", source: { kind: "pdf", page: 2, quote: "ten photos" } };
    await confirm(confirmReq({
      libraryName: "A", rows: ROWS,
      requirements: [{ ...good, extra: "x" }, { ...good, kind: "nonsense", source: null }],
    }));
    expect(db.libCreate.mock.calls[0][0].data.contractRequirements).toEqual([
      good,
      { kind: "other", text: "Ten photos a room", source: { kind: "pdf", page: null, quote: "" } },
    ]);
    db.transaction.mockClear();
    const res = await confirm(confirmReq({ libraryName: "A", rows: ROWS, requirements: [good, "junk"] }));
    expect(res.status).toBe(400);
    expect(db.transaction).not.toHaveBeenCalled();
  });

  // RA-9215: each of these used to be cut or ignored, and the save reported success.
  it.each([
    ["a price list name over 120 characters", { libraryName: "x".repeat(121) }, /120 characters/],
    ["more than 5,000 lines", { rows: Array.from({ length: 5_001 }, () => ROWS[0]) }, /5,000/],
    ["more than 100 Xero codes", { xero: { confirm: true, mappings: Array.from({ length: 101 }, (_, i) => ({ category: `C${i}`, accountCode: "250" })) } }, /100/],
    ["a client type with no client", { clientKind: "INSURER" }, /client/i],
  ])("refuses %s and writes nothing", async (_what, body, reason) => {
    const res = await confirm(confirmReq({ libraryName: "A", rows: ROWS, ...body }));
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toMatch(reason);
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it("does not write Xero codes unless the owner confirmed them", async () => {
    await confirm(confirmReq({ libraryName: "A", rows: ROWS, xero: { mappings: [{ category: "Drying", accountCode: "250" }] } }));
    await confirm(confirmReq({ libraryName: "B", rows: ROWS, xero: { confirm: "yes", mappings: [{ category: "Drying", accountCode: "250" }] } }));
    expect(db.xeroUpsert).not.toHaveBeenCalled();

    const res = await confirm(confirmReq({ libraryName: "C", rows: ROWS, xero: { confirm: true, mappings: [{ category: "Drying", accountCode: "250" }] } }));
    expect(res.status).toBe(201);
    expect(db.xeroUpsert).toHaveBeenCalledTimes(1);
    expect(db.xeroUpsert.mock.calls[0][0].create).toMatchObject({ integrationId: "int_xero", category: "Drying", accountCode: "250", taxType: "OUTPUT" });
  });

  it("returns the rows that need a decision, and saves nothing", async () => {
    const res = await confirm(confirmReq({ libraryName: "A", rows: [{ description: "Make safe", unit: "each", amount: 180, gst: "unknown" }] }));
    expect(res.status).toBe(422);
    expect((await res.json()).error.rows).toEqual([{ row: 1, reason: "Choose whether the price includes GST" }]);
    expect(db.transaction).not.toHaveBeenCalled();
  });
});
