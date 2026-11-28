/**
 * RA-8680 — the close summary uses the job's own invoice, and only for a
 * caller who may see prices.
 *
 * Three faults had one cause: the server took the invoice from an ID the
 * browser sent. The screen never sent one (so the draft never had the total),
 * any ID was trusted (so another business's total could come back), and no
 * money rule ran (so a technician could receive a price).
 *
 * The oracle does not depend on wording. The job's invoice total is the
 * sentinel 731937 cents ("$7,319.37"); a foreign invoice is 999999 cents
 * ("$9,999.99"). Each refusal is paired with a positive control (ADMIN owner,
 * MANAGER, solo account still get the total), so a helper that strips
 * everybody cannot pass.
 *
 * This suite runs the REAL money rule (lib/auth/redact-money.ts) against
 * mocked user rows. It must not use the shared test double.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: vi.fn(), updateMany: vi.fn() },
    userInvite: { findFirst: vi.fn() },
    providerConnection: { findFirst: vi.fn() },
    auditLog: { create: vi.fn().mockResolvedValue({ id: "audit_1" }) },
    inspection: { findUnique: vi.fn() },
    invoice: { findUnique: vi.fn(), findFirst: vi.fn() },
  },
}));
vi.mock("@/lib/ai/model-router", () => ({ routeAiRequest: vi.fn() }));

import { prisma } from "@/lib/prisma";
import { routeAiRequest } from "@/lib/ai/model-router";
import { buildCloseSummary } from "../on-close";

const fn = (f: unknown) => f as ReturnType<typeof vi.fn>;

const OWN_TOTAL = "$7,319.37";
const OWN_DIGITS = "7,319";
const FOREIGN_DIGITS = "9,999";
const DOLLAR_FIGURE = /\$\s*\d/;

const trial = {
  subscriptionStatus: "TRIAL",
  trialEndsAt: new Date("2099-01-01"),
  creditsRemaining: 5,
};
const inOrg = (id: string, role: string) => ({
  id,
  role,
  organizationId: "org_b",
  organizationLeftAt: null,
  organizationLeftId: null,
  organization: { ownerId: "owner-b" },
  email: `${id}@example.com`,
});
const rows: Record<string, Record<string, unknown>> = {
  // A technician who created the job: reaches the record, may not see money.
  "tech-b": inOrg("tech-b", "USER"),
  "manager-b": inOrg("manager-b", "MANAGER"),
  "owner-b": { ...inOrg("owner-b", "ADMIN"), ...trial },
  // A solo account with no business: its own owner.
  solo: {
    id: "solo",
    role: "USER",
    organizationId: null,
    organizationLeftAt: null,
    organizationLeftId: null,
    organization: null,
    email: "solo@example.com",
    ...trial,
  },
};

function job(creator: string, reportId: string | null = "rep_1") {
  fn(prisma.inspection.findUnique).mockResolvedValue({
    id: "ins_1",
    inspectionNumber: "NIR-2026-05-0001",
    propertyAddress: "12 Main St, Brisbane QLD 4000",
    signedAt: new Date("2026-05-14T10:00:00.000Z"),
    claimType: "WATER",
    userId: creator,
    createdAt: new Date("2026-07-02T00:00:00.000Z"),
    reportId,
  });
}

/** The AI answers with whatever dollar figure the test hands it. */
function aiSays(text: string) {
  fn(routeAiRequest).mockResolvedValue({
    text,
    model: "gemma-4-31b-it",
    tier: "basic",
    fellBack: false,
    durationMs: 10,
    taskType: "close_summary",
  });
}
const promptSent = () =>
  fn(routeAiRequest).mock.calls.map((c) => `${c[0].systemPrompt}\n${c[0].userPrompt}`).join("\n");

const run = (userId: string) =>
  buildCloseSummary({ inspectionId: "ins_1", userId, orgId: null });

async function textOf(userId: string): Promise<string> {
  const out = await run(userId);
  expect(out.ok).toBe(true);
  if (!out.ok) throw new Error("no draft");
  return out.draft.text;
}

beforeEach(() => {
  vi.clearAllMocks();
  fn(prisma.user.findUnique).mockImplementation(
    async ({ where }: { where: { id: string } }) => rows[where.id] ?? null,
  );
  fn(prisma.userInvite.findFirst).mockResolvedValue({
    usedAt: new Date("2026-05-01T00:00:00.000Z"),
  });
  fn(prisma.user.updateMany).mockResolvedValue({ count: 1 });
  fn(prisma.providerConnection.findFirst).mockResolvedValue(null);
  // The job's own invoice, and a foreign one that only an ID lookup can reach.
  fn(prisma.invoice.findFirst).mockResolvedValue({
    totalIncGST: 731937,
    gstAmount: 66540,
  });
  fn(prisma.invoice.findUnique).mockResolvedValue({
    totalIncGST: 999999,
    gstAmount: 90909,
  });
  job("tech-b");
  aiSays(`Job complete. Total billed ${OWN_TOTAL} inc GST. IICRC S500:2021.`);
});

describe("RA-8680: the server finds the job's invoice (nothing comes from the browser)", () => {
  it("looks the invoice up from the job: report link plus the inspection source tag", async () => {
    await run("owner-b");
    expect(prisma.invoice.findFirst).toHaveBeenCalledWith({
      where: { reportId: "rep_1", source: "inspection:ins_1" },
      orderBy: { invoiceDate: "desc" },
      select: { totalIncGST: true, gstAmount: true },
    });
    expect(prisma.invoice.findUnique).not.toHaveBeenCalled();
  });

  it("an owner's AI prompt carries the job's real total", async () => {
    await run("owner-b");
    expect(promptSent()).toContain(OWN_TOTAL);
  });

  it("an owner's fallback draft carries the job's real total (no credits left)", async () => {
    fn(prisma.user.updateMany).mockResolvedValue({ count: 0 });
    const out = await run("owner-b");
    expect(out.ok && out.source).toBe("fallback");
    expect(out.ok && out.draft.text).toContain(OWN_TOTAL);
  });

  it("an invoice ID handed in by a caller is ignored: no lookup by ID, no foreign total", async () => {
    fn(prisma.user.updateMany).mockResolvedValue({ count: 0 });
    const out = await buildCloseSummary({
      inspectionId: "ins_1",
      userId: "owner-b",
      orgId: null,
      invoiceId: "inv_of_another_business",
    } as never);
    expect(prisma.invoice.findUnique).not.toHaveBeenCalled();
    expect(out.ok && out.draft.text).toContain(OWN_TOTAL);
    expect(out.ok && out.draft.text).not.toContain(FOREIGN_DIGITS);
  });

  it("a job with no report link reads no invoice at all", async () => {
    job("tech-b", null);
    await run("owner-b");
    expect(prisma.invoice.findFirst).not.toHaveBeenCalled();
    expect(prisma.invoice.findUnique).not.toHaveBeenCalled();
  });
});

describe("RA-8680: a technician's draft holds no price", () => {
  it("AI path: the total is not in the prompt, the invoice is not read, and a figure the model states anyway is dropped", async () => {
    const text = await textOf("tech-b");
    expect(promptSent()).not.toContain(OWN_DIGITS);
    expect(prisma.invoice.findFirst).not.toHaveBeenCalled();
    expect(text).not.toContain(OWN_DIGITS);
    expect(text).not.toMatch(DOLLAR_FIGURE);
    // The draft is still a usable summary of the job.
    expect(text).toContain("NIR-2026-05-0001");
  });

  it("fallback path: no dollar figure", async () => {
    fn(prisma.user.updateMany).mockResolvedValue({ count: 0 });
    const text = await textOf("tech-b");
    expect(text).not.toContain(OWN_DIGITS);
    expect(text).not.toMatch(DOLLAR_FIGURE);
    expect(text).toContain("NIR-2026-05-0001");
  });

  it.each(["manager-b", "owner-b"])(
    "positive control: %s still gets the total in the prompt and the draft",
    async (who) => {
      const text = await textOf(who);
      expect(promptSent()).toContain(OWN_TOTAL);
      expect(text).toContain(OWN_TOTAL);
    },
  );

  it("positive control: a solo account (its own owner) still gets the total", async () => {
    job("solo");
    // A solo account was never invited into a business.
    fn(prisma.userInvite.findFirst).mockResolvedValue(null);
    const text = await textOf("solo");
    expect(promptSent()).toContain(OWN_TOTAL);
    expect(text).toContain(OWN_TOTAL);
  });
});

describe("RA-8680: a job with no invoice", () => {
  beforeEach(() => {
    fn(prisma.invoice.findFirst).mockResolvedValue(null);
  });

  it("fallback draft has no [total pending] placeholder and no total line", async () => {
    fn(prisma.user.updateMany).mockResolvedValue({ count: 0 });
    const text = await textOf("owner-b");
    expect(text).not.toContain("[total pending]");
    expect(text).not.toContain("Total billed");
    expect(text).toContain("NIR-2026-05-0001");
  });

  it("the AI is not told there is an agreed amount, and is told to state no dollar amount", async () => {
    await run("owner-b");
    expect(promptSent()).not.toContain("the agreed amount");
    expect(promptSent()).toMatch(/do not state any dollar amount/i);
  });

  it("a dollar figure the model invents is dropped", async () => {
    aiSays("All done. Total billed $1,210.00 inc GST. IICRC S500:2021.");
    const text = await textOf("owner-b");
    expect(text).not.toMatch(DOLLAR_FIGURE);
    expect(text).toContain("NIR-2026-05-0001");
  });
});
