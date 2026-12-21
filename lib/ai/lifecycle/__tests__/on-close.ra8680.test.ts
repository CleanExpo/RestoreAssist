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
import { formatMoney } from "@/lib/locale/format";
import { buildCloseSummary } from "../on-close";

const fn = (f: unknown) => f as ReturnType<typeof vi.fn>;

const OWN_TOTAL = "$7,319.37 AUD";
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

function job(
  creator: string,
  reportId: string | null = "rep_1",
  claimType: string | null = "WATER",
) {
  fn(prisma.inspection.findUnique).mockResolvedValue({
    id: "ins_1",
    inspectionNumber: "NIR-2026-05-0001",
    propertyAddress: "12 Main St, Brisbane QLD 4000",
    signedAt: new Date("2026-05-14T10:00:00.000Z"),
    claimType,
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
  fn(routeAiRequest)
    .mock.calls.map((c) => `${c[0].systemPrompt}\n${c[0].userPrompt}`)
    .join("\n");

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
    currency: "AUD",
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
      where: {
        reportId: "rep_1",
        source: "inspection:ins_1",
        userId: { in: ["tech-b", "owner-b"] },
      },
      orderBy: { invoiceDate: "desc" },
      select: { totalIncGST: true, gstAmount: true, currency: true },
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
  it("the draft is the fixed template: no invoice read, no model call, no credit taken", async () => {
    const text = await textOf("tech-b");
    expect(routeAiRequest).not.toHaveBeenCalled();
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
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

  // With no total there is no way to hold model prose to "no money": any list
  // of notations leaves one out. So no model writes this draft.
  it.each([
    "All done. Total billed $1,210.00 inc GST.",
    "Job complete. Total billed NZD 1,210.",
    "Job complete. You owe 1210 AUD.",
    "Job complete. That comes to 1,210 dollars.",
  ])(
    "no model writes the draft, so its figure cannot reach it: %s",
    async (said) => {
      aiSays(said);
      const out = await run("owner-b");
      expect(routeAiRequest).not.toHaveBeenCalled();
      expect(prisma.user.updateMany).not.toHaveBeenCalled();
      expect(out.ok && out.source).toBe("fallback");
      expect(out.ok && out.draft.text).not.toContain("1,210");
      expect(out.ok && out.draft.text).not.toContain("1210");
      expect(out.ok && out.draft.text).toContain("NIR-2026-05-0001");
    },
  );

  it("the plan is still checked when there is no total", async () => {
    fn(prisma.user.findUnique).mockImplementation(
      async ({ where }: { where: { id: string } }) =>
        where.id === "owner-b"
          ? {
              ...rows["owner-b"],
              subscriptionStatus: "CANCELED",
              trialEndsAt: null,
            }
          : (rows[where.id] ?? null),
    );
    job("owner-b");
    const out = await run("owner-b");
    expect(out.ok).toBe(false);
    expect(!out.ok && out.code).toBe("SUBSCRIPTION_REQUIRED");
  });
});

describe("RA-8680: the fixed template names a standard only for a water job", () => {
  it.each(["FIRE", "MOULD", "BIOHAZARD", null])(
    "a %s job with no total says nothing about water damage or S500",
    async (claimType) => {
      job("tech-b", "rep_1", claimType);

      const text = await textOf("tech-b");

      expect(text).toContain("Inspection NIR-2026-05-0001");
      expect(text).not.toMatch(/water damage|S500/i);
    },
  );

  it("a water job with no total keeps S500 as a reference, with no claim about the work", async () => {
    const text = await textOf("tech-b");

    expect(text).toContain(
      "Applicable standard: AS-IICRC S500:2025 (Standard for Professional Water Damage Restoration).", // founder ruling R4
    );
    expect(text).not.toContain("carried out");
  });

  it("a priced fire job that falls back to the template says nothing about water", async () => {
    fn(prisma.user.updateMany).mockResolvedValue({ count: 0 });
    job("owner-b", "rep_1", "FIRE");

    const text = await textOf("owner-b");

    expect(routeAiRequest).not.toHaveBeenCalled();
    expect(text).toContain(OWN_TOTAL);
    expect(text).not.toMatch(/water damage|S500/i);
  });
});

describe("RA-8680: only the job's own invoice accounts count", () => {
  type Row = {
    reportId: string;
    source: string;
    userId: string;
    invoiceDate: number;
    totalIncGST: number;
    gstAmount: number;
    currency: string;
  };
  const tagged = {
    reportId: "rep_1",
    source: "inspection:ins_1",
    gstAmount: 0,
    currency: "AUD",
  };

  /** A read that honours the filter it is given, newest first. */
  function invoices(...rowsIn: Row[]) {
    fn(prisma.invoice.findFirst).mockImplementation(
      async ({ where }: { where: Record<string, unknown> }) =>
        rowsIn
          .filter((r) =>
            Object.entries(where).every(([k, v]) => {
              const held = r[k as keyof Row];
              return typeof v === "object" && v !== null
                ? (v as { in: unknown[] }).in.includes(held)
                : held === v;
            }),
          )
          .sort((a, b) => b.invoiceDate - a.invoiceDate)[0] ?? null,
    );
  }

  it("a newer tagged invoice of another account never reaches the prompt or the draft", async () => {
    invoices(
      { ...tagged, userId: "tech-b", invoiceDate: 1, totalIncGST: 731937 },
      {
        ...tagged,
        userId: "someone-else",
        invoiceDate: 2,
        totalIncGST: 999999,
      },
    );
    const text = await textOf("owner-b");
    expect(text).toContain(OWN_TOTAL);
    expect(text).not.toContain(FOREIGN_DIGITS);
    expect(promptSent()).not.toContain(FOREIGN_DIGITS);
  });

  it("RA-8066: the business owner's tagged invoice on a technician's job is the job's invoice", async () => {
    invoices({
      ...tagged,
      userId: "owner-b",
      invoiceDate: 1,
      totalIncGST: 731937,
    });
    expect(await textOf("owner-b")).toContain(OWN_TOTAL);
  });

  it("with only another account's tagged invoice, the draft has no total", async () => {
    invoices({
      ...tagged,
      userId: "someone-else",
      invoiceDate: 2,
      totalIncGST: 999999,
    });
    const text = await textOf("owner-b");
    expect(text).not.toContain(FOREIGN_DIGITS);
    expect(text).not.toContain("Total billed");
  });
});

describe("RA-8680: the money rule is asked again after the model has answered", () => {
  function demoteDuringModelCall(then: () => Promise<never> | unknown) {
    let demoted = false;
    fn(prisma.user.findUnique).mockImplementation(
      async ({ where }: { where: { id: string } }) =>
        where.id === "manager-b" && demoted
          ? inOrg("manager-b", "USER")
          : (rows[where.id] ?? null),
    );
    fn(routeAiRequest).mockImplementation(async () => {
      demoted = true;
      return then();
    });
  }

  it("a role lowered while the model was drafting: no total in the reply", async () => {
    demoteDuringModelCall(() => ({
      text: `Job complete. Total billed ${OWN_TOTAL}. IICRC S500:2021.`,
    }));
    const text = await textOf("manager-b");
    expect(routeAiRequest).toHaveBeenCalledTimes(1);
    expect(text).not.toContain(OWN_DIGITS);
    expect(text).toContain("NIR-2026-05-0001");
  });

  it("the same when the model fails and the template would have carried the total", async () => {
    demoteDuringModelCall(async () => {
      throw new Error("model unavailable");
    });
    const text = await textOf("manager-b");
    expect(text).not.toContain(OWN_DIGITS);
    expect(text).toContain("NIR-2026-05-0001");
  });
});

describe("RA-8680: the total is written in the invoice's own currency", () => {
  const invoiceIn = (currency: string) =>
    fn(prisma.invoice.findFirst).mockResolvedValue({
      totalIncGST: 731937,
      gstAmount: 0,
      currency,
    });

  it.each([
    ["AUD", "AU"],
    ["NZD", "NZ"],
  ] as const)(
    "%s: prompt and fallback carry the locale owner's text and the code",
    async (currency, country) => {
      invoiceIn(currency);
      const expected = `${formatMoney(731937, country)} ${currency}`;
      await run("owner-b");
      expect(promptSent()).toContain(expected);
      fn(prisma.user.updateMany).mockResolvedValue({ count: 0 });
      expect(await textOf("owner-b")).toContain(expected);
    },
  );

  it("a currency this product does not bill in is left out rather than mislabelled", async () => {
    invoiceIn("USD");
    const text = await textOf("owner-b");
    expect(routeAiRequest).not.toHaveBeenCalled();
    expect(text).not.toContain(OWN_DIGITS);
    expect(text).not.toContain("Total billed");
  });
});
